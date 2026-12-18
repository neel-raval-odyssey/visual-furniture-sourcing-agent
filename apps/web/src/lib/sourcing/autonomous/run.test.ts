import { readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
import { LISTING_A, LISTING_B, writeSolRecord } from "../orchestration/test-fixtures";
import { TEST_CASE } from "../shortlisting/test-fixtures";
import { syntheticRawVerification, makePng } from "../verification/openai/test-fixtures";
import { caseIdForUpload } from "../ui/analysis/attempts";
import { getRun } from "../ui/data";
import { fakeSiglip } from "../ui/intake/test-fixtures";
import { makeUiRepo } from "../ui/test-fixtures";
import { stageUpload } from "../ui/uploads";
import { PROVIDERS } from "../discovery/authorization";
import { ownerBudget } from "./budget";
import type { NormalizedProduct } from "./evidence";
import { listAutonomousRuns, startAutonomousRun, type AutonomousRun, type AutoVerifier } from "./run";

/**
 * The unattended workflow over the TEST-ONLY repository (four [TEST] beds, two with photos and saved Sol records).
 * Paid steps use fakes; nothing leaves the computer.
 */

const fetchSpy = vi.fn();
let ctx: Awaited<ReturnType<typeof makeUiRepo>>;
beforeEach(async () => {
  ctx = await makeUiRepo({ run: false });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(async () => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  await rm(ctx.root, { recursive: true, force: true });
});

const noBudget = {} as Record<string, string | undefined>;
const journal = async (runId: string): Promise<AutonomousRun> => JSON.parse(await readFile(join(ctx.paths.autonomousRuns, TEST_CASE, runId, "run.json"), "utf8"));
const neverVerify: AutoVerifier = { verify: vi.fn(async () => ({ outcome: "not_sent" as const, detail: "must not be called" })) };

/** A verifier standing in for the paid request: writes a schema-valid Sol record as the command would. */
function fakeVerifier(): AutoVerifier & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async verify({ listingId }) {
      calls.push(listingId);
      await writeSolRecord(ctx.local, { listingId, imageFile: listingId === LISTING_A ? "a.png" : "b-primary.png", raw: syntheticRawVerification({ design_similarity_index: 60, classification: "similar_alternative" }) });
      return { outcome: "succeeded", detail: "Sol record succeeded" };
    },
  };
}

const removeSolRecords = async (listingId: string) => rm(join(ctx.local, "verifications", TEST_CASE, listingId), { recursive: true, force: true });

describe("unattended sourcing from a saved analysis", () => {
  it("runs every stage with no customer action and no paid request when the owner's budget is zero", async () => {
    const siglip = fakeSiglip();
    const out = await startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "upload", env: { ...noBudget, EXA_API_KEY: "test-key-not-real" }, runner: siglip, verifier: neverVerify });
    expect(out).toMatchObject({ ok: true, status: "completed", reused: false });
    if (!out.ok) return;
    const j = await journal(out.runId!);
    expect(j.trigger).toBe("upload");
    expect(j.customerActions).toBe(0);
    expect(Object.fromEntries(Object.entries(j.stages).map(([k, v]) => [k, v.state]))).toEqual({ reference: "done", discovery: "done", extraction: "done", comparison: "done", verification: "done", result: "done" });
    // Replay is labelled as replay; every live provider failed closed with its reason, and nothing was requested.
    expect(j.sources.find((s) => s.id === "local-replay")).toMatchObject({ mode: "replay", status: "ok", listings: 4 });
    for (const live of j.sources.filter((s) => s.mode === "live")) expect(live).toMatchObject({ status: "unavailable", detail: expect.any(String) });
    expect(j.sources.filter((s) => s.mode === "live").map((s) => s.id).sort()).toEqual(Object.keys(PROVIDERS).sort());
    // Products extracted with per-field provenance.
    expect(j.extraction).toMatchObject({ products: 4, rejectedDocuments: 0 });
    const evidence = JSON.parse(await readFile(join(ctx.paths.autonomousRuns, TEST_CASE, out.runId!, "evidence.json"), "utf8")) as { products: NormalizedProduct[] };
    const a = evidence.products.find((p) => p.title.value === "[TEST] Bed A")!;
    expect(a.supplierName).toMatchObject({ value: "[TEST] Supplier A", status: "valid" });
    expect(a.supplierName.provenance[0]).toMatchObject({ method: "structured_record", locator: expect.stringContaining("suppliers[") });
    expect(a.sources[0]).toMatchObject({ acquisition: "saved_record" });
    // Comparison through the existing sourcing run, saved Sol assessments reused; no new request (budget 0).
    expect(j.comparison?.runId).toBeTruthy();
    expect(j.resultRunId).toBe(j.comparison?.runId);
    expect(j.verification).toMatchObject({ allowance: 0, attempts: [] });
    expect(j.metrics.paidRequests).toEqual({ luna: 0, sol: 0 });
    expect(neverVerify.verify).not.toHaveBeenCalled();
    const result = (await getRun(ctx.paths, TEST_CASE, j.resultRunId!))!.result!;
    expect(result.counts.verified).toBe(2);
    expect(siglip.requests.length).toBe(1);
  });

  it("reuses a finished run with the same inputs instead of repeating anything, and writes nothing new", async () => {
    const siglip = fakeSiglip();
    const first = await startAutonomousRun(ctx.paths, TEST_CASE, { env: noBudget, runner: siglip, verifier: neverVerify });
    const second = await startAutonomousRun(ctx.paths, TEST_CASE, { env: noBudget, runner: siglip, verifier: neverVerify });
    expect(second).toMatchObject({ ok: true, reused: true });
    if (!first.ok || !second.ok) return;
    expect(second.runId).toBe(first.runId);
    expect(second.resultRunId).toBe(first.resultRunId);
    expect(siglip.requests.length).toBe(1);
    expect(await listAutonomousRuns(ctx.paths, TEST_CASE)).toHaveLength(1);
  });
});

