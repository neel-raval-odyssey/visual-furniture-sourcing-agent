import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { listAutonomousRuns, startAutonomousRun, type AutonomousDeps, type AutonomousOutcome } from "../autonomous/run";
import { acquireProcessLock } from "../autonomous/case-lock";
import type { FurnitureFingerprint } from "../domain";
import type { ImageSimilarityRunner } from "../shortlisting/embedding-client";
import { webAnalysisSettings } from "../ui/analysis/analyze-upload";
import { caseIdForUpload } from "../ui/analysis/attempts";
import { FURNITURE_UNDERSTANDING_INSTRUCTIONS_VERSION } from "../understanding/openai/instructions";
import { getRun, type Paths } from "../ui/data";
import { defaultRunner } from "../ui/offline-run";
import { stageUpload } from "../ui/uploads";
import { loadSavedFingerprint } from "../understanding/saved/saved-fingerprint";
import { ImageRejected, imageSignals } from "./image-signals";
import { imageFile, matchBySignals, resolveIdentity, structuralDifferences, upgradeSignals, type IdentityResult } from "./identity";
import { ensureLegacyItems } from "./migrate";
import { currentOffer, freshnessPolicy, readOffers, recordOffer, refreshAvailable, snapshotFromEntry } from "./offers";
import { extractPdfImages, PdfRejected } from "./pdf";
import { appendMessages, parseRefinement, refinementReply } from "./conversation";
import {
  listRecords,
  newId,
  ownerDir,
  readRecord,
  withOwnerLock,
  writeBytes,
  writeRecord,
  type Conversation,
  type FurnitureItem,
  type IngestionJob,
  type ItemJob,
  type Occurrence,
  type SourceDocument,
} from "./store";

/**
 * One ingestion path for everything a person can put into the conversation:
 * a photo, several photos, or PDF catalogues. Uploading is the only action.
 *
 * submit(): records the documents, the person's message and one durable
 * ingestion job, idempotently (the same request id never creates a second
 * job), before anything is acknowledged.
 *
 * runIngestion(): expands documents into furniture pictures (a PDF page can
 * hold several products; each embedded photo is one, with its page and
 * position), then handles each picture as its own resumable item: identity
 * (cheap signals first; the registry), then the existing autonomous sourcing
 * pipeline for the item's case (analysis within the owner's limits, local
 * SigLIP 2 comparison, saved Sol reuse, budgeted Sol), then supplier offers.
 * Furniture seen before is not analysed or compared again. One failing item
 * never restarts or blocks the others.
 */

export const INGEST_LIMITS = {
  maxFiles: 50,
  maxImageBytes: 10 * 1024 * 1024,
  maxPdfBytes: 60 * 1024 * 1024,
  maxTotalBytes: 150 * 1024 * 1024,
  maxItemsPerUpload: 300,
  /** Embedded pictures smaller than this share of their page are decoration (icons, logos, swatches). */
  minPageShare: 0.02,
};
export const REQUEST_ID = /^[A-Za-z0-9-]{8,80}$/;

export interface IncomingFile {
  name: string;
  bytes: Uint8Array;
}

type Kind = "pdf" | "png" | "jpeg" | "webp";
function sniff(b: Uint8Array): Kind | null {
  const head = Buffer.from(b.subarray(0, 1024)).toString("latin1");
  if (head.includes("%PDF-")) return "pdf";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "webp";
  return null;
}
const EXT: Record<Kind, string> = { pdf: "pdf", png: "png", jpeg: "jpg", webp: "webp" };
const cleanName = (n: string) => n.replace(/[\u0000-\u001f\\/]+/g, " ").trim().slice(0, 120) || "file";

export type SubmitOutcome =
  | { ok: true; conversationId: string; ingestionId: string | null; reused: boolean }
  | { ok: false; status: 400 | 404 | 413; code: string; message: string };

