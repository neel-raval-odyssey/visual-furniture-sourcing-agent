import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { writeJsonAtomic } from "../discovery/providers/apify/run-journal";
import type { SourcingEntry } from "../orchestration/assemble";
import type { ImageSimilarityRunner } from "../shortlisting/embedding-client";
import { analyzeUpload, getAnalysisStatus, type AnalyzeDeps } from "../ui/analysis/analyze-upload";
import { caseIdForUpload, listAttempts } from "../ui/analysis/attempts";
import { CASE_ID, getRun, runManifestDir, type Paths } from "../ui/data";
import { startCatalogueSearch } from "../ui/discovery/catalogue-search";
import { startOfflineRun } from "../ui/offline-run";
import { listUploads } from "../ui/uploads";
import { loadSavedFingerprint, type SavedFingerprint } from "../understanding/saved/saved-fingerprint";
import { ownerBudget, type OwnerBudget } from "./budget";
import { acquireProcessLock } from "./case-lock";
import type { DiscoverySource, EvidenceDocument } from "./evidence";
import { completeness, extractProducts } from "./normalize";
import { readLedger, reservePaidRequest, settleAbandoned, settlePaidRequest, solRequestKey, usage } from "./paid-ledger";
import { liveProviderSources, localReplaySource } from "./sources";

/**
 * SourcingOrchestrator: the unattended workflow after a photo is uploaded.
 *
 *   reference (saved analysis, or one automatic analysis if the owner allows)
 *   → discovery (every configured source; live ones only when authorized)
 *   → extraction and quality checks (per-field provenance)
 *   → comparison (image checks, local SigLIP 2, saved Sol reuse: the existing sourcing run)
 *   → new Sol comparisons within the owner's budget, best SigLIP ranks first
 *   → recommendations (a fresh sourcing result when new assessments arrived)
 *
 * What starts a run decides whether it may pay for anything:
 * - "upload" (the job a new photo starts) and "resume" (that job continued after
 *   the server stopped) may spend within the owner's budget;
 * - "visit" (a page was opened) never makes a paid request: no analysis, no
 *   Sol. It may redo free local work when the saved evidence changed, and
 *   writes nothing when nothing changed.
 *
 * One run per photo at a time, across processes (a lock file naming the
 * holder's process). Every Sol request is reserved in the shared ledger
 * before it is sent; a request that may have been sent is never sent again.
 * No step asks the end user anything.
 */

export const AUTONOMOUS_RUN_ID = /^aut-[0-9TZ-]+-[0-9a-f]{6}$/;
export const STAGE_NAMES = ["reference", "discovery", "extraction", "comparison", "verification", "result"] as const;
export type AutoStage = (typeof STAGE_NAMES)[number];
export type AutoStageState = "pending" | "running" | "done" | "skipped" | "waiting" | "failed";
export type AutoTrigger = "upload" | "resume" | "visit";

export interface SolAttempt {
  listingId: string;
  siglipRank: number | null;
  at: string;
  /** Ledger reservation made (and flushed) before the request. */
  reservationId?: string;
  /** "sending": written before the request; still "sending" after a crash means the outcome is unknown, and it is never repeated. */
  outcome: "sending" | "succeeded" | "not_succeeded" | "not_sent" | "unknown";
  detail: string;
}

export type WaitingReason = "analysis_off" | "analysis_limit" | "analysis_in_progress" | "analysis_unavailable" | "no_furniture" | "analysis_unsuccessful" | "same_photo";