describe("new Sol comparisons within the owner's budget", () => {
  it("verifies unverified products best-ranked first, up to the per-run and daily limits, then refreshes the result", async () => {
    await removeSolRecords(LISTING_A);
    await removeSolRecords(LISTING_B);
    const verifier = fakeVerifier();
    const env = { VFSA_AUTONOMOUS_SOL_PER_RUN: "2", VFSA_AUTONOMOUS_SOL_PER_DAY: "1" };
    const out = await startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "upload", env, runner: fakeSiglip(), verifier });
    expect(out).toMatchObject({ ok: true, status: "completed" });
    if (!out.ok) return;
    const j = await journal(out.runId!);
    expect(verifier.calls).toHaveLength(1); // the daily limit, not the per-run limit, applied
    expect(j.verification).toMatchObject({ allowance: 1, stillUnverified: 1 });
    expect(j.verification!.attempts[0]).toMatchObject({ outcome: "succeeded", siglipRank: 1 });
    expect(j.metrics.paidRequests.sol).toBe(1);
    expect(j.stages.verification.detail).toMatch(/1 new request\(s\) sent, 1 succeeded; 1 product\(s\) remain unverified \(the owner's limits allow 1 now\)/);
    // A fresh result includes the new assessment.
    expect(j.resultRunId).not.toBe(j.comparison?.runId);
    expect((await getRun(ctx.paths, TEST_CASE, j.resultRunId!))!.result!.counts.verified).toBe(1);

    // The daily limit is used up: another run sends nothing more.
    const again = await startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "upload", env: { ...env, VFSA_AUTONOMOUS_SOL_PER_RUN: "3" }, runner: fakeSiglip(), verifier });
    expect(verifier.calls).toHaveLength(1);
    if (again.ok) expect((await journal(again.runId!)).verification).toMatchObject({ allowance: 0 });
  });

  it("never repeats a request whose outcome is unknown after an interruption, and counts it against the limit", async () => {
    await removeSolRecords(LISTING_A);
    const dir = join(ctx.paths.autonomousRuns, TEST_CASE, "aut-2026-11-04T09-00-00Z-abc123");
    await mkdir(dir, { recursive: true });
    const crashed = { runId: "aut-2026-11-04T09-00-00Z-abc123", caseId: TEST_CASE, status: "running", inputKey: "x", notes: [], verification: { allowance: 1, stillUnverified: 1, attempts: [{ listingId: LISTING_A, siglipRank: 1, at: new Date().toISOString(), outcome: "sending", detail: "" }] } };
    await writeFile(join(dir, "run.json"), JSON.stringify(crashed));
    const verifier = fakeVerifier();
    const out = await startAutonomousRun(ctx.paths, TEST_CASE, { trigger: "resume", env: { VFSA_AUTONOMOUS_SOL_PER_RUN: "1" }, runner: fakeSiglip(), verifier });
    expect(out.ok).toBe(true);
    expect(verifier.calls).toEqual([]);
    if (out.ok) expect((await journal(out.runId!)).verification?.skipped).toEqual([{ listingId: LISTING_A, reason: expect.stringContaining("never repeated") }]);
    const settled = (await listAutonomousRuns(ctx.paths, TEST_CASE)).find((r) => r.runId === crashed.runId)!;
    expect(settled.status).toBe("interrupted");
    expect(settled.verification!.attempts[0].outcome).toBe("unknown");
  });

  it("treats unusable owner settings as zero", () => {
    expect(ownerBudget({})).toEqual({ solPerRun: 0, solPerDay: 0, maxListings: 20, autoAnalysis: false, lunaPerDay: 20, lunaPerUpload: 10, problems: [] });
    const b = ownerBudget({ VFSA_AUTONOMOUS_SOL_PER_RUN: "lots", VFSA_AUTONOMOUS_ANALYSIS: "yes", VFSA_AUTONOMOUS_MAX_LISTINGS: "500" });
    expect(b).toMatchObject({ solPerRun: 0, solPerDay: 0, autoAnalysis: false, maxListings: 50 });
    expect(b.problems).toHaveLength(2);
    expect(ownerBudget({ OPENAI_API_KEY: "set" }).solPerRun).toBe(0); // credentials alone enable nothing
  });
});