export async function submit(
  paths: Paths,
  owner: string,
  input: { conversationId: string | null; requestId: string; files: IncomingFile[]; text: string | null },
  now: Date = new Date(),
): Promise<SubmitOutcome> {
  if (!REQUEST_ID.test(input.requestId)) return { ok: false, status: 400, code: "invalid_request", message: "A request id is required." };
  const text = input.text?.trim().slice(0, 2000) || null;
  if (!input.files.length && !text) return { ok: false, status: 400, code: "empty", message: "Add a photo, several photos or a PDF catalogue." };
  if (input.files.length > INGEST_LIMITS.maxFiles) return { ok: false, status: 413, code: "too_many_files", message: `At most ${INGEST_LIMITS.maxFiles} files at a time.` };
  const total = input.files.reduce((n, f) => n + f.bytes.length, 0);
  if (total > INGEST_LIMITS.maxTotalBytes) return { ok: false, status: 413, code: "too_large", message: `At most ${INGEST_LIMITS.maxTotalBytes / 1024 / 1024} MB at a time.` };
  return withOwnerLock(paths, owner, async () => {
    const reqFile = join(ownerDir(paths, owner), "requests", `${input.requestId}.json`);
    const earlier = await readFile(reqFile, "utf8").then((t) => JSON.parse(t) as { conversationId: string; ingestionId: string | null }).catch(() => null);
    if (earlier) return { ok: true, conversationId: earlier.conversationId, ingestionId: earlier.ingestionId, reused: true };

    let conversation: Conversation | null = null;
    if (input.conversationId) {
      conversation = await readRecord<Conversation>(paths, owner, "conversation", input.conversationId).catch(() => null);
      if (!conversation) return { ok: false, status: 404, code: "not_found", message: "No such conversation." };
    } else {
      conversation = {
        recordType: "conversation",
        schemaVersion: 1,
        conversationId: newId("cnv", now),
        ownerId: owner,
        title: input.files.length ? cleanName(input.files[0].name) + (input.files.length > 1 ? ` and ${input.files.length - 1} more` : "") : (text ?? "New conversation").slice(0, 60),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        messages: [],
        activeFilter: null,
      };
    }
    const at = now.toISOString();
    let ingestionId: string | null = null;
    if (!input.files.length) {
      // Text only: an optional refinement of the results shown; no model is needed for it.
      const parsed = parseRefinement(text!, conversation.activeFilter);
      conversation.activeFilter = parsed.filter;
      appendMessages(conversation, [
        { messageId: newId("msg", now), at, role: "user", kind: "text", text: text! },
        { messageId: newId("msg", now), at, role: "assistant", kind: "refinement", text: refinementReply(parsed), filter: parsed.filter },
      ]);
    } else {
      ingestionId = newId("ing", now);
      const documentIds: string[] = [];
      const rejected: string[] = [];
      for (const f of input.files) {
        const kind = sniff(f.bytes);
        const name = cleanName(f.name);
        const limit = kind === "pdf" ? INGEST_LIMITS.maxPdfBytes : INGEST_LIMITS.maxImageBytes;
        const problem = !kind ? "not a photo (PNG, JPEG or WebP) or a PDF" : f.bytes.length === 0 ? "the file is empty" : f.bytes.length > limit ? `larger than ${limit / 1024 / 1024} MB` : null;
        const doc: SourceDocument = {
          recordType: "source_document",
          schemaVersion: 1,
          documentId: newId("doc", now),
          ownerId: owner,
          conversationId: conversation.conversationId,
          ingestionId,
          kind: kind === "pdf" ? "pdf" : "photo",
          name,
          sha256: createHash("sha256").update(f.bytes).digest("hex"),
          bytes: f.bytes.length,
          storedAs: "",
          uploadedAt: at,
          pages: null,
          extraction: null,
          rejected: problem,
        };
        if (!problem) {
          doc.storedAs = `documents/${doc.documentId}/original.${EXT[kind!]}`;
          await writeBytes(join(ownerDir(paths, owner), doc.storedAs), f.bytes);
        } else rejected.push(`${name}: ${problem}`);
        await writeRecord(paths, owner, "document", doc.documentId, doc);
        documentIds.push(doc.documentId);
      }
      const usable = documentIds.length - rejected.length;
      appendMessages(conversation, [{ messageId: newId("msg", now), at, role: "user", kind: "upload", text: text ?? "", documentIds, ingestionId: usable ? ingestionId : undefined }]);
      if (rejected.length) appendMessages(conversation, [{ messageId: newId("msg", now), at, role: "assistant", kind: "status", text: `Not used: ${rejected.join("; ")}.` }]);
      if (usable) {
        const job: IngestionJob = {
          recordType: "ingestion_job",
          schemaVersion: 1,
          ingestionId,
          ownerId: owner,
          conversationId: conversation.conversationId,
          requestId: input.requestId,
          createdAt: at,
          updatedAt: at,
          state: "queued",
          starts: 0,
          documentIds,
          expanded: [],
          items: [],
          events: [{ at, type: "received", detail: `${usable} file(s)` }],
        };
        await writeRecord(paths, owner, "ingestion", ingestionId, job);
      } else ingestionId = null;
    }
    await writeRecord(paths, owner, "conversation", conversation.conversationId, conversation);
    await mkdir(join(reqFile, ".."), { recursive: true });
    await writeFile(reqFile, JSON.stringify({ conversationId: conversation.conversationId, ingestionId }), { flag: "wx" });
    return { ok: true, conversationId: conversation.conversationId, ingestionId, reused: false };
  });
}

