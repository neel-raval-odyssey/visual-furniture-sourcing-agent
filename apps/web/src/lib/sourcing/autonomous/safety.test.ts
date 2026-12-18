import { readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LISTING_A, LISTING_B } from "../orchestration/test-fixtures";
import { PythonImageSimilarityRunner } from "../shortlisting/embedding-client";
import { TEST_CASE } from "../shortlisting/test-fixtures";
import { analyzeUpload, getAnalysisStatus } from "../ui/analysis/analyze-upload";
import { caseIdForUpload } from "../ui/analysis/attempts";
import { getRun } from "../ui/data";
import { fakeSiglip } from "../ui/intake/test-fixtures";
import { localRequest, makeUiRepo } from "../ui/test-fixtures";
import { stageUpload } from "../ui/uploads";
import { SYNTHETIC_RAW_CHAIR } from "../understanding/openai/test-fixtures";
import { OpenAIVisionClient, type ResponsesParseFn } from "../understanding/openai/vision-client";
import { makePng } from "../verification/openai/test-fixtures";
import { processAlive } from "./case-lock";
import { createUploadJob, readJob, resumeUnfinishedJobs, whenJobsIdle } from "./jobs";
import { ledgerPath, readLedger, reservePaidRequest, settlePaidRequest } from "./paid-ledger";
import { listAutonomousRuns, startAutonomousRun, type AutonomousRun, type AutoVerifier } from "./run";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

/**
 * Safety of the unattended workflow, over the TEST-ONLY repository. Every paid
 * step uses a controlled stand-in: a fake GPT-6 Luna behind the real client
 * class, a fake SigLIP runner and fake Sol verifiers. Nothing leaves the
 * computer (fetch is stubbed and must stay uncalled).
 */

const fetchSpy = vi.fn();
let ctx: Awaited<ReturnType<typeof makeUiRepo>>;
beforeEach(async () => {
  ctx = await makeUiRepo({ run: false });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(async () => {
  await whenJobsIdle();
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(ctx.root, { recursive: true, force: true });
});

const RAW_BED = {
  ...SYNTHETIC_RAW_CHAIR,
  outcome_reason: "[TEST] A single upholstered bed is the subject.",
  furniture: { ...SYNTHETIC_RAW_CHAIR.furniture, category: "Bed", subtype: "Upholstered Bed", search_queries: ["[TEST] upholstered bed"] },
};

/** A controlled GPT-6 Luna: the real client class over a fake `responses.parse`; never the network. */
function fakeLuna(raw: unknown = RAW_BED) {
  const parse = vi.fn(async () => ({
    id: "resp_test_autonomous",
    model: "gpt-6-luna",
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: "{}", parsed: raw }] }],
    output_parsed: raw,
    usage: { input_tokens: 1300, output_tokens: 410, total_tokens: 1710, output_tokens_details: { reasoning_tokens: 90 } },
  }));
  vi.spyOn(OpenAIVisionClient, "fromApiKey").mockImplementation((_key: string, model?: string) => new OpenAIVisionClient({ parse: parse as unknown as ResponsesParseFn, model: model ?? "gpt-6-luna" }));
  return parse;
}

/** A controlled SigLIP 2 in place of the local Python service the app uses by default. */
function fakeDefaultSiglip() {
  const f = fakeSiglip();
  vi.spyOn(PythonImageSimilarityRunner.prototype, "embed").mockImplementation((r) => f.embed(r));
  vi.spyOn(PythonImageSimilarityRunner.prototype, "environment").mockImplementation((m) => f.environment(m));
  return f;
}

function localServer(owner: Record<string, string> = {}) {
  vi.stubEnv("VFSA_LOCAL_SOURCING_UI", "1");
  vi.stubEnv("VFSA_REPO_ROOT", ctx.root);
  vi.stubEnv("OPENAI_API_KEY", "sk-test-never-sent");
  for (const k of ["VFSA_AUTONOMOUS_ANALYSIS", "VFSA_AUTONOMOUS_SOL_PER_RUN", "VFSA_AUTONOMOUS_SOL_PER_DAY"]) vi.stubEnv(k, owner[k] ?? "");
}

async function uploadThroughRoute(bytes: Buffer, name: string) {
  const { POST } = await import("../../../app/api/sourcing/uploads/route");
  const form = new FormData();
  form.append("file", new File([bytes as Uint8Array<ArrayBuffer>], name, { type: "image/png" }));
  const res = await POST(localRequest("/api/sourcing/uploads", { method: "POST", body: form }));
  return { status: res.status, body: (await res.json()) as { id: string; caseId: string; sourcing: string } };
}

