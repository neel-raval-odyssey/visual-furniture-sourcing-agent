import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLedger } from "../autonomous/paid-ledger";
import { fakeSiglip } from "../ui/intake/test-fixtures";
import { makeUiRepo } from "../ui/test-fixtures";
import { analyzeUpload, getAnalysisStatus } from "../ui/analysis/analyze-upload";
import { caseIdForUpload } from "../ui/analysis/attempts";
import { stageUpload } from "../ui/uploads";
import { parseRefinement, refinementReply } from "./conversation";
import { compareSignals, ImageRejected, imageSignals, relation, SAME_PICTURE } from "./image-signals";
import { describeTransform } from "./identity";
import { INGEST_LIMITS, launchIngestion, resumeUnfinishedIngestions, runIngestion, submit, summarize, whenIngestionsIdle } from "./ingest";
import { ensureLegacyItems } from "./migrate";
import { currentOffer, freshnessPolicy, recordOffer, readOffers, type OfferSnapshot } from "./offers";
import { extractPdfImages, PdfRejected } from "./pdf";
import { listRecords, OwnershipError, readRecord, writeRecord, type Conversation, type FurnitureItem, type IngestionJob, type Occurrence, type SourceDocument } from "./store";
import { buildPdf, CHAIR_A, CHAIR_B, CHAIR_C, drawChair, drawTable, encode, fakeIdentitySiglip, fakeLunaQueue, jpegImage, RAW, recropped, writeSavedFurniture } from "./test-fixtures";
import { conversationView, listConversations } from "./view";