// ---------------------------------------------------------------- running

export interface IngestDeps extends Omit<AutonomousDeps, "trigger" | "scope" | "now"> {
  /** Local SigLIP 2 for identity checks of look-alike pictures; null: none (look-alikes stay separate, unlinked). */
  identityRunner?: ImageSimilarityRunner | null;
  now?: () => Date;
  busyRetry?: { attempts: number; ms: number };
}

const active = new Map<string, Promise<void>>();
export const whenIngestionsIdle = async () => {
  while (active.size) await Promise.all([...active.values()]);
};

/** Runs (or continues) a job in this process's background; once per process, and one process at a time (lock file). */
export function launchIngestion(paths: Paths, owner: string, ingestionId: string, deps: IngestDeps = {}): Promise<void> {
  const k = `${owner}/${ingestionId}`;
  const running = active.get(k);
  if (running) return running;
  const work = runIngestion(paths, owner, ingestionId, deps)
    .catch(async (error: unknown) => {
      const job = await readRecord<IngestionJob>(paths, owner, "ingestion", ingestionId).catch(() => null);
      if (job) {
        job.events.push({ at: new Date().toISOString(), type: "error", detail: (error instanceof Error ? error.message : "unknown").slice(0, 300) });
        await writeRecord(paths, owner, "ingestion", ingestionId, job).catch(() => {});
      }
    })
    .finally(() => active.delete(k));
  active.set(k, work);
  return work;
}

/** At server start: continue every ingestion a stopped server left unfinished. */
export async function resumeUnfinishedIngestions(paths: Paths, owner: string, deps: IngestDeps = {}): Promise<string[]> {
  const jobs = await listRecords<IngestionJob>(paths, owner, "ingestion").catch(() => [] as IngestionJob[]);
  const open = jobs.filter((j) => j.state !== "finished").map((j) => j.ingestionId);
  for (const id of open) void launchIngestion(paths, owner, id, deps);
  return open;
}