describe("a photo that has not been analysed yet", () => {
  it("waits without asking anyone, and analyses once only when the owner enabled it", async () => {
    const upload = await stageUpload(ctx.paths, new Uint8Array(makePng(64, 48, 40)), "chair.png");
    const caseId = caseIdForUpload(upload.id);
    const waiting = await startAutonomousRun(ctx.paths, caseId, { trigger: "upload", env: noBudget, runner: fakeSiglip(), verifier: neverVerify });
    expect(waiting).toMatchObject({ ok: true, status: "waiting" });
    if (waiting.ok) expect((await listAutonomousRuns(ctx.paths, caseId)).at(-1)?.waiting).toMatchObject({ reason: "analysis_off" });
    const analyzed: string[] = [];
    const analyze = vi.fn(async (...args: [unknown, string]) => {
      analyzed.push(args[1]);
      return { ok: false as const, status: 503 as const, code: "provider_unavailable", message: "[TEST] provider unavailable" };
    });
    // A page visit never analyses, even with the owner's switch on.
    const visit = await startAutonomousRun(ctx.paths, caseId, { env: { VFSA_AUTONOMOUS_ANALYSIS: "1", OPENAI_API_KEY: "test-key-not-real" }, runner: fakeSiglip(), verifier: neverVerify, analyze });
    expect(visit).toMatchObject({ ok: true, status: "waiting", reused: true });
    expect(analyze).not.toHaveBeenCalled();
    const auto = await startAutonomousRun(ctx.paths, caseId, { trigger: "upload", env: { VFSA_AUTONOMOUS_ANALYSIS: "1", OPENAI_API_KEY: "test-key-not-real" }, runner: fakeSiglip(), verifier: neverVerify, analyze });
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(analyzed).toEqual([upload.id]);
    expect(auto).toMatchObject({ ok: true, status: "failed" });
  });
});

describe("customer surface", () => {
  it("starts through a local-only route and reuses the finished run", async () => {
    const { POST, GET } = await import("../../../app/api/sourcing/autonomous/[caseId]/route");
    const { localRequest } = await import("../ui/test-fixtures");
    vi.stubEnv("VFSA_LOCAL_SOURCING_UI", "1");
    vi.stubEnv("VFSA_REPO_ROOT", ctx.root);
    const params = { params: Promise.resolve({ caseId: TEST_CASE }) };
    const post = (init: Parameters<typeof localRequest>[1] = {}) => POST(localRequest(`/api/sourcing/autonomous/${TEST_CASE}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "start" }), ...init }), params);
    expect((await post({ origin: "http://evil.example" })).status).toBe(403);
    expect((await post({ host: "sourcing.example.com" })).status).toBe(403);
    const first = await post();
    expect(first.status).toBe(201);
    const latest = (await (await GET(localRequest(`/api/sourcing/autonomous/${TEST_CASE}`), params)).json()) as { run: AutonomousRun };
    expect(latest.run).toMatchObject({ status: "completed", customerActions: 0 });
    // No SigLIP runner is configured in this test repository, so the saved shortlist is reused; a repeat changes nothing.
    expect((await post()).status).toBe(200);
    vi.unstubAllEnvs();
  });

  it("shows progress and recommendations without any approval control, keeping manual tools out of the way", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { AutoSourcing } = await import("../../../components/sourcing/intake/auto-sourcing");
    const out = await startAutonomousRun(ctx.paths, TEST_CASE, { env: noBudget, runner: fakeSiglip(), verifier: neverVerify });
    if (!out.ok) throw new Error("run failed");
    const html = renderToStaticMarkup(createElement(AutoSourcing, { caseId: TEST_CASE, initial: await journal(out.runId!) }));
    expect(html).toContain("Your recommendations are ready");
    expect(html).toContain(`/sourcing/results/${TEST_CASE}/${out.resultRunId}`);
    expect(html).toContain("4 products found among products already saved on this computer");
    expect(html).toContain("Live search on Alibaba.com is not switched on yet");
    expect(html).not.toMatch(/approve|confirm|<button|<input|<form/i);
  });
});
