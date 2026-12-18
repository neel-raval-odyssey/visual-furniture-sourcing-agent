import { readFile, rm } from "node:fs/promises";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLedger } from "../autonomous/paid-ledger";
import type { AutoVerifier } from "../autonomous/run";
import { fakeSiglip } from "../ui/intake/test-fixtures";
import { makeUiRepo } from "../ui/test-fixtures";
import { compareSignals, imageSignals } from "./image-signals";
import { imageFile, resolveIdentity } from "./identity";
import { runIngestion, submit, summarize } from "./ingest";
import { currentOffer, freshnessPolicy, readOffers } from "./offers";
import { listRecords, readRecord, type FurnitureItem, type IngestionJob, type Occurrence, type SourceDocument } from "./store";
import { buildPdf, CHAIR_A, CHAIR_B, CHAIR_C, drawChair, drawTable, encode, fakeIdentitySiglip, fakeLunaQueue, jpegImage, RAW, recropped, writeSavedFurniture } from "./test-fixtures";
import { conversationView } from "./view";

/**
 * The cross-catalogue regression scenario, with synthetic pictures and controlled models only: a fake GPT-6 Luna
 * (the real client class over a fake response), a fake SigLIP 2 and a fake Sol verifier. Nothing leaves the computer.
 */

const OWNER = "local";
const DAY1 = new Date("2026-10-01T10:00:00.000Z");
const DAY30 = new Date("2026-10-30T10:00:00.000Z");
const fetchSpy = vi.fn();
let ctx: Awaited<ReturnType<typeof makeUiRepo>>;
beforeEach(async () => {
  ctx = await makeUiRepo({ run: false });
  await writeSavedFurniture(ctx.local, "2026-10-01T00:00:00.000Z");
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(async () => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(ctx.root, { recursive: true, force: true });
});

const ENV = { OPENAI_API_KEY: "sk-test-never-sent", VFSA_AUTONOMOUS_ANALYSIS: "1", VFSA_AUTONOMOUS_SOL_PER_RUN: "2", VFSA_AUTONOMOUS_SOL_PER_DAY: "50" };

/** Sol stand-in: each call is a sent, charged request (it fails, so nothing is refreshed). */
function solCounter(): AutoVerifier & { calls: string[] } {
  const calls: string[] = [];
  return { calls, verify: async ({ caseId, listingId }) => (calls.push(`${caseId}:${listingId}`), { outcome: "not_succeeded", detail: "[TEST] sent" }) };
}

/** Look-alike scores for the fake SigLIP 2: how alike the two pictures look, a little generously. */
const lookalike = fakeIdentitySiglip(async (a, b) => {
  const c = compareSignals(await imageSignals(await readFile(a.path)), await imageSignals(await readFile(b.path)));
  return Math.min(0.999, c.fineCorrelation + 0.03);
});

async function catalogues() {
  const chairA = drawChair(CHAIR_A);
  const logo = { width: 120, height: 40, rgb: new Uint8Array(120 * 40 * 3).fill(30) };
  const A = buildPdf(
    [{ kind: "rgb", picture: chairA, predictor: true }, await jpegImage(drawChair(CHAIR_B)), { kind: "rgb", picture: drawTable([170, 130, 90], [80, 60, 40]) }, { kind: "rgb", picture: logo }],
    [
      { draw: [{ image: 0, x: 40, y: 420, w: 250, h: 250 }, { image: 1, x: 305, y: 420, w: 250, h: 250 }, { image: 3, x: 40, y: 780, w: 60, h: 20 }] },
      { draw: [{ image: 2, x: 120, y: 300, w: 350, h: 350 }, { image: 3, x: 40, y: 780, w: 60, h: 20 }] },
      // The same Chair A again (a repeated catalogue entry), smaller.
      { draw: [{ image: 0, x: 200, y: 400, w: 180, h: 180 }, { image: 3, x: 40, y: 780, w: 60, h: 20 }] },
    ],
  );
  // Catalogue D, a month later: Chair A cropped and saved as JPEG by someone else, and Chair C.
  const aCropped = await recropped(await encode(chairA), { left: 0.07, top: 0.05, right: 0.04, bottom: 0.06 }, 70);
  const meta = await sharp(aCropped).metadata();
  const D = buildPdf(
    [{ kind: "jpeg", bytes: aCropped, width: meta.width!, height: meta.height! }, await jpegImage(drawChair(CHAIR_C))],
    [{ draw: [{ image: 0, x: 60, y: 380, w: 300, h: 300 }] }, { draw: [{ image: 1, x: 60, y: 380, w: 300, h: 300 }] }],
    { objectStreams: true },
  );
  return { A, D };
}

async function ingest(name: string, bytes: Buffer, now: Date, conversationId: string | null, deps: Parameters<typeof runIngestion>[3]) {
  const sub = await submit(ctx.paths, OWNER, { conversationId, requestId: `req-${name.replace(/[^A-Za-z0-9]/g, "")}-${now.getTime()}`, files: [{ name, bytes: new Uint8Array(bytes) }], text: null }, now);
  if (!sub.ok || !sub.ingestionId) throw new Error(`submit failed: ${JSON.stringify(sub)}`);
  await runIngestion(ctx.paths, OWNER, sub.ingestionId, { ...deps, now: () => now });
  const job = (await readRecord<IngestionJob>(ctx.paths, OWNER, "ingestion", sub.ingestionId))!;
  return { conversationId: sub.conversationId, job, summary: summarize(job) };
}

describe("Catalogue A (day 1) then Catalogue D (day 30)", () => {
  it("reuses Chair A's identity, analysis and comparisons, processes Chair C anew, and keeps both occurrences traceable", async () => {
    const { A, D } = await catalogues();
    const luna = fakeLunaQueue([RAW.chairA, RAW.chairB, RAW.tableA, RAW.chairC]);
    const sol = solCounter();
    const deps = { env: ENV, runner: fakeSiglip(), identityRunner: lookalike, verifier: sol };

    // ---- Day 1
    const day1 = await ingest("catalogue-a.pdf", A, DAY1, null, deps);
    expect(day1.job.state).toBe("finished");
    const docA = (await listRecords<SourceDocument>(ctx.paths, OWNER, "document")).find((d) => d.name === "catalogue-a.pdf")!;
    expect(docA).toMatchObject({ kind: "pdf", pages: 3, extraction: { candidates: 4 } });
    expect(docA.extraction!.skipped.filter((s) => /too small/.test(s.reason))).toHaveLength(3); // the logo on each page
    expect(day1.summary.ops).toMatchObject({
      pictures: 4,
      furniture: 3,
      seenBefore: 1, // the repeated Chair A entry on page 3
      analysis: { computed: 3, reused: 1, deferred: 0 },
      comparison: { computed: 3, reused: 1 },
    });
    expect(luna).toHaveBeenCalledTimes(3);
    const solDay1 = sol.calls.length;
    expect(solDay1).toBeGreaterThan(0);
    const itemsAfterDay1 = await listRecords<FurnitureItem>(ctx.paths, OWNER, "item");
    expect(itemsAfterDay1.filter((i) => i.origin === "ingested")).toHaveLength(3);

    // ---- Day 30
    const day30 = await ingest("catalogue-d.pdf", D, DAY30, day1.conversationId, deps);
    expect(day30.job.items.map((i) => i.decision)).toEqual(["same_picture", "new"]);
    const [aAgain, chairC] = day30.job.items;
    // Chair A: the same furniture, nothing analysed, compared or sent again.
    expect(aAgain.itemId).toBe(day1.job.items[0].itemId);
    expect(aAgain.operations).toMatchObject({ analysis: "reused", analysisVersion: { model: "gpt-6-luna", current: true }, comparison: "reused", solSent: 0 });
    expect(aAgain.operations.solReused + aAgain.operations.offers.unchanged).toBeGreaterThan(0);
    expect(aAgain.operations.offers.recorded).toBe(0); // no duplicate supplier offer
    // Chair C: new furniture, analysed and compared.
    expect(chairC.operations).toMatchObject({ analysis: "computed", comparison: "computed" });
    expect(luna).toHaveBeenCalledTimes(4);
    expect(day30.summary.ops).toMatchObject({ pictures: 2, furniture: 2, seenBefore: 1, analysis: { reused: 1, computed: 1 }, comparison: { reused: 1, computed: 1 } });

    // Chair C looked like Chair A, but its analysis differs in structure: never merged, recorded as different.
    const items = await listRecords<FurnitureItem>(ctx.paths, OWNER, "item");
    const itemA = items.find((i) => i.itemId === aAgain.itemId)!;
    const itemC = items.find((i) => i.itemId === chairC.itemId)!;
    expect(itemC.itemId).not.toBe(itemA.itemId);
    expect(itemC.differentDespiteLook.map((d) => d.itemId)).toEqual([itemA.itemId]);
    expect(itemC.possibleDuplicates).toEqual([]);
    expect(itemC.differentDespiteLook[0].evidence).toMatch(/leg count: 3 vs 4|leg count: 4 vs 3/);

    // No duplicate canonical record: one per piece of furniture (plus the earlier analysed reference, migrated).
    expect(items.filter((i) => i.origin === "ingested")).toHaveLength(4); // Chair A, Chair B, Table A, Chair C
    // Both catalogue occurrences of Chair A stay traceable to their own document and page.
    const occs = await listRecords<Occurrence>(ctx.paths, OWNER, "occurrence");
    const ofA = occs.filter((o) => o.itemId === itemA.itemId).map((o) => `${o.source.documentName} p${o.source.page} ${o.identity.decision}`);
    expect(ofA.sort()).toEqual(["catalogue-a.pdf p1 new", "catalogue-a.pdf p3 identical", "catalogue-d.pdf p1 same_picture"]);
    for (const o of occs.filter((x) => x.itemId === itemA.itemId)) expect(o.source.region).toMatchObject({ x: expect.any(Number), y: expect.any(Number) });
    // The evidence says what was established: the same photograph for Chair A, only a look-alike for Chair C.
    expect(occs.find((o) => o.occurrenceId === aAgain.occurrenceId)!.identity.evidence).toMatchObject({ level: "same_image", transform: "cropped" });
    expect(occs.find((o) => o.occurrenceId === chairC.occurrenceId)!.identity.evidence).toMatchObject({ level: "possible_same_product", siglipCosine: expect.any(Number) });

    // Offers: the listed price is older than 14 days (stale), the minimum order is within 30 days, the supplier within 90.
    const offers = await readOffers(ctx.paths, OWNER, "1000000000001");
    expect(offers!.snapshots).toHaveLength(1);
    const cur = currentOffer(offers, DAY30, freshnessPolicy({}));
    expect(cur.price).toMatchObject({ fresh: false, ageDays: 29, policyDays: 14 });
    expect(cur.minimumOrder).toMatchObject({ fresh: true, policyDays: 30 });
    expect(cur.supplier).toMatchObject({ fresh: true, policyDays: 90 });
    expect(aAgain.operations.offers.staleFieldsDeferred).toBeGreaterThan(0); // refresh deferred: no authorized source

    // The model-request ledger agrees: 4 analyses in total, none for the repeated or re-encoded Chair A.
    const ledger = (await readLedger(ctx.paths.autonomousRuns)).requests;
    expect(ledger.filter((r) => r.kind === "luna" && r.outcome === "succeeded")).toHaveLength(4);
    expect(new Set(ledger.filter((r) => r.kind === "luna").map((r) => r.scope))).toEqual(new Set([day1.job.ingestionId, day30.job.ingestionId]));

    // The conversation shows both catalogues and the furniture, with Chair A marked as seen before.
    const view = (await conversationView(ctx.paths, OWNER, day1.conversationId, DAY30, {}))!;
    expect(view.messages.filter((m) => m.kind === "upload").map((m) => m.documents?.[0].name)).toEqual(["catalogue-a.pdf", "catalogue-d.pdf"]);
    expect(view.items).toHaveLength(4);
    const cardA = view.items.find((c) => c.itemId === itemA.itemId)!;
    expect(cardA.state).toBe("ready");
    expect(cardA.seenIn.map((s) => `${s.documentName} p${s.page}`)).toEqual(["catalogue-a.pdf p1", "catalogue-a.pdf p3", "catalogue-d.pdf p1"]);
    expect(cardA.products[0].price).toMatchObject({ fresh: false });
    expect(cardA.products[0].moq).toMatchObject({ fresh: true });
    expect(view.working).toBe(false);
  });

  it("never merges a look-alike on similarity alone: without analyses Chair C stays separate, linked as a possible duplicate", async () => {
    const { A } = await catalogues();
    fakeLunaQueue([]); // analysis off: nothing may be analysed
    const deps = { env: { OPENAI_API_KEY: "sk-test-never-sent" }, runner: fakeSiglip(), identityRunner: lookalike, verifier: solCounter() };
    const day1 = await ingest("catalogue-a.pdf", A, DAY1, null, deps);
    expect(day1.summary.ops.analysis).toMatchObject({ deferred: 4, computed: 0 });
    const c = await ingest("chair-c.jpg", await encode(drawChair(CHAIR_C), "jpeg"), DAY30, day1.conversationId, deps);
    const [it] = c.job.items;
    expect(it.decision).toBe("possible_duplicate");
    expect(it.operations.identitySiglip).toBe("computed");
    const items = await listRecords<FurnitureItem>(ctx.paths, OWNER, "item");
    const itemC = items.find((i) => i.itemId === it.itemId)!;
    const chairA = day1.job.items[0].itemId!;
    expect(itemC.itemId).not.toBe(chairA);
    expect(itemC.possibleDuplicates.map((p) => p.itemId)).toEqual([chairA]);
    expect(items.find((i) => i.itemId === chairA)!.possibleDuplicates.map((p) => p.itemId)).toEqual([itemC.itemId]);

    // The same look-alike check again reuses the cached SigLIP 2 score (same pictures, same model revision)…
    const occs = await listRecords<Occurrence>(ctx.paths, OWNER, "occurrence");
    const cOcc = occs.find((o) => o.itemId === itemC.itemId)!;
    const others = occs.filter((o) => o.itemId !== itemC.itemId);
    const before = lookalike.embeds.length;
    const cached = await resolveIdentity(ctx.paths, OWNER, { signals: cOcc.signals, imagePath: imageFile(ctx.paths, OWNER, cOcc) }, others, lookalike);
    expect(cached).toMatchObject({ decision: "possible_duplicate", siglip: "cached" });
    expect(lookalike.embeds.length).toBe(before);
    // …but not under another model revision.
    const upgraded = fakeIdentitySiglip(async () => 0.95, "fedcba9876543210fedcba9876543210fedcba98");
    expect(await resolveIdentity(ctx.paths, OWNER, { signals: cOcc.signals, imagePath: imageFile(ctx.paths, OWNER, cOcc) }, others, upgraded)).toMatchObject({ siglip: "computed" });
    expect(upgraded.embeds).toHaveLength(1);
  });
});