export async function runIngestion(paths: Paths, owner: string, ingestionId: string, deps: IngestDeps = {}): Promise<void> {
  const lock = await acquireProcessLock(join(ownerDir(paths, owner), "ingestions", ingestionId, ".run.lock"), "ingestion");
  if (!lock) return; // another process is running it
  try {
    const now = deps.now ?? (() => new Date());
    let job = await readRecord<IngestionJob>(paths, owner, "ingestion", ingestionId);
    if (!job || job.state === "finished") return;
    const save = async () => {
      job!.updatedAt = now().toISOString();
      await writeRecord(paths, owner, "ingestion", ingestionId, job!);
    };
    const event = (type: string, detail: string, key?: string) => job!.events.push({ at: now().toISOString(), type, detail, ...(key ? { key } : {}) });
    job.state = "running";
    job.starts++;
    if (job.starts > 1) event("resumed", `continued after an interruption (start ${job.starts}); finished items are kept`);
    await save();
    await ensureLegacyItems(paths, owner, now()).catch((e: unknown) => event("note", `earlier furniture could not all be registered: ${e instanceof Error ? e.message : "unknown"}`));
    const upgraded = await upgradeSignals(paths, owner).catch(() => 0);
    if (upgraded) event("note", `identity signals of ${upgraded} earlier picture(s) recomputed for the current version`);

    // 1. Documents → pictures of furniture, each with where it came from.
    for (const documentId of job.documentIds) {
      if (job.expanded.includes(documentId)) continue;
      const doc = await readRecord<SourceDocument>(paths, owner, "document", documentId);
      if (doc && !doc.rejected) {
        const items = await expandDocument(paths, owner, doc, INGEST_LIMITS.maxItemsPerUpload - job.items.length);
        job.items.push(...items.items);
        doc.pages = items.pages;
        doc.extraction = items.extraction;
        doc.rejected = items.rejected;
        await writeRecord(paths, owner, "document", documentId, doc);
        event("expanded", items.rejected ? `${doc.name}: ${items.rejected}` : `${doc.name}: ${items.items.length} furniture picture(s)${items.extraction?.skipped.length ? `, ${items.extraction.skipped.length} other picture(s) skipped` : ""}`);
      }
      job.expanded.push(documentId);
      await save();
    }

    // 2. Each picture: identity, then the existing pipeline for its furniture, then offers.
    const runner = deps.identityRunner === undefined ? defaultRunner(paths) : deps.identityRunner;
    for (const item of job.items) {
      if (item.state === "done" || item.state === "failed" || item.state === "skipped") continue;
      try {
        await processItem(paths, owner, job, item, { ...deps, identityRunner: runner, now }, event, save);
      } catch (error) {
        item.state = "failed";
        item.detail = (error instanceof Error ? error.message : "failed").slice(0, 300);
        event("item_failed", item.detail, item.key);
      }
      await save();
    }

    job.state = "finished";
    const s = summarize(job);
    event("finished", s.text);
    await save();
    const conversation = await readRecord<Conversation>(paths, owner, "conversation", job.conversationId);
    if (conversation) {
      appendMessages(conversation, [{ messageId: newId("msg", now()), at: now().toISOString(), role: "assistant", kind: "status", text: s.text, ingestionId }]);
      await writeRecord(paths, owner, "conversation", conversation.conversationId, conversation);
    }
    job = null;
  } finally {
    await lock.release().catch(() => {});
  }
}