export interface AutonomousRun {
  recordType: "autonomous_sourcing_run";
  schemaVersion: 1;
  runId: string;
  caseId: string;
  createdAt: string;
  updatedAt: string;
  /** What started the run (older journals have none: they were started by a page visit). */
  trigger?: AutoTrigger;
  status: "running" | "completed" | "waiting" | "failed" | "interrupted";
  waiting?: { reason: WaitingReason; message: string } | null;
  /** The same photo was uploaded before as this upload; it is followed instead of being analysed again. */
  sameAsUpload?: string | null;
  /** Hash of the analysis and the product evidence used; a completed run with the same key is reused. */
  inputKey: string | null;
  /** Limits this run worked within (a page visit's are always zero). */
  budget: Omit<OwnerBudget, "problems">;
  stages: Record<AutoStage, { state: AutoStageState; detail: string | null; at: string | null }>;
  sources: { id: string; mode: "live" | "replay"; label: string; status: string; detail: string; listings: number }[];
  extraction: { products: number; rejectedDocuments: number; extractorUse: Record<string, number>; complete: number; fieldCoverage: Record<string, number> } | null;
  comparison: { discoveryId: string; runId: string | null; reused: boolean } | null;
  verification: { allowance: number; attempts: SolAttempt[]; skipped?: { listingId: string; reason: string }[]; stillUnverified: number } | null;
  resultRunId: string | null;
  /** Always 0: the workflow never asks the end user for anything. */
  customerActions: 0;
  metrics: { startedAt: string; finishedAt: string | null; durationMs: number | null; paidRequests: { luna: number; sol: number } };
  /** For the developer workspace. */
  notes: string[];
}

/** Sends one Sol comparison for one listing, through the existing verification command and its records. */
export interface AutoVerifier {
  verify(input: { caseId: string; listingId: string; candidatesDir: string }): Promise<{ outcome: "succeeded" | "not_succeeded" | "not_sent"; detail: string }>;
}

export interface AutonomousDeps {
  /** Default "visit": the safe side, never paid. */
  trigger?: AutoTrigger;
  env?: Record<string, string | undefined>;
  /** Defaults to local replay plus every known live provider (which fail closed without authorization). */
  sources?: DiscoverySource[];
  /** Local SigLIP 2; null: compare only with a reusable saved shortlist. */
  runner?: ImageSimilarityRunner | null;
  verifier?: AutoVerifier;
  /** Automatic analysis of a new upload (owner switch); defaults to the existing one-request analysis. */
  analyze?: (paths: Paths, uploadId: string, attemptKey: string, deps: AnalyzeDeps) => ReturnType<typeof analyzeUpload>;
  analyzeDeps?: AnalyzeDeps;
  now?: () => Date;
  /** The upload (photo batch or catalogue ingestion) this run belongs to: its per-upload analysis limit applies. */
  scope?: string | null;
}

export type AutonomousOutcome =
  | { ok: true; runId: string | null; status: AutonomousRun["status"]; reused: boolean; resultRunId: string | null }
  | { ok: false; status: 400 | 404 | 409; code: "invalid_case" | "not_found" | "already_running" | "not_eligible"; message: string };

const caseDir = (paths: Paths, caseId: string) => join(paths.autonomousRuns, caseId);
const runDir = (paths: Paths, caseId: string, runId: string) => join(caseDir(paths, caseId), runId);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export async function listAutonomousRuns(paths: Paths, caseId: string): Promise<AutonomousRun[]> {
  if (!CASE_ID.test(caseId)) return [];
  const names = await readdir(caseDir(paths, caseId)).catch(() => [] as string[]);
  const runs: AutonomousRun[] = [];
  for (const n of names.filter((x) => AUTONOMOUS_RUN_ID.test(x)).sort()) {
    try {
      runs.push(JSON.parse(await readFile(join(runDir(paths, caseId, n), "run.json"), "utf8")) as AutonomousRun);
    } catch {
      // unreadable journals are skipped; they never cause a repeat of a paid request because the ledger and Sol records are checked too
    }
  }
  return runs;
}

/**
 * The production verifier: the existing verification command, for one listing, with at most one paid request.
 * Whether a request went out is read from the Sol record files (the command writes a record before sending),
 * not from its messages.
 */
export const defaultVerifier = (paths: Paths, env: Record<string, string | undefined>): AutoVerifier => ({
  async verify({ caseId, listingId, candidatesDir }) {
    const { runVerifyVisualCli } = await import("../cli/verify-visual");
    const { loadVerificationRecords } = await import("../verification/openai/record");
    const before = new Set((await loadVerificationRecords(paths.verifications, caseId)).records.map((r) => r.file));
    const lines: string[] = [];
    const code = await runVerifyVisualCli(["--case", caseId, "--candidates", candidatesDir, "--listing-id", listingId, "--live", "--max-paid-requests", "1"], {
      env,
      cwd: paths.root,
      repoRoot: paths.root,
      io: { out: (l) => lines.push(l), err: (l) => lines.push(l) },
    });
    const added = (await loadVerificationRecords(paths.verifications, caseId)).records.filter((r) => !before.has(r.file) && r.record.listingId === listingId);
    if (added.length === 0) return { outcome: "not_sent", detail: lines.filter((l) => l.trim()).at(-1) ?? `exit ${code}` };
    const status = added.at(-1)!.record.status;
    return { outcome: status === "succeeded" ? "succeeded" : "not_succeeded", detail: `Sol record ${status} (${added.at(-1)!.file})` };
  },
});