const visit = async (caseId: string) => {
  const { POST } = await import("../../../app/api/sourcing/autonomous/[caseId]/route");
  return POST(localRequest(`/api/sourcing/autonomous/${caseId}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "start" }) }), { params: Promise.resolve({ caseId }) });
};

const removeSolRecords = async (listingId: string) => rm(join(ctx.local, "verifications", TEST_CASE, listingId), { recursive: true, force: true });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sol stand-in that records each call; "not_succeeded" means sent and charged but failed, so it is counted and never retried. */
function countingVerifier(opts: { waitFor?: Promise<void> } = {}): AutoVerifier & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async verify({ caseId, listingId }) {
      calls.push(`${caseId}:${listingId}`);
      await (opts.waitFor ?? pause(5));
      return { outcome: "not_succeeded", detail: "[TEST] sent, failed" };
    },
  };
}

/** A second photo, analysed by the controlled Luna, so two cases can compete for the shared daily limit. */
async function analysedSecondPhoto(seed = 21): Promise<{ caseId: string; uploadId: string }> {
  const parse = fakeLuna();
  const upload = await stageUpload(ctx.paths, makePng(64, 48, seed), "second bed.png");
  const env = { OPENAI_API_KEY: "sk-test-never-sent" };
  const status = await getAnalysisStatus(ctx.paths, upload.id, env);
  if (status.state !== "ready") throw new Error(`not ready: ${status.state}`);
  const out = await analyzeUpload(ctx.paths, upload.id, status.attemptKey, { env });
  if (!out.ok) throw new Error(out.message);
  expect(parse).toHaveBeenCalledTimes(1);
  return { caseId: caseIdForUpload(upload.id), uploadId: upload.id };
}

describe("A. the customer lifecycle: the upload is the only action", () => {
  it("sources a newly uploaded photo all the way to recommendations without another request from the browser", async () => {
    localServer({ VFSA_AUTONOMOUS_ANALYSIS: "1" });
    const luna = fakeLuna();
    const siglip = fakeDefaultSiglip();
    const up = await uploadThroughRoute(makePng(64, 48, 11), "my bed.png");
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ caseId: caseIdForUpload(up.body.id), sourcing: "started" });
    // The job was recorded before the upload was acknowledged.
    expect(await readJob(ctx.paths, up.body.caseId)).toMatchObject({ uploadId: up.body.id });
    await whenJobsIdle();

    const caseId = up.body.caseId;
    expect(luna).toHaveBeenCalledTimes(1);
    expect(await readJob(ctx.paths, caseId)).toMatchObject({ state: "finished", starts: 1, lastOutcome: "completed" });
    const runs = await listAutonomousRuns(ctx.paths, caseId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: "upload", status: "completed", customerActions: 0, metrics: { paidRequests: { luna: 1, sol: 0 } } });
    expect(Object.values(runs[0].stages).map((s) => s.state)).toEqual(["done", "done", "done", "done", "done", "done"]);
    expect(runs[0].sources.find((s) => s.id === "local-replay")).toMatchObject({ mode: "replay", status: "ok" });
    const result = (await getRun(ctx.paths, caseId, runs[0].resultRunId!))?.result;
    expect(result?.counts.withLocalImage).toBeGreaterThan(0);
    expect(siglip.requests).toHaveLength(1);
    const ledger = (await readLedger(ctx.paths.autonomousRuns)).requests;
    expect(ledger.filter((r) => r.kind === "sol")).toEqual([]); // Sol budget unset: zero
    expect(ledger.filter((r) => r.kind === "luna").map((r) => r.outcome)).toEqual(["succeeded"]); // the one analysis, reserved first

    // Refreshing, revisiting or another tab: page visits add no run, no analysis, no comparison and no paid request.
    const visits = await Promise.all([1, 2, 3, 4].map(() => visit(caseId)));
    expect(visits.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect(await listAutonomousRuns(ctx.paths, caseId)).toHaveLength(1);
    expect(luna).toHaveBeenCalledTimes(1);
    expect(siglip.requests).toHaveLength(1);
  });

  it("with nothing configured, an upload sends no paid request and says why it is waiting", async () => {
    localServer();
    const luna = fakeLuna();
    const up = await uploadThroughRoute(makePng(64, 48, 12), "chair.png");
    await whenJobsIdle();
    expect(luna).not.toHaveBeenCalled();
    const run = (await listAutonomousRuns(ctx.paths, up.body.caseId)).at(-1)!;
    expect(run).toMatchObject({ trigger: "upload", status: "waiting", waiting: { reason: "analysis_off" }, metrics: { paidRequests: { luna: 0, sol: 0 } } });
    expect(await readJob(ctx.paths, up.body.caseId)).toMatchObject({ state: "finished", lastOutcome: "waiting" });
  });

  it("analyses the same photo once even when it is uploaded twice", async () => {
    localServer({ VFSA_AUTONOMOUS_ANALYSIS: "1" });
    const luna = fakeLuna();
    fakeDefaultSiglip();
    const bytes = makePng(64, 48, 13);
    const first = await uploadThroughRoute(bytes, "bed.png");
    await whenJobsIdle();
    const second = await uploadThroughRoute(bytes, "bed again.png");
    await whenJobsIdle();
    expect(luna).toHaveBeenCalledTimes(1);
    expect((await listAutonomousRuns(ctx.paths, second.body.caseId)).at(-1)).toMatchObject({ status: "waiting", waiting: { reason: "same_photo" }, sameAsUpload: first.body.id });
  });

  it("resumes a job a stopped server left unfinished, without repeating a request that may have been sent", async () => {
    const { caseId, uploadId } = await analysedSecondPhoto();
    const job = await createUploadJob(ctx.paths, uploadId);
    await writeFile(join(ctx.paths.autonomousRuns, caseId, "job.json"), JSON.stringify({ ...job, state: "running", starts: 1 }));
    const crashedId = "aut-2026-01-01T00-00-00Z-abc123"; // earlier than any run the test starts
    await mkdir(join(ctx.paths.autonomousRuns, caseId, crashedId), { recursive: true });
    await writeFile(
      join(ctx.paths.autonomousRuns, caseId, crashedId, "run.json"),
      JSON.stringify({ runId: crashedId, caseId, trigger: "upload", status: "running", inputKey: null, notes: [], verification: { allowance: 2, stillUnverified: 2, attempts: [{ listingId: LISTING_A, siglipRank: 1, at: new Date().toISOString(), outcome: "sending", detail: "" }] } }),
    );
    await reservePaidRequest(ctx.paths.autonomousRuns, { caseId, listingId: LISTING_A, requestKey: "crashed-request", runId: crashedId }, { perPhoto: 2, perDay: 5 }, new Date());
    const verifier = countingVerifier();
    const env = { VFSA_AUTONOMOUS_SOL_PER_RUN: "2", VFSA_AUTONOMOUS_SOL_PER_DAY: "5", OPENAI_API_KEY: "sk-test-never-sent" };
    expect(await resumeUnfinishedJobs(ctx.paths, { env, runner: fakeSiglip(), verifier })).toEqual([caseId]);
    await whenJobsIdle();
    expect(await readJob(ctx.paths, caseId)).toMatchObject({ state: "finished", starts: 2 });
    const runs = await listAutonomousRuns(ctx.paths, caseId);
    expect(runs.find((r) => r.runId === crashedId)).toMatchObject({ status: "interrupted", verification: { attempts: [{ outcome: "unknown" }] } });
    expect(runs.at(-1)).toMatchObject({ trigger: "resume", status: "completed" });
    // The interrupted request counts against the photo's limit of 2 and is not repeated: only the other product is tried.
    expect(verifier.calls).toEqual([`${caseId}:${LISTING_B}`]);
    const ledger = (await readLedger(ctx.paths.autonomousRuns)).requests;
    expect(ledger.find((r) => r.requestKey === "crashed-request")).toMatchObject({ outcome: "unknown" });
  });
});

describe("B. paid-request safety with the owner's budget switched on", () => {
  const env = { VFSA_AUTONOMOUS_SOL_PER_RUN: "5", VFSA_AUTONOMOUS_SOL_PER_DAY: "10" };

  it("lets only one run work on a photo at a time, so simultaneous starts send each request at most once", async () => {
    await removeSolRecords(LISTING_A);
    await removeSolRecords(LISTING_B);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const verifier = countingVerifier({ waitFor: gate });
    const outcomes: Awaited<ReturnType<typeof startAutonomousRun>>[] = [];
    const starts = Array.from({ length: 6 }, () => startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "upload", env, runner: fakeSiglip(), verifier }).then((o) => (outcomes.push(o), o)));
    await vi.waitFor(() => expect(verifier.calls).toHaveLength(1), { timeout: 5000 });
    await vi.waitFor(() => expect(outcomes).toHaveLength(5), { timeout: 5000 }); // the others were refused while it worked
    expect(outcomes.every((o) => !o.ok && o.code === "already_running")).toBe(true);
    release();
    await Promise.all(starts);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(verifier.calls.sort()).toEqual([`${TEST_CASE}:${LISTING_A}`, `${TEST_CASE}:${LISTING_B}`].sort());
    // Later starts never retry a request that was sent (here: sent and failed).
    await startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "upload", env, runner: fakeSiglip(), verifier });
    expect(verifier.calls).toHaveLength(2);
  });

  it("keeps simultaneous runs of different photos within the shared daily limit", async () => {
    const { caseId: second } = await analysedSecondPhoto();
    await removeSolRecords(LISTING_A);
    await removeSolRecords(LISTING_B);
    const verifier = countingVerifier();
    const limits = { VFSA_AUTONOMOUS_SOL_PER_RUN: "2", VFSA_AUTONOMOUS_SOL_PER_DAY: "3" };
    const [a, b] = await Promise.all([TEST_CASE, second].map((caseId) => startAutonomousRun(ctx.paths, caseId, { trigger: "upload", env: limits, runner: fakeSiglip(), verifier })));
    expect(a.ok && b.ok).toBe(true);
    expect(verifier.calls).toHaveLength(3); // 2 + 2 wanted, 3 allowed per day
    expect(new Set(verifier.calls).size).toBe(3);
    const ledger = await readLedger(ctx.paths.autonomousRuns);
    expect(ledger.requests.filter((r) => r.outcome !== "not_sent")).toHaveLength(3);
  });

  it("writes the reservation to disk before the request is sent", async () => {
    await removeSolRecords(LISTING_A);
    const seen: { reserved: boolean; journalSending: boolean }[] = [];
    const verifier: AutoVerifier = {
      async verify({ caseId, listingId }) {
        const text = await readFile(ledgerPath(ctx.paths.autonomousRuns), "utf8");
        const runs = await listAutonomousRuns(ctx.paths, caseId);
        seen.push({
          reserved: text.split("\n").some((l) => l.includes('"event":"reserve"') && l.includes(listingId)),
          journalSending: runs.at(-1)!.verification!.attempts.some((x) => x.listingId === listingId && x.outcome === "sending"),
        });
        return { outcome: "not_sent", detail: "[TEST]" };
      },
    };
    await startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "upload", env: { VFSA_AUTONOMOUS_SOL_PER_RUN: "1" }, runner: fakeSiglip(), verifier });
    expect(seen).toEqual([{ reserved: true, journalSending: true }]);
    // Provably not sent: the reservation is released, not counted.
    expect((await readLedger(ctx.paths.autonomousRuns)).requests).toMatchObject([{ listingId: LISTING_A, outcome: "not_sent" }]);
  });

  it("never resends after a crash between reserving and recording the outcome", async () => {
    await removeSolRecords(LISTING_A);
    await removeSolRecords(LISTING_B);
    let entered: string | null = null;
    const hang: AutoVerifier = { verify: ({ listingId }) => ((entered = listingId), new Promise(() => {})) };
    const limits = { VFSA_AUTONOMOUS_SOL_PER_RUN: "2", VFSA_AUTONOMOUS_SOL_PER_DAY: "5" };
    void startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "upload", env: limits, runner: fakeSiglip(), verifier: hang });
    await vi.waitFor(() => expect(entered).not.toBeNull(), { timeout: 5000 });
    // The process "dies": its lock now names a process that no longer exists.
    const lockFile = join(ctx.paths.autonomousRuns, TEST_CASE, ".run.lock");
    let dead = 99_999;
    while (processAlive(dead)) dead++;
    await writeFile(lockFile, JSON.stringify({ ...JSON.parse(await readFile(lockFile, "utf8")), pid: dead }));
    const verifier = countingVerifier();
    const out = await startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "resume", env: limits, runner: fakeSiglip(), verifier });
    expect(out.ok).toBe(true);
    expect(verifier.calls).not.toContain(`${TEST_CASE}:${entered}`);
    expect(verifier.calls).toHaveLength(1); // the photo's limit of 2 includes the uncertain one
    const crashed = (await readLedger(ctx.paths.autonomousRuns)).requests.find((r) => r.listingId === entered);
    expect(crashed).toMatchObject({ outcome: "unknown" });
  });

  it("stops all unattended paid work when the ledger cannot be read", async () => {
    await removeSolRecords(LISTING_A);
    await mkdir(ctx.paths.autonomousRuns, { recursive: true });
    await writeFile(ledgerPath(ctx.paths.autonomousRuns), "{not json\n");
    const verifier = countingVerifier();
    const out = await startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "upload", env, runner: fakeSiglip(), verifier });
    expect(verifier.calls).toEqual([]);
    if (out.ok) expect((await listAutonomousRuns(ctx.paths, TEST_CASE)).at(-1)!.stages.verification.detail).toMatch(/cannot be read/);
  });

  it("never pays from a page visit, whatever the owner's budget, and writes nothing when nothing changed", async () => {
    await removeSolRecords(LISTING_A);
    const verifier = countingVerifier();
    const first = await startAutonomousRun(ctx.paths, TEST_CASE, { env: { ...env, VFSA_AUTONOMOUS_ANALYSIS: "1" }, runner: fakeSiglip(), verifier });
    expect(first).toMatchObject({ ok: true, status: "completed" });
    const j = (await listAutonomousRuns(ctx.paths, TEST_CASE)).at(-1) as AutonomousRun;
    expect(j).toMatchObject({ trigger: "visit", budget: { solPerRun: 0, solPerDay: 0, autoAnalysis: false }, verification: { allowance: 0, attempts: [] } });
    expect(j.stages.verification.detail).toMatch(/a page visit never makes a paid request/);
    const before = await readdir(join(ctx.paths.autonomousRuns, TEST_CASE));
    await Promise.all([1, 2, 3].map(() => startAutonomousRun(ctx.paths, TEST_CASE, { env, runner: fakeSiglip(), verifier })));
    expect(await readdir(join(ctx.paths.autonomousRuns, TEST_CASE))).toEqual(before);
    expect(verifier.calls).toEqual([]);
  });

  it("reserves within the daily limit under contention, never repeats a request key, and releases only provably unsent requests", async () => {
    const dir = ctx.paths.autonomousRuns;
    const now = new Date();
    const outs = await Promise.all(Array.from({ length: 12 }, (_, i) => reservePaidRequest(dir, { caseId: `case-${i % 4}`, listingId: `l${i}`, requestKey: `k${i}`, runId: "r" }, { perPhoto: 10, perDay: 5 }, now)));
    const ok = outs.filter((o): o is { ok: true; id: string } => o.ok);
    expect(ok).toHaveLength(5);
    expect(outs.filter((o) => !o.ok).every((o) => !o.ok && o.reason === "daily_limit")).toBe(true);
    expect((await readFile(ledgerPath(dir), "utf8")).trim().split("\n")).toHaveLength(5);
    const reservedKey = (await readLedger(dir)).requests[0].requestKey;
    expect(await reservePaidRequest(dir, { caseId: "x", listingId: "y", requestKey: reservedKey, runId: "r2" }, { perPhoto: 10, perDay: 50 }, now)).toMatchObject({ ok: false, reason: "already_attempted" });
    await settlePaidRequest(dir, ok[0].id, "not_sent", "[TEST] never left", now);
    await settlePaidRequest(dir, ok[1].id, "unknown", "[TEST] timed out", now);
    expect(await reservePaidRequest(dir, { caseId: "case-9", listingId: "l99", requestKey: "k99", runId: "r3" }, { perPhoto: 10, perDay: 5 }, now)).toMatchObject({ ok: true });
    expect(await reservePaidRequest(dir, { caseId: "case-9", listingId: "l100", requestKey: "k100", runId: "r3" }, { perPhoto: 10, perDay: 5 }, now)).toMatchObject({ ok: false, reason: "daily_limit" });
  });
});

describe("customer surface on the upload page", () => {
  it("shows automatic progress with no approval control; the paid manual analysis is only under Developer tools", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { UploadAnalysisView } = await import("../../../components/sourcing/analysis/upload-analysis-view");
    const upload = await stageUpload(ctx.paths, makePng(64, 48, 14), "sofa.png");
    const caseId = caseIdForUpload(upload.id);
    await createUploadJob(ctx.paths, upload.id);
    await startAutonomousRun(ctx.paths, caseId, { trigger: "upload", env: {}, runner: fakeSiglip(), verifier: countingVerifier() });
    const status = await getAnalysisStatus(ctx.paths, upload.id, { OPENAI_API_KEY: "sk-test-never-sent" });
    const job = (await readJob(ctx.paths, caseId))!;
    const html = renderToStaticMarkup(
      createElement(UploadAnalysisView, { upload, status, fingerprint: null, example: null, autonomous: { caseId, job: { state: job.state, createdAt: job.createdAt }, latest: (await listAutonomousRuns(ctx.paths, caseId)).at(-1) ?? null } }),
    );
    // The state panel beside the photo (the photo itself has a zoom viewer, which is not an approval).
    const [primary, developer] = html.slice(html.indexOf("Photo saved successfully")).split("Developer tools");
    expect(primary).toContain("Finding similar furniture");
    expect(primary).toContain("Automatic photo analysis is switched off on this computer");
    expect(primary.match(/<dialog|<form|<input|Analyze this photo|Confirm/gi)).toBeNull();
    expect(developer).toContain("Analyze this photo");
  });
});