async function expandDocument(
  paths: Paths,
  owner: string,
  doc: SourceDocument,
  room: number,
): Promise<{ items: ItemJob[]; pages: number | null; extraction: SourceDocument["extraction"]; rejected: string | null }> {
  const base = ownerDir(paths, owner);
  const item = (key: string, imagePath: string, page: number | null, region: ItemJob["region"]): ItemJob => ({
    key,
    documentId: doc.documentId,
    page,
    region,
    imagePath,
    state: "pending",
    occurrenceId: null,
    itemId: null,
    decision: null,
    operations: { identitySiglip: null, analysis: null, analysisVersion: null, comparison: null, solSent: 0, solReused: 0, offers: { recorded: 0, unchanged: 0, staleFieldsDeferred: 0 } },
    runId: null,
    resultRunId: null,
    detail: null,
  });
  if (doc.kind === "photo") return { items: room > 0 ? [item(`${doc.documentId}#1`, doc.storedAs, null, null)] : [], pages: null, extraction: null, rejected: null };
  const bytes = new Uint8Array(await readFile(join(base, doc.storedAs)));
  let pdf;
  try {
    pdf = await extractPdfImages(bytes);
  } catch (error) {
    return { items: [], pages: null, extraction: null, rejected: error instanceof PdfRejected ? error.message : "the PDF could not be read" };
  }
  const skipped: { page: number | null; reason: string }[] = [];
  // Pictures repeated on most pages at a small size are page furniture (logos, headers), not products.
  const pagesBySha = new Map<string, Set<number>>();
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
  for (const im of pdf.images) {
    const s = sha(im.bytes);
    pagesBySha.set(s, (pagesBySha.get(s) ?? new Set()).add(im.page));
  }
  const items: ItemJob[] = [];
  const perPage = new Map<number, number>();
  for (const im of pdf.images) {
    const share = im.region.width * im.region.height;
    const repeated = pagesBySha.get(sha(im.bytes))!.size;
    if (Math.min(im.width, im.height) < 96) skipped.push({ page: im.page, reason: `picture ${im.width}×${im.height} too small to be a product photo` });
    else if (share < INGEST_LIMITS.minPageShare) skipped.push({ page: im.page, reason: "picture too small on the page (decoration)" });
    else if (pdf.pages >= 3 && repeated >= 3 && repeated > pdf.pages / 2 && share < 0.1) skipped.push({ page: im.page, reason: `the same small picture is on ${repeated} pages (logo or decoration)` });
    else if (items.length >= room) skipped.push({ page: im.page, reason: `more than ${INGEST_LIMITS.maxItemsPerUpload} furniture pictures in one upload` });
    else {
      const n = (perPage.get(im.page) ?? 0) + 1;
      perPage.set(im.page, n);
      const rel = `documents/${doc.documentId}/extracted/p${im.page}-${n}.${im.encoding === "jpeg" ? "jpg" : "png"}`;
      await writeBytes(join(base, rel), im.bytes);
      items.push(item(`${doc.documentId}#p${im.page}-${n}`, rel, im.page, im.region));
    }
  }
  const notes: string[] = [...pdf.problems];
  for (const r of pdf.pageReports)
    for (const p of r.problems) {
      // A whole-page picture is used (as one picture); everything else reported for a page is something not read.
      if (/covers the whole page/.test(p)) notes.push(`page ${r.page}: ${p}`);
      else skipped.push({ page: r.page, reason: p });
    }
  return { items, pages: pdf.pages, extraction: { candidates: items.length, skipped, problems: notes }, rejected: null };
}

/** Which model and instructions produced a case's saved analysis, and whether they are the current ones. */
async function analysisVersion(paths: Paths, caseId: string): Promise<{ model: string | null; instructionsVersion: string | null; current: boolean }> {
  const rec = await readFile(join(paths.predictions, `${caseId}.json`), "utf8").then((t) => JSON.parse(t) as { request?: { model?: string; instructionsVersion?: string } }).catch(() => null);
  const model = rec?.request?.model ?? null;
  const instructionsVersion = rec?.request?.instructionsVersion ?? null;
  return { model, instructionsVersion, current: model === webAnalysisSettings().model && instructionsVersion === FURNITURE_UNDERSTANDING_INSTRUCTIONS_VERSION };
}

async function loadFp(paths: Paths, caseId: string | null): Promise<FurnitureFingerprint | null> {
  if (!caseId) return null;
  try {
    return (await loadSavedFingerprint(join(paths.predictions, `${caseId}.json`), caseId)).fingerprint;
  } catch {
    return null;
  }
}