export async function startAutonomousRun(paths: Paths, caseId: string, deps: AutonomousDeps = {}): Promise<AutonomousOutcome> {
  if (!CASE_ID.test(caseId)) return { ok: false, status: 400, code: "invalid_case", message: "Invalid case" };
  const lock = await acquireProcessLock(join(caseDir(paths, caseId), ".run.lock"), `autonomous ${deps.trigger ?? "visit"}`).catch(() => null);
  if (!lock) return { ok: false, status: 409, code: "already_running", message: "Sourcing for this photo is already running." };
  try {
    return await run(paths, caseId, deps);
  } finally {
    await lock.release().catch(() => {});
  }
}

async function loadSaved(paths: Paths, caseId: string): Promise<SavedFingerprint | null> {
  try {
    return await loadSavedFingerprint(join(paths.predictions, `${caseId}.json`), caseId);
  } catch {
    return null;
  }
}

const sameBudget = (a: AutonomousRun["budget"], b: AutonomousRun["budget"]) => a.solPerRun === b.solPerRun && a.solPerDay === b.solPerDay && a.maxListings === b.maxListings && a.autoAnalysis === b.autoAnalysis;

/** An earlier upload of exactly the same photo that already has an analysis attempt (so a second paid analysis is never started). */
async function earlierSamePhoto(paths: Paths, uploadId: string, sha256: string): Promise<string | null> {
  for (const u of await listUploads(paths)) {
    if (u.id === uploadId || u.sha256 !== sha256) continue;
    const { attempts } = await listAttempts(paths, u.id).catch(() => ({ attempts: [] as unknown[] }));
    if (attempts.length) return u.id;
  }
  return null;
}