const fetchSpy = vi.fn();
let ctx: Awaited<ReturnType<typeof makeUiRepo>>;
beforeEach(async () => {
  ctx = await makeUiRepo({ run: false });
  await writeSavedFurniture(ctx.local, "2026-10-01T00:00:00.000Z");
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(async () => {
  await whenIngestionsIdle();
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(ctx.root, { recursive: true, force: true });
});

const ENV = { OPENAI_API_KEY: "sk-test-never-sent", VFSA_AUTONOMOUS_ANALYSIS: "1" };
const noSol = { verify: vi.fn(async () => ({ outcome: "not_sent" as const, detail: "[TEST]" })) };
const deps = (extra: Record<string, unknown> = {}) => ({ env: ENV, runner: fakeSiglip(), identityRunner: fakeIdentitySiglip(async () => 0.5), verifier: noSol, ...extra });
let n = 0;
const req = () => `req-test-${Date.now()}-${++n}`;
async function ingestFiles(files: { name: string; bytes: Buffer | Uint8Array }[], opts: { owner?: string; conversationId?: string | null; now?: Date; deps?: ReturnType<typeof deps> } = {}) {
  const owner = opts.owner ?? "local";
  const sub = await submit(ctx.paths, owner, { conversationId: opts.conversationId ?? null, requestId: req(), files: files.map((f) => ({ name: f.name, bytes: new Uint8Array(f.bytes) })), text: null }, opts.now);
  if (!sub.ok) throw new Error(sub.message);
  if (sub.ingestionId) await runIngestion(ctx.paths, owner, sub.ingestionId, opts.deps ?? deps());
  const job = sub.ingestionId ? await readRecord<IngestionJob>(ctx.paths, owner, "ingestion", sub.ingestionId) : null;
  return { sub, job };
}

describe("identity signals", () => {
  it("recognises the same picture re-encoded, resized or cropped, and nothing else", async () => {
    const a = await encode(drawChair(CHAIR_A));
    const sa = await imageSignals(a);
    const same = async (b: Buffer) => relation(compareSignals(sa, await imageSignals(b)));
    expect(await same(Buffer.from(a))).toBe("identical");
    expect(await same(await encode(drawChair(CHAIR_A), "jpeg", 60))).toBe("same_picture");
    expect(await same(await sharp(a).resize(200).png().toBuffer())).toBe("same_picture");
    expect(await same(await recropped(a, { left: 0.1, top: 0.02, right: 0.05, bottom: 0.08 }, 65))).toBe("same_picture");
    expect(await same(await sharp(a).extend({ top: 40, bottom: 40, left: 40, right: 40, background: "#ffffff" }).png().toBuffer())).toBe("same_picture");
    // Built differently but drawn alike: never the same picture.
    for (const other of [{ ...CHAIR_A, arms: true }, { ...CHAIR_A, legs: 3 as const }, CHAIR_C, CHAIR_B]) expect(await same(await encode(drawChair(other)))).not.toMatch(/identical|same_picture/);
    expect(await same(await encode(drawTable([170, 130, 90], [80, 60, 40])))).not.toMatch(/identical|same_picture/);
  });

  it("recognises a slightly turned copy (up to about 3°) of the same picture, and records how it differs", async () => {
    const a = await encode(drawChair(CHAIR_A));
    const sa = await imageSignals(a);
    const turn = async (b: Buffer, deg: number, crop = 0) => {
      const r = await sharp(b).rotate(deg, { background: "#ffffff" }).toBuffer();
      const m = await sharp(r).metadata();
      return sharp(r).extract({ left: crop, top: crop, width: m.width! - crop, height: m.height! - crop }).jpeg({ quality: 82 }).toBuffer();
    };
    for (const [deg, crop] of [[1, 0], [-2, 0], [3, 0], [3, 12], [-3, 8]] as const) {
      const c = compareSignals(sa, await imageSignals(await turn(a, deg, crop)));
      expect(relation(c), `turned ${deg}° crop ${crop}`).toBe("same_picture");
      expect(Math.abs(c.rotation)).toBeGreaterThan(0);
      expect(describeTransform(c)).toMatch(/turned/);
    }
    expect(relation(compareSignals(sa, await imageSignals(await sharp(a).webp({ quality: 55 }).toBuffer())))).toBe("same_picture");
    expect(describeTransform(compareSignals(sa, await imageSignals(await recropped(a, { left: 0.08, top: 0, right: 0, bottom: 0.05 }))))).toBe("cropped");
    // Negative controls: turned structural look-alikes and recolours stay apart.
    for (const other of [{ ...CHAIR_A, arms: true }, { ...CHAIR_A, legs: 3 as const }, CHAIR_C]) {
      const turned = await turn(await encode(drawChair(other)), 3);
      expect(relation(compareSignals(sa, await imageSignals(turned)))).not.toMatch(/identical|same_picture/);
    }
    for (const recolour of [await sharp(a).modulate({ hue: 40 }).png().toBuffer(), await sharp(a).modulate({ saturation: 0.2 }).png().toBuffer(), await sharp(a).modulate({ brightness: 0.8 }).png().toBuffer()]) {
      const c = compareSignals(sa, await imageSignals(recolour));
      expect(c.colourDistance).toBeGreaterThan(SAME_PICTURE.maxColourShift);
      expect(relation(c)).not.toMatch(/identical|same_picture/);
    }
    // A colour variant rendered in the same scene (another seat fabric; a grey instead of a brown table) is not the same picture.
    const seat = compareSignals(sa, await imageSignals(await encode(drawChair({ ...CHAIR_A, seat: [60, 120, 70] }))));
    expect(seat.colourNovelty).toBeGreaterThan(SAME_PICTURE.maxColourNovelty);
    expect(relation(seat)).not.toMatch(/identical|same_picture/);
    const tables = compareSignals(await imageSignals(await encode(drawTable([170, 130, 90], [80, 60, 40]))), await imageSignals(await encode(drawTable([90, 90, 95], [30, 30, 30], 360, 360, 12))));
    expect(relation(tables)).not.toMatch(/identical|same_picture/);
  });

  it("keeps recognising earlier pictures after the signals version changes", async () => {
    fakeLunaQueue([RAW.chairA]);
    const a = await encode(drawChair(CHAIR_A));
    const first = await ingestFiles([{ name: "a.png", bytes: a }]);
    const occ = (await listRecords<Occurrence>(ctx.paths, "local", "occurrence")).find((o) => o.itemId === first.job!.items[0].itemId)!;
    await writeRecord(ctx.paths, "local", "occurrence", occ.occurrenceId, { ...occ, signals: { ...occ.signals, signalsVersion: 1, thumb: "" } });
    const second = await ingestFiles([{ name: "a-again.jpg", bytes: await encode(drawChair(CHAIR_A), "jpeg", 70) }]);
    expect(second.job!.items[0]).toMatchObject({ decision: "same_picture", itemId: first.job!.items[0].itemId });
    expect(second.job!.events.some((e) => /signals of 1 earlier picture/.test(e.detail))).toBe(true);
    const evidence = (await listRecords<Occurrence>(ctx.paths, "local", "occurrence")).find((o) => o.occurrenceId === second.job!.items[0].occurrenceId)!.identity.evidence;
    expect(evidence).toMatchObject({ level: "same_image", transform: "re-encoded or resized" });
  });

  it("rejects corrupt, unsupported and tiny pictures with a reason", async () => {
    await expect(imageSignals(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))).rejects.toBeInstanceOf(ImageRejected);
    await expect(imageSignals(await sharp({ create: { width: 200, height: 200, channels: 3, background: "#888" } }).gif().toBuffer())).rejects.toMatchObject({ code: "unsupported" });
    await expect(imageSignals(await sharp({ create: { width: 40, height: 40, channels: 3, background: "#888" } }).png().toBuffer())).rejects.toMatchObject({ code: "too_small" });
    const good = await encode(drawChair(CHAIR_A), "jpeg");
    await expect(imageSignals(good.subarray(0, Math.floor(good.length / 3)))).rejects.toMatchObject({ code: "corrupt" });
  });
});

describe("PDF catalogues", () => {
  it("extracts each embedded photo with its page and position (JPEG, Flate with and without predictors, object streams)", async () => {
    const pics = [{ kind: "rgb" as const, picture: drawChair(CHAIR_A), predictor: true }, await jpegImage(drawChair(CHAIR_B)), { kind: "rgb" as const, picture: drawTable([170, 130, 90], [80, 60, 40]) }];
    const pages = [{ draw: [{ image: 0, x: 40, y: 420, w: 250, h: 250 }, { image: 1, x: 305, y: 420, w: 250, h: 250 }] }, { draw: [{ image: 2, x: 0, y: 0, w: 595, h: 842 }] }];
    for (const objectStreams of [false, true]) {
      const out = await extractPdfImages(new Uint8Array(buildPdf(pics, pages, { objectStreams })));
      expect(out.pages).toBe(2);
      expect(out.images.map((i) => [i.page, i.encoding, i.width])).toEqual([[1, "png", 360], [1, "jpeg", 360], [2, "png", 360]]);
      expect(out.images[0].region).toEqual({ x: round(40 / 595), y: round((842 - 670) / 842), width: round(250 / 595), height: round(250 / 842) });
      expect(out.images[2].region).toEqual({ x: 0, y: 0, width: 1, height: 1 });
      // The extracted Flate picture decodes to exactly the drawn pixels.
      const decoded = await sharp(Buffer.from(out.images[0].bytes)).raw().toBuffer();
      expect(Buffer.compare(decoded, Buffer.from(drawChair(CHAIR_A).rgb))).toBe(0);
    }
  });

  it("refuses encrypted and non-PDF files, and reports pages without photographs", async () => {
    await expect(extractPdfImages(new Uint8Array(buildPdf([], [{ draw: [] }], { encrypt: true })))).rejects.toMatchObject({ code: "encrypted" });
    await expect(extractPdfImages(new Uint8Array(Buffer.from("hello")))).rejects.toBeInstanceOf(PdfRejected);
    const empty = await extractPdfImages(new Uint8Array(buildPdf([], [{ draw: [] }])));
    expect(empty.pageReports[0].problems).toEqual(["no photographs on this page"]);
  });
});
const round = (v: number) => Math.round(v * 10000) / 10000;

describe("one ingestion path for photos, batches and catalogues", () => {
  it("a single photo becomes one furniture item with its own occurrence", async () => {
    fakeLunaQueue([RAW.chairB]);
    const { job } = await ingestFiles([{ name: "my chair.jpg", bytes: await encode(drawChair(CHAIR_B), "jpeg") }]);
    expect(job!.items).toHaveLength(1);
    expect(job!.items[0]).toMatchObject({ state: "done", decision: "new", operations: { analysis: "computed", comparison: "computed" } });
    const occ = (await listRecords<Occurrence>(ctx.paths, "local", "occurrence")).find((o) => o.itemId === job!.items[0].itemId)!;
    expect(occ.source).toMatchObject({ kind: "photo", documentName: "my chair.jpg", page: null, region: null });
  });

  it("several photos: copies of the same picture are one furniture item, different products are not", async () => {
    const luna = fakeLunaQueue([RAW.chairA, RAW.chairB]);
    const a = await encode(drawChair(CHAIR_A));
    const { job } = await ingestFiles([
      { name: "a.png", bytes: a },
      { name: "a-copy.jpg", bytes: await recropped(a, { left: 0.05, top: 0.05, right: 0.05, bottom: 0.05 }) },
      { name: "b.png", bytes: await encode(drawChair(CHAIR_B)) },
    ]);
    expect(job!.items.map((i) => i.decision)).toEqual(["new", "same_picture", "new"]);
    expect(new Set(job!.items.map((i) => i.itemId)).size).toBe(2);
    expect(luna).toHaveBeenCalledTimes(2);
  });

  it("corrupt, unsupported and oversized files are reported and skipped; the rest still runs", async () => {
    fakeLunaQueue([RAW.chairA]);
    const good = await encode(drawChair(CHAIR_A), "jpeg");
    const big = Buffer.alloc(INGEST_LIMITS.maxImageBytes + 1);
    big.set([0xff, 0xd8, 0xff]);
    const { sub, job } = await ingestFiles([
      { name: "good.jpg", bytes: good },
      { name: "broken.jpg", bytes: good.subarray(0, 400) },
      { name: "notes.txt", bytes: Buffer.from("hello") },
      { name: "huge.jpg", bytes: big },
      { name: "locked.pdf", bytes: buildPdf([], [{ draw: [] }], { encrypt: true }) },
    ]);
    const docs = await listRecords<SourceDocument>(ctx.paths, "local", "document");
    const by = (name: string) => docs.find((d) => d.name === name)!;
    expect(by("notes.txt").rejected).toMatch(/not a photo/);
    expect(by("huge.jpg").rejected).toMatch(/larger than 10 MB/);
    expect(by("locked.pdf").rejected).toMatch(/encrypted/);
    expect(job!.items.map((i) => [i.state, i.state === "failed" ? "x" : i.decision])).toEqual([["done", "new"], ["failed", "x"]]);
    expect(job!.items[1].detail).toMatch(/not a readable image|could not be decoded/);
    const view = (await conversationView(ctx.paths, "local", sub.ok ? sub.conversationId : ""))!;
    expect(view.messages.find((m) => m.role === "assistant" && /Not used/.test(m.text))?.text).toMatch(/notes\.txt.*huge\.jpg/);
    // Too many files or bytes at once are refused before anything is stored.
    expect(await submit(ctx.paths, "local", { conversationId: null, requestId: req(), files: Array.from({ length: 51 }, () => ({ name: "x.jpg", bytes: new Uint8Array(good) })), text: null })).toMatchObject({ ok: false, status: 413 });
  });

  it("limits automatic analyses per upload; the rest are deferred, visibly", async () => {
    const luna = fakeLunaQueue([RAW.chairA, RAW.chairB]);
    const pdf = buildPdf([{ kind: "rgb", picture: drawChair(CHAIR_A) }, { kind: "rgb", picture: drawChair(CHAIR_B) }, { kind: "rgb", picture: drawTable([170, 130, 90], [80, 60, 40]) }], [{ draw: [0, 1, 2].map((i) => ({ image: i, x: 20 + i * 190, y: 300, w: 180, h: 180 })) }]);
    const { job } = await ingestFiles([{ name: "three.pdf", bytes: pdf }], { deps: deps({ env: { ...ENV, VFSA_AUTONOMOUS_LUNA_PER_UPLOAD: "2" } }) });
    expect(job!.items.map((i) => i.operations.analysis)).toEqual(["computed", "computed", "deferred"]);
    expect(job!.items[2].detail).toMatch(/limit per upload or catalogue \(2 analyses\)/);
    expect(luna).toHaveBeenCalledTimes(2);
    expect(summarize(job!).ops.analysis).toMatchObject({ computed: 2, deferred: 1 });
  });
});

describe("durability", () => {
  it("the same request is one job, even when sent twice at once", async () => {
    const bytes = new Uint8Array(await encode(drawChair(CHAIR_A)));
    const input = { conversationId: null, requestId: "req-same-request-1", files: [{ name: "a.png", bytes }], text: null };
    const [x, y] = await Promise.all([submit(ctx.paths, "local", input), submit(ctx.paths, "local", input)]);
    expect(x.ok && y.ok).toBe(true);
    if (!x.ok || !y.ok) return;
    expect(x.ingestionId).toBe(y.ingestionId);
    expect([x.reused, y.reused].sort()).toEqual([false, true]);
    expect(await listRecords<IngestionJob>(ctx.paths, "local", "ingestion")).toHaveLength(1);
  });

  it("two uploads of the same picture at the same time create one furniture item", async () => {
    fakeLunaQueue([RAW.chairA]);
    const bytes = await encode(drawChair(CHAIR_A));
    const subs = await Promise.all([1, 2].map(() => submit(ctx.paths, "local", { conversationId: null, requestId: req(), files: [{ name: "a.png", bytes: new Uint8Array(bytes) }], text: null })));
    await Promise.all(subs.map((s) => (s.ok && s.ingestionId ? launchIngestion(ctx.paths, "local", s.ingestionId, deps({ busyRetry: { attempts: 100, ms: 20 } })) : null)));
    const ingested = (await listRecords<FurnitureItem>(ctx.paths, "local", "item")).filter((i) => i.origin === "ingested");
    expect(ingested).toHaveLength(1);
    expect(ingested[0].occurrenceIds).toHaveLength(2);
  });

  it("resumes after a server stop without redoing finished items", async () => {
    const luna = fakeLunaQueue([RAW.chairA, RAW.chairB]);
    const pdf = buildPdf([{ kind: "rgb", picture: drawChair(CHAIR_A) }, { kind: "rgb", picture: drawChair(CHAIR_B) }], [{ draw: [{ image: 0, x: 20, y: 300, w: 250, h: 250 }] }, { draw: [{ image: 1, x: 20, y: 300, w: 250, h: 250 }] }]);
    const sub = await submit(ctx.paths, "local", { conversationId: null, requestId: req(), files: [{ name: "two.pdf", bytes: new Uint8Array(pdf) }], text: null });
    if (!sub.ok || !sub.ingestionId) throw new Error("submit");
    await runIngestion(ctx.paths, "local", sub.ingestionId, deps());
    // Simulate a stop after the first item: the second is set back to pending and the job to running.
    const job = (await readRecord<IngestionJob>(ctx.paths, "local", "ingestion", sub.ingestionId))!;
    const second = job.items[1];
    await writeRecord(ctx.paths, "local", "ingestion", job.ingestionId, { ...job, state: "running", items: [job.items[0], { ...second, state: "processing" }] });
    expect(await resumeUnfinishedIngestions(ctx.paths, "local", deps())).toEqual([sub.ingestionId]);
    await whenIngestionsIdle();
    const after = (await readRecord<IngestionJob>(ctx.paths, "local", "ingestion", sub.ingestionId))!;
    expect(after).toMatchObject({ state: "finished", starts: 2 });
    expect(after.items.map((i) => i.state)).toEqual(["done", "done"]);
    expect(after.items[0]).toEqual(job.items[0]); // untouched
    expect(luna).toHaveBeenCalledTimes(2); // nothing analysed twice
    expect((await readLedger(ctx.paths.autonomousRuns)).requests.filter((r) => r.kind === "luna")).toHaveLength(2);
  });

  it("keeps conversations: messages, documents, furniture and results are there weeks later, and refinements filter them", async () => {
    fakeLunaQueue([RAW.chairA]);
    const { sub } = await ingestFiles([{ name: "a.png", bytes: await encode(drawChair(CHAIR_A)) }], { now: new Date("2026-10-01T10:00:00Z") });
    if (!sub.ok) return;
    const later = new Date("2026-11-20T10:00:00Z");
    const view = (await conversationView(ctx.paths, "local", sub.conversationId, later, {}))!;
    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({ state: "ready", title: "Dining chair" });
    expect(view.items[0].products.length).toBeGreaterThan(0);
    expect(view.items[0].products[0].price).toMatchObject({ fresh: false });
    expect((await listConversations(ctx.paths, "local")).map((c) => c.conversationId)).toEqual([sub.conversationId]);
    // An optional refinement, without any model.
    await submit(ctx.paths, "local", { conversationId: sub.conversationId, requestId: req(), files: [], text: "chairs under 50 dollars, cheapest first" }, later);
    const filtered = (await conversationView(ctx.paths, "local", sub.conversationId, later, {}))!;
    expect(filtered.filter).toMatchObject({ maxPrice: 50, currency: "USD", category: "chair", sort: "price" });
    expect(filtered.items[0].products.every((p) => (p.price?.min ?? Infinity) <= 50)).toBe(true);
    expect(filtered.items[0].hiddenByFilter).toBeGreaterThan(0);
    expect(filtered.messages.at(-1)).toMatchObject({ role: "assistant", kind: "refinement", text: expect.stringContaining("price at most USD 50") });
  });
});

describe("ownership", () => {
  it("never reads or matches another owner's records", async () => {
    fakeLunaQueue([RAW.chairA, RAW.chairA]);
    const bytes = await encode(drawChair(CHAIR_A));
    const mine = await ingestFiles([{ name: "a.png", bytes }]);
    const theirs = await ingestFiles([{ name: "a.png", bytes }], { owner: "acme" });
    // The same picture under another owner is that owner's own new item.
    expect(theirs.job!.items[0].decision).toBe("new");
    expect(theirs.job!.items[0].itemId).not.toBe(mine.job!.items[0].itemId);
    if (!mine.sub.ok) return;
    expect(await conversationView(ctx.paths, "acme", mine.sub.conversationId)).toBeNull();
    // A record copied into another owner's folder is refused, not served.
    const conv = (await readRecord<Conversation>(ctx.paths, "local", "conversation", mine.sub.conversationId))!;
    await mkdir(join(ctx.paths.registry, "owners", "acme", "conversations"), { recursive: true });
    await writeFile(join(ctx.paths.registry, "owners", "acme", "conversations", `${conv.conversationId}.json`), JSON.stringify(conv));
    await expect(readRecord(ctx.paths, "acme", "conversation", conv.conversationId)).rejects.toBeInstanceOf(OwnershipError);
    // Earlier analysed references belong to the default owner only.
    expect((await ensureLegacyItems(ctx.paths, "acme")).added).toEqual([]);
  });
});

describe("earlier work is preserved and reused in place", () => {
  it("registers analysed references once, without touching their records", async () => {
    // The test repository's own reference photo is a 48×36 placeholder: too small to identify, so it is skipped (and retried later).
    expect((await ensureLegacyItems(ctx.paths, "local")).skipped).toEqual([{ caseId: "test-live-bed", reason: expect.stringMatching(/too small/) }]);
    // A photo analysed the earlier way (upload, then analysis), before the registry knew about it.
    fakeLunaQueue([RAW.chairB]);
    const upload = await stageUpload(ctx.paths, new Uint8Array(await encode(drawChair(CHAIR_B))), "earlier chair.png");
    const status = await getAnalysisStatus(ctx.paths, upload.id, ENV);
    if (status.state !== "ready") throw new Error(status.state);
    expect((await analyzeUpload(ctx.paths, upload.id, status.attemptKey, { env: ENV })).ok).toBe(true);
    const caseId = caseIdForUpload(upload.id);
    const prediction = await readFile(join(ctx.paths.predictions, `${caseId}.json`), "utf8");
    const imagesMap = await readFile(ctx.paths.imagesMap, "utf8");
    const first = await ensureLegacyItems(ctx.paths, "local");
    expect(first.added).toEqual([caseId]);
    expect((await ensureLegacyItems(ctx.paths, "local")).added).toEqual([]);
    const item = (await listRecords<FurnitureItem>(ctx.paths, "local", "item")).find((i) => i.caseId === caseId)!;
    expect(item).toMatchObject({ origin: "legacy_reference", caseId });
    expect(await readFile(join(ctx.paths.predictions, `${caseId}.json`), "utf8")).toBe(prediction);
    expect(await readFile(ctx.paths.imagesMap, "utf8")).toBe(imagesMap);
    // A catalogue containing that photo again reuses the earlier analysis: no new request.
    const luna = fakeLunaQueue([]);
    const { job } = await ingestFiles([{ name: "catalogue.jpg", bytes: await encode(drawChair(CHAIR_B), "jpeg", 75) }]);
    expect(job!.items[0]).toMatchObject({ decision: "same_picture", itemId: item.itemId, operations: { analysis: "reused" } });
    expect(luna).not.toHaveBeenCalled();
  });
});

describe("offers", () => {
  const snap = (asOf: string, price: number): Omit<OfferSnapshot, "snapshotId" | "recordedAt"> => ({
    asOf,
    source: { kind: "saved_record", reference: "x" },
    supplier: { name: "[TEST] Supplier", profileUrl: null, location: null },
    minimumOrder: { quantity: 50, unit: "piece" },
    availability: null,
    price: { min: price, max: price, currency: "USD", unit: "piece" },
    priceTiers: null,
    contentHash: `${asOf}-${price}`,
  });
  it("keeps every observation as a snapshot, records the same one once, and judges each field by its own policy", async () => {
    const p = { productId: "1000000000009", listingUrl: "https://www.alibaba.com/product-detail/x_1000000000009.html", title: "[TEST]" };
    expect(await recordOffer(ctx.paths, "local", p, snap("2026-09-01T00:00:00Z", 40))).toBe("recorded");
    expect(await recordOffer(ctx.paths, "local", p, snap("2026-09-01T00:00:00Z", 40))).toBe("unchanged");
    expect(await recordOffer(ctx.paths, "local", p, snap("2026-10-20T00:00:00Z", 44))).toBe("recorded");
    const offers = (await readOffers(ctx.paths, "local", p.productId))!;
    expect(offers.snapshots.map((s) => s.price?.min)).toEqual([40, 44]); // history kept
    const cur = currentOffer(offers, new Date("2026-11-08T00:00:00Z"), freshnessPolicy({ VFSA_FRESHNESS_PRICE_DAYS: "21" }));
    expect(cur.price).toMatchObject({ value: { min: 44 }, ageDays: 19, fresh: true, policyDays: 21 });
    expect(currentOffer(offers, new Date("2026-11-08T00:00:00Z"), freshnessPolicy({})).price.fresh).toBe(false);
  });
});

describe("refinement without a model", () => {
  it("understands common requests and says plainly what it can do otherwise", () => {
    expect(parseRefinement("MOQ below 100", null).filter).toMatchObject({ maxMoq: 100, maxPrice: null });
    expect(parseRefinement("only verified tables under €200", null).filter).toMatchObject({ verifiedOnly: true, category: "table", maxPrice: 200, currency: "EUR" });
    expect(parseRefinement("clear filters", { maxPrice: 5, currency: null, maxMoq: 1, category: "bed", verifiedOnly: true, sort: "price" }).filter).toMatchObject({ maxPrice: null, category: null, verifiedOnly: false });
    const nothing = parseRefinement("what do you think?", null);
    expect(nothing.understoodNothing).toBe(true);
    expect(refinementReply(nothing)).toMatch(/price, minimum order, furniture type/);
  });
});