async function processItem(
  paths: Paths,
  owner: string,
  job: IngestionJob,
  item: ItemJob,
  deps: IngestDeps & { identityRunner: ImageSimilarityRunner | null; now: () => Date },
  event: (type: string, detail: string, key?: string) => void,
  save: () => Promise<void>,
): Promise<void> {
  const base = ownerDir(paths, owner);
  const now = deps.now;

  // a. Identity (cheap signals first; the decision and the records are committed under the owner's lock).
  if (!item.occurrenceId) {
    item.state = "identity";
    await save();
    const abs = join(base, item.imagePath);
    const bytes = new Uint8Array(await readFile(abs));
    let signals;
    try {
      signals = await imageSignals(bytes);
    } catch (error) {
      item.state = error instanceof ImageRejected && error.code === "too_small" ? "skipped" : "failed";
      item.detail = error instanceof Error ? error.message : "unreadable picture";
      event(item.state === "skipped" ? "item_skipped" : "item_failed", item.detail, item.key);
      return;
    }
    const before = await listRecords<Occurrence>(paths, owner, "occurrence");
    let res: IdentityResult = await resolveIdentity(paths, owner, { signals, imagePath: abs }, before, deps.identityRunner);
    item.operations.identitySiglip = res.siglip;
    const doc = (await readRecord<SourceDocument>(paths, owner, "document", item.documentId))!;
    await withOwnerLock(paths, owner, async () => {
      // Pictures registered meanwhile (another upload running at the same time) are checked too.
      const known = new Set(before.map((o) => o.occurrenceId));
      const added = (await listRecords<Occurrence>(paths, owner, "occurrence")).filter((o) => !known.has(o.occurrenceId));
      const late = matchBySignals(signals, added)[0];
      if (late && (late.relation === "identical" || late.relation === "same_picture") && res.decision !== "identical" && res.decision !== "same_picture") {
        res = { decision: late.relation, matched: late.occurrence, comparison: late.comparison, lookalikes: [], siglip: res.siglip, note: "the same picture, registered by another upload a moment earlier" };
      }
      const at = now().toISOString();
      const merge = res.decision === "identical" || res.decision === "same_picture";
      let fur: FurnitureItem;
      if (merge) {
        fur = (await readRecord<FurnitureItem>(paths, owner, "item", res.matched!.itemId))!;
      } else {
        // New furniture: its picture becomes the input of the existing pipeline (an upload record and its case).
        const staged = await stageUpload(paths, bytes, `${doc.name}${item.page ? ` p${item.page}` : ""}`, now());
        fur = {
          recordType: "furniture_item",
          schemaVersion: 1,
          itemId: newId("fur", now()),
          ownerId: owner,
          createdAt: at,
          updatedAt: at,
          origin: "ingested",
          caseId: caseIdForUpload(staged.id),
          representativeOccurrenceId: "",
          occurrenceIds: [],
          possibleDuplicates: [],
          differentDespiteLook: [],
          history: [{ at, event: "created", detail: `from ${doc.name}${item.page ? `, page ${item.page}` : ""}` }],
        };
      }
      const occ: Occurrence = {
        recordType: "furniture_occurrence",
        schemaVersion: 1,
        occurrenceId: newId("occ", now()),
        ownerId: owner,
        itemId: fur.itemId,
        documentId: doc.documentId,
        conversationId: job.conversationId,
        ingestionId: job.ingestionId,
        source: { kind: doc.kind, documentName: doc.name, documentSha256: doc.sha256, page: item.page, region: item.region, pdfObject: null },
        image: { path: item.imagePath, sha256: signals.sha256, width: signals.width, height: signals.height, format: signals.format },
        signals,
        identity: {
          decision: res.decision,
          matchedOccurrenceId: res.matched?.occurrenceId ?? null,
          evidence: {
            level: res.decision === "identical" || res.decision === "same_picture" ? "same_image" : res.decision === "possible_duplicate" ? "possible_same_product" : "none",
            ...(res.transform ? { transform: res.transform } : {}),
            dhashDistance: res.comparison?.dhashDistance,
            correlation: res.comparison?.correlation,
            fineCorrelation: res.comparison?.fineCorrelation,
            localDifference: res.comparison?.maxCellDifference,
            colourDifference: res.comparison?.colourDistance,
            rotation: res.comparison?.rotation,
            siglipCosine: res.lookalikes[0]?.siglip ?? null,
            note: res.note,
          },
          at,
        },
        createdAt: at,
      };
      fur.occurrenceIds.push(occ.occurrenceId);
      if (!fur.representativeOccurrenceId) fur.representativeOccurrenceId = occ.occurrenceId;
      fur.updatedAt = at;
      fur.history.push({ at, event: merge ? "seen_again" : "occurrence", detail: `${doc.name}${item.page ? ` p${item.page}` : ""}: ${res.note}` });
      if (res.decision === "possible_duplicate") {
        const other = (await readRecord<FurnitureItem>(paths, owner, "item", res.matched!.itemId))!;
        const evidence = res.note;
        fur.possibleDuplicates.push({ itemId: other.itemId, evidence, at });
        other.possibleDuplicates.push({ itemId: fur.itemId, evidence, at });
        await writeRecord(paths, owner, "item", other.itemId, other);
      }
      await writeRecord(paths, owner, "occurrence", occ.occurrenceId, occ);
      await writeRecord(paths, owner, "item", fur.itemId, fur);
      item.occurrenceId = occ.occurrenceId;
      item.itemId = fur.itemId;
      item.decision = res.decision;
    });
    event("identity", `${res.decision}: ${res.note}`, item.key);
    item.state = "processing";
    await save();
  }

  // b. The existing autonomous pipeline for this furniture's case. Furniture seen before reuses its work.
  const fur = (await readRecord<FurnitureItem>(paths, owner, "item", item.itemId!))!;
  const caseId = fur.caseId!;
  const hadAnalysis = !!(await loadFp(paths, caseId));
  const retry = deps.busyRetry ?? { attempts: 150, ms: 2000 };
  let out: AutonomousOutcome | null = null;
  for (let i = 0; i < retry.attempts; i++) {
    out = await startAutonomousRun(paths, caseId, { ...deps, trigger: "upload", scope: job.ingestionId, now: deps.now });
    if (out.ok || out.code !== "already_running") break;
    await new Promise((r) => setTimeout(r, retry.ms));
  }
  if (!out || !out.ok) {
    item.operations.analysis ??= hadAnalysis ? "reused" : "failed";
    item.operations.comparison = "failed";
    item.detail = out && !out.ok ? out.message : "sourcing did not start";
    item.state = "failed";
    event("item_failed", item.detail, item.key);
    return;
  }
  const run = out.runId ? (await listAutonomousRuns(paths, caseId)).find((r) => r.runId === out!.runId) ?? null : null;
  const hasAnalysis = !!(await loadFp(paths, caseId));
  item.operations.analysis = hadAnalysis ? "reused" : hasAnalysis ? "computed" : run?.status === "waiting" ? "deferred" : "failed";
  item.runId = out.runId;
  item.resultRunId = out.resultRunId;
  if (out.reused) item.operations.comparison = hasAnalysis ? "reused" : "deferred";
  else if (!run || run.status === "waiting") item.operations.comparison = "deferred";
  else if (run.status === "failed") item.operations.comparison = "failed";
  else if ((run.extraction?.products ?? 0) === 0 || !run.comparison?.runId) item.operations.comparison = "not_needed";
  else item.operations.comparison = run.comparison.reused ? "reused" : "computed";
  const sent = out.reused ? 0 : (run?.verification?.attempts ?? []).filter((a) => a.outcome !== "not_sent").length;
  const succeeded = out.reused ? 0 : (run?.verification?.attempts ?? []).filter((a) => a.outcome === "succeeded").length;
  item.operations.solSent = sent;
  const result = out.resultRunId ? (await getRun(paths, caseId, out.resultRunId))?.result ?? null : null;
  item.operations.solReused = Math.max(0, (result ? result.counts.verified + result.counts.abstained : 0) - succeeded);
  if (item.operations.analysis === "deferred" && run?.waiting) item.detail = run.waiting.message;
  item.operations.analysisVersion = hasAnalysis ? await analysisVersion(paths, caseId) : null;
  if (item.operations.analysis === "reused" && item.operations.analysisVersion && !item.operations.analysisVersion.current) {
    event("note", `the earlier analysis was made with ${item.operations.analysisVersion.model} instructions ${item.operations.analysisVersion.instructionsVersion}; reused (a new paid analysis is never started automatically)`, item.key);
  }

  // c. Supplier offers seen in the result: one snapshot per observation; stale fields are deferred (no authorized source).
  if (result) {
    const policy = freshnessPolicy(deps.env ?? process.env);
    for (const e of [...result.verified, ...result.abstained, ...result.unverified]) {
      const snap = snapshotFromEntry(e, `${caseId}/${result.runId}`);
      if (!snap || !e.marketplaceProductId) continue;
      const r = await recordOffer(paths, owner, { productId: e.marketplaceProductId, listingUrl: e.listingUrl, title: e.title }, snap, now());
      item.operations.offers[r]++;
      const cur = currentOffer(await readOffers(paths, owner, e.marketplaceProductId), now(), policy);
      if (cur.stale.length && !refreshAvailable().available) item.operations.offers.staleFieldsDeferred += cur.stale.length;
    }
  }

  // d. Look-alikes whose analyses now both exist: different structure means different furniture.
  if (fur.possibleDuplicates.length) {
    const mine = await loadFp(paths, caseId);
    let changed = false;
    for (const pd of [...fur.possibleDuplicates]) {
      const other = await readRecord<FurnitureItem>(paths, owner, "item", pd.itemId);
      const theirs = other ? await loadFp(paths, other.caseId) : null;
      if (!mine || !other || !theirs) continue;
      const diff = structuralDifferences(mine, theirs);
      if (!diff.length) continue;
      await withOwnerLock(paths, owner, async () => {
        const at = now().toISOString();
        const evidence = `looked alike, but the analyses differ: ${diff.slice(0, 3).join("; ")}`;
        const a = (await readRecord<FurnitureItem>(paths, owner, "item", fur.itemId))!;
        const b = (await readRecord<FurnitureItem>(paths, owner, "item", other.itemId))!;
        a.possibleDuplicates = a.possibleDuplicates.filter((x) => x.itemId !== b.itemId);
        b.possibleDuplicates = b.possibleDuplicates.filter((x) => x.itemId !== a.itemId);
        a.differentDespiteLook.push({ itemId: b.itemId, evidence, at });
        b.differentDespiteLook.push({ itemId: a.itemId, evidence, at });
        await writeRecord(paths, owner, "item", a.itemId, a);
        await writeRecord(paths, owner, "item", b.itemId, b);
      });
      changed = true;
      event("identity", `different furniture: ${diff.slice(0, 3).join("; ")}`, item.key);
    }
    if (changed) item.decision = "new";
  }
  item.state = "done";
  event("item_done", `analysis ${item.operations.analysis}, comparison ${item.operations.comparison}, ${item.operations.solSent} new Sol request(s)`, item.key);
}