async function run(paths: Paths, caseId: string, deps: AutonomousDeps): Promise<AutonomousOutcome> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const trigger: AutoTrigger = deps.trigger ?? "visit";
  const paid = trigger !== "visit";
  const owner = ownerBudget(env);
  // A page visit never pays: its limits are zero whatever the owner configured.
  const budget: AutonomousRun["budget"] = paid
    ? { solPerRun: owner.solPerRun, solPerDay: owner.solPerDay, maxListings: owner.maxListings, autoAnalysis: owner.autoAnalysis, lunaPerDay: owner.lunaPerDay, lunaPerUpload: owner.lunaPerUpload }
    : { solPerRun: 0, solPerDay: 0, maxListings: owner.maxListings, autoAnalysis: false, lunaPerDay: 0, lunaPerUpload: 0 };

  // This process holds the photo's lock, so a journal still "running" belongs to a process that stopped.
  const earlier = await listAutonomousRuns(paths, caseId);
  for (const r of earlier.filter((x) => x.status === "running")) {
    r.status = "interrupted";
    for (const a of r.verification?.attempts ?? []) if (a.outcome === "sending") a.outcome = "unknown";
    r.notes.push(`Interrupted; settled at ${now().toISOString()}. Any Sol request it may have sent is not repeated.`);
    await writeJsonAtomic(join(runDir(paths, caseId, r.runId), "run.json"), r);
  }
  // Likewise, an open ledger reservation of this photo was left by a stopped run: it stays counted, as "unknown".
  const ledger = await readLedger(paths.autonomousRuns).catch(() => null);
  if (ledger?.requests.some((r) => r.caseId === caseId && r.outcome === "reserved")) await settleAbandoned(paths.autonomousRuns, caseId, now());
  const previous = earlier.at(-1) ?? null;
  const unchanged = (): AutonomousOutcome => ({ ok: true, runId: previous?.runId ?? null, status: previous?.status ?? "waiting", reused: true, resultRunId: previous?.resultRunId ?? null });

  // Assigned inside open(); declared this way so TypeScript does not narrow it to null.
  let journal = null as AutonomousRun | null;
  const startedAt = now();
  const stamp = () => now().toISOString();
  const runId = `aut-${startedAt.toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z")}-${randomUUID().slice(0, 6)}`;
  const dir = runDir(paths, caseId, runId);
  const save = async () => {
    journal!.updatedAt = stamp();
    await writeJsonAtomic(join(dir, "run.json"), journal);
  };
  /** The journal is written only once there is work to record, so an unchanged page visit writes nothing. */
  const open = async (): Promise<AutonomousRun> => {
    if (journal) return journal;
    journal = {
      recordType: "autonomous_sourcing_run",
      schemaVersion: 1,
      runId,
      caseId,
      createdAt: startedAt.toISOString(),
      updatedAt: startedAt.toISOString(),
      trigger,
      status: "running",
      waiting: null,
      sameAsUpload: null,
      inputKey: null,
      budget,
      stages: Object.fromEntries(STAGE_NAMES.map((s) => [s, { state: "pending", detail: null, at: null }])) as AutonomousRun["stages"],
      sources: [],
      extraction: null,
      comparison: null,
      verification: null,
      resultRunId: null,
      customerActions: 0,
      metrics: { startedAt: startedAt.toISOString(), finishedAt: null, durationMs: null, paidRequests: { luna: 0, sol: 0 } },
      notes: [
        ...owner.problems.map((p) => `Owner configuration: ${p}`),
        ...(paid ? [] : ["Started by opening a page: a page visit never makes a paid request."]),
      ],
    };
    await save();
    return journal;
  };
  const stage = async (name: AutoStage, state: AutoStageState, detail: string | null) => {
    const j = await open();
    j.stages[name] = { state, detail, at: stamp() };
    await save();
  };
  const finish = async (status: AutonomousRun["status"]): Promise<Extract<AutonomousOutcome, { ok: true }>> => {
    const j = await open();
    j.status = status;
    j.metrics.finishedAt = stamp();
    j.metrics.durationMs = Date.parse(j.metrics.finishedAt) - startedAt.getTime();
    for (const s of STAGE_NAMES) if (j.stages[s].state === "pending") j.stages[s] = { state: "skipped", detail: j.stages[s].detail, at: stamp() };
    await save();
    return { ok: true as const, runId, status, reused: false, resultRunId: j.resultRunId };
  };
  const wait = async (reason: WaitingReason, message: string) => {
    const j = await open();
    j.waiting = { reason, message };
    await stage("reference", "waiting", message);
    return finish("waiting");
  };

  // 1. Reference: the saved analysis, or (upload job only) one automatic analysis when the owner allows it.
  let saved = await loadSaved(paths, caseId);
  if (!saved) {
    if (!paid) return unchanged(); // a page visit never starts an analysis
    await stage("reference", "running", null);
    const upload = (await listUploads(paths)).find((u) => caseIdForUpload(u.id) === caseId);
    if (!upload) {
      await stage("reference", "failed", "No such photo.");
      await finish("failed");
      return { ok: false, status: 404, code: "not_found", message: "No such photo" };
    }
    const status = await getAnalysisStatus(paths, upload.id, env);
    if (status.state === "analyzing") return wait("analysis_in_progress", "The photo is being analysed; sourcing continues when the analysis is saved.");
    if (status.state === "not_identified") return wait("no_furniture", "The analysis did not find furniture to search for in this photo.");
    if (status.state !== "ready" && status.state !== "unavailable" && status.state !== "blocked") {
      return wait("analysis_unsuccessful", "The photo's analysis did not finish successfully, and a paid analysis is never repeated automatically.");
    }
    const same = await earlierSamePhoto(paths, upload.id, upload.sha256);
    if (same) {
      (await open()).sameAsUpload = same;
      return wait("same_photo", `The same photo was uploaded before (${same}); its analysis and results are used rather than paying for a second analysis.`);
    }
    if (!budget.autoAnalysis) return wait("analysis_off", "Automatic photo analysis is switched off in this computer's configuration (VFSA_AUTONOMOUS_ANALYSIS), so sourcing cannot start yet.");
    if (status.state !== "ready") return wait("analysis_unavailable", status.message);
    // Reserved in the shared ledger first: the owner's daily and per-upload analysis limits, and never twice for one photo.
    const lunaReservation = await reservePaidRequest(
      paths.autonomousRuns,
      { kind: "luna", caseId, listingId: upload.id, requestKey: status.attemptKey, runId, scope: deps.scope ?? null },
      { perPhoto: 1, perDay: budget.lunaPerDay, perScope: deps.scope ? budget.lunaPerUpload : undefined },
      now(),
    ).catch((e: unknown) => ({ ok: false as const, reason: "ledger_unreadable" as const, detail: e instanceof Error ? e.message : "the ledger could not be updated" }));
    if (!lunaReservation.ok) return wait("analysis_limit", `Analysis deferred: ${lunaReservation.detail}.`);
    await stage("reference", "running", "Analysing the photo (one GPT-6 Luna request, owner-enabled).");
    const analysed = await (deps.analyze ?? analyzeUpload)(paths, upload.id, status.attemptKey, deps.analyzeDeps ?? { env }).catch((e: unknown) => ({ ok: false as const, status: 503 as const, code: "error", message: e instanceof Error ? e.message : "failed", attempt: undefined }));
    const attempt = analysed.attempt ?? null;
    // Counted when the request may have left this computer (the attempt journal says so before sending).
    const maySent = !attempt || !!attempt.sendStartedAt;
    if (maySent) journal!.metrics.paidRequests.luna = 1;
    await settlePaidRequest(paths.autonomousRuns, lunaReservation.id, !maySent ? "not_sent" : analysed.ok ? "succeeded" : attempt ? "not_succeeded" : "unknown", analysed.ok ? "analysed" : analysed.message, now()).catch(() =>
      journal!.notes.push(`The ledger outcome of ${lunaReservation.id} could not be written; it stays counted.`),
    );
    if (!analysed.ok) {
      await stage("reference", "failed", `Automatic analysis did not complete: ${analysed.message}`);
      return finish("failed");
    }
    saved = await loadSaved(paths, caseId);
    if (!saved) return wait("no_furniture", "The analysis finished but did not identify furniture to search for.");
  }
  if (saved.fingerprint.source.dataSource === "mock") {
    if (!journal) return { ok: false, status: 409, code: "not_eligible", message: "Synthetic analyses are not sourced." };
    await stage("reference", "failed", "Synthetic analyses are not sourced.");
    return finish("failed");
  }
  const referenceDetail = `${saved.fingerprint.category ?? "furniture"} (analysis ${saved.fingerprint.id})`;

  // 2. Discovery: every source; live ones fail closed without authorization.
  const sources = deps.sources ?? [localReplaySource(paths), ...(await liveProviderSources(paths, env))];
  const docs: EvidenceDocument[] = [];
  const fixtures: { documentId: string; reason: string }[] = [];
  const seen = new Set<string>();
  const sourceRows: AutonomousRun["sources"] = [];
  for (const source of sources) {
    const out = await source.discover({ caseId, fingerprint: saved, maxListings: budget.maxListings }).catch((e: unknown) => ({ status: "failed" as const, reason: e instanceof Error ? e.message : "failed" }));
    const listings = out.status === "ok" ? out.listings : [];
    sourceRows.push({ id: source.id, mode: source.mode, label: source.label, status: out.status, detail: out.status === "ok" ? out.detail : out.reason, listings: listings.length });
    for (const l of listings) {
      if (seen.size >= budget.maxListings && !seen.has(l.marketplaceProductId)) break;
      seen.add(l.marketplaceProductId);
      for (const d of l.evidence) {
        // A hand-written test page is never evidence about a real product, whatever source returned it.
        if (d.acquisition === "fixture") fixtures.push({ documentId: d.documentId, reason: "hand-written test fixture; never product evidence" });
        else docs.push(d);
      }
    }
  }

  // 3. Extraction and quality checks, with provenance for every field (in memory until there is something new to record).
  const extracted = extractProducts(docs);
  extracted.rejectedDocuments.push(...fixtures);
  const inputKey = sha(JSON.stringify({ fp: saved.fingerprint.id, products: extracted.products.map((p) => [p.marketplaceProductId, p.sources.map((s) => s.documentId)]) }));
  // Same analysis and evidence as a finished run: reuse it rather than repeat anything (paid runs also need the same limits).
  const same = earlier.filter((r) => r.status === "completed" && r.inputKey === inputKey && (!paid || sameBudget(r.budget, budget))).at(-1);
  if (same && !journal) return { ok: true, runId: same.runId, status: "completed", reused: true, resultRunId: same.resultRunId };

  const j = await open();
  j.stages.reference = { state: "done", detail: referenceDetail, at: stamp() };
  j.sources = sourceRows;
  const live = sourceRows.filter((s) => s.mode === "live");
  j.stages.discovery = { state: "done", detail: `${seen.size} listing(s); live sources: ${live.length ? live.map((s) => `${s.id} ${s.status}`).join(", ") : "none configured"}; replay: ${sourceRows.filter((s) => s.mode === "replay").map((s) => `${s.listings} saved`).join(", ") || "none"}`, at: stamp() };
  const fieldCoverage: Record<string, number> = {};
  let complete = 0;
  for (const p of extracted.products) {
    if (completeness(p).missing.length === 0) complete++;
    for (const [name, f] of Object.entries({ title: p.title, supplierName: p.supplierName, supplierProfileUrl: p.supplierProfileUrl, images: p.images, priceTiers: p.priceTiers, minimumOrder: p.minimumOrder })) fieldCoverage[name] = (fieldCoverage[name] ?? 0) + (f.value !== null ? 1 : 0);
  }
  j.extraction = { products: extracted.products.length, rejectedDocuments: extracted.rejectedDocuments.length, extractorUse: extracted.extractorUse, complete, fieldCoverage };
  j.inputKey = inputKey;
  await writeJsonAtomic(join(dir, "evidence.json"), { recordType: "autonomous_product_evidence", schemaVersion: 1, runId, caseId, ...extracted });
  await stage("extraction", "done", `${extracted.products.length} product(s), ${complete} with every main field; ${extracted.rejectedDocuments.length} document(s) rejected`);
  if (same) {
    j.notes.push(`Same inputs as ${same.runId}; its results are reused and nothing is repeated.`);
    j.comparison = same.comparison;
    j.verification = same.verification ? { ...same.verification, attempts: [], skipped: [] } : null;
    j.resultRunId = same.resultRunId;
    for (const s of ["comparison", "verification", "result"] as const) j.stages[s] = { state: "skipped", detail: `reused from ${same.runId}`, at: stamp() };
    return { ...(await finish("completed")), reused: true };
  }
  if (extracted.products.length === 0) {
    await stage("comparison", "skipped", "No products were found to compare.");
    return finish("completed");
  }

  // 4. Comparison: image checks, local SigLIP 2 and saved Sol reuse (the existing sourcing run over the replayed set).
  await stage("comparison", "running", null);
  const compared = await startCatalogueSearch(paths, caseId, deps.runner === undefined ? { now } : { runner: deps.runner, now });
  if (!compared.ok) {
    await stage("comparison", "failed", compared.message);
    return finish("failed");
  }
  j.comparison = { discoveryId: compared.discoveryId, runId: compared.runId, reused: compared.reusedRun };
  j.resultRunId = compared.runId;
  if (!compared.runId) {
    await stage("comparison", "done", "None of the products has a usable photo, so nothing could be compared.");
    return finish("completed");
  }
  await stage("comparison", "done", `${compared.withPhoto} of ${compared.products} product(s) with a photo compared${compared.reusedRun ? " (earlier comparison reused)" : ""}`);

  // 5. New Sol comparisons within the owner's budget, best SigLIP ranks first; each reserved in the ledger first; never a repeat.
  await stage("verification", "running", null);
  const result = (await getRun(paths, caseId, compared.runId))?.result ?? null;
  const pending = (result?.unverified ?? [])
    .filter((e: SourcingEntry) => (e.verification.status === "missing" || e.verification.status === "stale") && e.imageEvidence.image !== null)
    .sort((a: SourcingEntry, b: SourcingEntry) => (a.retrieval.siglipRank ?? Infinity) - (b.retrieval.siglipRank ?? Infinity));
  const used = usage((await readLedger(paths.autonomousRuns).catch(() => ({ requests: [] }))).requests, startedAt, caseId);
  const allowance = Math.max(0, Math.min(budget.solPerRun - used.forCase, budget.solPerDay - used.today, pending.length));
  j.verification = { allowance, attempts: [], skipped: [], stillUnverified: pending.length };
  const manifestDir = await runManifestDir(paths, caseId, compared.runId);
  const verifier = deps.verifier ?? defaultVerifier(paths, env);
  let succeeded = 0;
  let stopReason: string | null = null;
  // Second, independent guard: a product any earlier run of this photo tried (whatever the outcome, unless provably not sent) is not tried again.
  const triedBefore = new Set(earlier.flatMap((r) => r.verification?.attempts ?? []).filter((a) => a.outcome !== "not_sent").map((a) => a.listingId));
  if (allowance > 0 && manifestDir && result) {
    for (const entry of pending) {
      if (j.verification.attempts.length >= allowance) break;
      if (triedBefore.has(entry.listingId)) {
        j.verification.skipped!.push({ listingId: entry.listingId, reason: "an earlier run already tried this comparison; it is never repeated automatically" });
        continue;
      }
      const requestKey = solRequestKey({ caseId, listingId: entry.listingId, candidateSha256: entry.imageEvidence.image!.sha256, referenceSha256: result.reference.sha256, model: result.models.sol.model, instructionsVersion: result.models.sol.instructionsVersion });
      const reserved = await reservePaidRequest(paths.autonomousRuns, { caseId, listingId: entry.listingId, requestKey, runId }, { perPhoto: budget.solPerRun, perDay: budget.solPerDay }, now()).catch(
        (e: unknown) => ({ ok: false as const, reason: "ledger_unreadable" as const, detail: e instanceof Error ? e.message : "the ledger could not be updated" }),
      );
      if (!reserved.ok) {
        if (reserved.reason === "already_attempted") {
          j.verification.skipped!.push({ listingId: entry.listingId, reason: reserved.detail });
          continue;
        }
        stopReason = reserved.detail;
        break;
      }
      const attempt: SolAttempt = { listingId: entry.listingId, siglipRank: entry.retrieval.siglipRank, at: stamp(), reservationId: reserved.id, outcome: "sending", detail: "" };
      j.verification.attempts.push(attempt);
      await save(); // the reservation is on disk and the journal says "sending" before the request can leave
      const out = await verifier.verify({ caseId, listingId: entry.listingId, candidatesDir: relative(paths.root, manifestDir) }).catch((e: unknown) => ({ outcome: "not_succeeded" as const, detail: e instanceof Error ? e.message : "failed" }));
      attempt.outcome = out.outcome;
      attempt.detail = out.detail.slice(0, 300);
      await settlePaidRequest(paths.autonomousRuns, reserved.id, out.outcome, attempt.detail, now()).catch(() => j.notes.push(`The ledger outcome of ${reserved.id} could not be written; it stays counted.`));
      if (out.outcome !== "not_sent") j.metrics.paidRequests.sol++;
      if (out.outcome === "succeeded") succeeded++;
      await save();
    }
  }
  j.verification.stillUnverified = pending.length - succeeded;
  const why =
    budget.solPerRun === 0
      ? paid
        ? "the owner's Sol budget is 0"
        : "a page visit never makes a paid request"
      : stopReason ?? (allowance < Math.min(budget.solPerRun, pending.length) ? `the owner's limits allow ${allowance} now` : j.verification.skipped!.length ? "earlier attempts are never repeated automatically" : null);
  await stage(
    "verification",
    "done",
    `${result?.counts.verified ?? 0} saved assessment(s) reused; ${j.metrics.paidRequests.sol} new request(s) sent, ${succeeded} succeeded; ${j.verification.stillUnverified} product(s) remain unverified${j.verification.stillUnverified && why ? ` (${why})` : ""}`,
  );

  // 6. Recommendations: a fresh result when new assessments arrived; otherwise the comparison's result.
  await stage("result", "running", null);
  if (succeeded > 0) {
    const refreshed = await startOfflineRun(paths, caseId, deps.runner === undefined ? { now } : { runner: deps.runner, now }, { kind: "automatic", discoveryId: compared.discoveryId });
    if (refreshed.ok) j.resultRunId = refreshed.runId;
    else j.notes.push(`The result could not be refreshed with the new assessments: ${refreshed.message}`);
  }
  await stage("result", "done", `Recommendations in sourcing run ${j.resultRunId}`);
  return finish("completed");
}