export function summarize(job: IngestionJob) {
  const done = job.items.filter((i) => i.state === "done");
  const count = (f: (i: ItemJob) => boolean) => job.items.filter(f).length;
  const items = new Set(done.map((i) => i.itemId));
  const seenBefore = count((i) => i.decision === "identical" || i.decision === "same_picture");
  const ops = {
    pictures: job.items.length,
    furniture: items.size,
    seenBefore,
    newFurniture: count((i) => i.state === "done" && (i.decision === "new" || i.decision === "possible_duplicate")),
    possibleDuplicates: count((i) => i.decision === "possible_duplicate"),
    analysis: { reused: count((i) => i.operations.analysis === "reused"), computed: count((i) => i.operations.analysis === "computed"), deferred: count((i) => i.operations.analysis === "deferred") },
    comparison: { reused: count((i) => i.operations.comparison === "reused"), computed: count((i) => i.operations.comparison === "computed"), deferred: count((i) => i.operations.comparison === "deferred") },
    sol: { sent: job.items.reduce((n, i) => n + i.operations.solSent, 0), reused: job.items.reduce((n, i) => n + i.operations.solReused, 0) },
    offers: { recorded: job.items.reduce((n, i) => n + i.operations.offers.recorded, 0), unchanged: job.items.reduce((n, i) => n + i.operations.offers.unchanged, 0), staleFieldsDeferred: job.items.reduce((n, i) => n + i.operations.offers.staleFieldsDeferred, 0) },
    failed: count((i) => i.state === "failed"),
    skipped: count((i) => i.state === "skipped"),
  };
  const parts = [`${ops.furniture} piece${ops.furniture === 1 ? "" : "s"} of furniture from ${ops.pictures} picture${ops.pictures === 1 ? "" : "s"}`];
  if (ops.seenBefore) parts.push(`${ops.seenBefore} seen before (earlier results reused)`);
  if (ops.analysis.deferred) parts.push(`${ops.analysis.deferred} waiting for analysis`);
  if (ops.failed) parts.push(`${ops.failed} could not be processed`);
  return { text: `Done: ${parts.join(", ")}.`, ops };
}

export { imageFile };
