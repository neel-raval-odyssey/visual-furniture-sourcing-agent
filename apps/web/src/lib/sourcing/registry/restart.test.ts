import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readLedger } from "../autonomous/paid-ledger";
import { makeUiRepo } from "../ui/test-fixtures";
import { currentOffer, freshnessPolicy, readOffers } from "./offers";
import { listRecords, type FurnitureItem, type IngestionJob, type Occurrence } from "./store";
import { buildPdf, CHAIR_A, CHAIR_B, CHAIR_C, drawChair, drawTable, encode, jpegImage, recropped, writeSavedFurniture } from "./test-fixtures";

/**
 * Persistence across real process restarts: every step runs in its own Node process (test-process-driver.mts) and
 * shares nothing with the others but the files on disk. Paid models are controlled stand-ins; nothing leaves the
 * computer.
 */

const DRIVER = fileURLToPath(new URL("./test-process-driver.mts", import.meta.url));
let ctx: Awaited<ReturnType<typeof makeUiRepo>>;
const files: Record<string, string> = {};

beforeAll(async () => {
  ctx = await makeUiRepo({ run: false });
  await writeSavedFurniture(ctx.local, "2026-10-01T00:00:00.000Z");
  const chairA = drawChair(CHAIR_A);
  const logo = { width: 120, height: 40, rgb: new Uint8Array(120 * 40 * 3).fill(30) };
  const A = buildPdf(
    [{ kind: "rgb", picture: chairA, predictor: true }, await jpegImage(drawChair(CHAIR_B)), { kind: "rgb", picture: drawTable([170, 130, 90], [80, 60, 40]) }, { kind: "rgb", picture: logo }],
    [
      { draw: [{ image: 0, x: 40, y: 420, w: 250, h: 250 }, { image: 1, x: 305, y: 420, w: 250, h: 250 }, { image: 3, x: 40, y: 780, w: 60, h: 20 }] },
      { draw: [{ image: 2, x: 120, y: 300, w: 350, h: 350 }, { image: 3, x: 40, y: 780, w: 60, h: 20 }] },
      { draw: [{ image: 0, x: 200, y: 400, w: 180, h: 180 }, { image: 3, x: 40, y: 780, w: 60, h: 20 }] },
    ],
  );
  const aCropped = await recropped(await encode(chairA), { left: 0.07, top: 0.05, right: 0.04, bottom: 0.06 }, 70);
  const m = await sharp(aCropped).metadata();
  const D = buildPdf([{ kind: "jpeg", bytes: aCropped, width: m.width!, height: m.height! }, await jpegImage(drawChair(CHAIR_C))], [{ draw: [{ image: 0, x: 60, y: 380, w: 300, h: 300 }] }, { draw: [{ image: 1, x: 60, y: 380, w: 300, h: 300 }] }], { objectStreams: true });
  const two = (x: ReturnType<typeof drawChair>, y: ReturnType<typeof drawChair>) => buildPdf([{ kind: "rgb", picture: x }, { kind: "rgb", picture: y }], [{ draw: [{ image: 0, x: 40, y: 400, w: 250, h: 250 }, { image: 1, x: 305, y: 400, w: 250, h: 250 }] }]);
  const E = two(drawChair({ ...CHAIR_B, wood: [150, 90, 40], seat: [200, 190, 160], seed: 11 }), drawTable([90, 90, 95], [30, 30, 30], 360, 360, 12));
  const F = two(drawChair({ ...CHAIR_A, back: "solid", seat: [60, 120, 70], seed: 13 }), drawChair({ ...CHAIR_B, back: "slats", seat: [160, 60, 60], seed: 14 }));
  for (const [name, bytes] of Object.entries({ A, D, E, F })) {
    files[name] = join(ctx.root, `${name}.pdf`);
    await writeFile(files[name], bytes);
  }
});
afterAll(async () => {
  await rm(ctx.root, { recursive: true, force: true });
});

function step(args: Record<string, unknown>): Promise<{ code: number | null; signal: NodeJS.Signals | null; out: Record<string, unknown> | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", DRIVER], { cwd: process.cwd(), env: { ...process.env, VFSA_DRIVER: JSON.stringify({ root: ctx.root, ...args }) } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (code, signal) => {
      const last = stdout.trim().split("\n").at(-1);
      let out: Record<string, unknown> | null = null;
      try {
        out = last ? JSON.parse(last) : null;
      } catch {
        out = null;
      }
      resolve({ code, signal, out, stderr: stderr.slice(-2000) });
    });
  });
}
const lines = async (name: string) => (await readFile(join(ctx.root, name), "utf8").catch(() => "")).split("\n").filter(Boolean);
type Ops = { analysis: string; comparison: string; solSent: number };
type Out = { conversationId: string; ingestionId: string; reused: boolean; items: { itemId: string; decision: string; state: string; operations: Ops; detail: string | null }[]; lunaCallsHere: number };

describe("the registry across process restarts", () => {
  let conversationId = "";

  it("Catalogue A (process 1) then Catalogue D (process 2): Chair A is recognised and reused, Chair C is processed", async () => {
    const p1 = await step({ mode: "ingest", label: "catalogue-a.pdf", file: files.A, requestId: "req-proc-a", now: "2026-10-01T10:00:00.000Z", answers: ["chairA", "chairB", "tableA"] });
    expect(p1.code, p1.stderr).toBe(0);
    const a = p1.out as unknown as Out;
    conversationId = a.conversationId;
    expect(a.items.map((i) => [i.decision, i.operations.analysis]), JSON.stringify(a.items.map((i) => i.detail))).toEqual([["new", "computed"], ["new", "computed"], ["new", "computed"], ["identical", "reused"]]);
    expect(a.lunaCallsHere).toBe(3);

    const p2 = await step({ mode: "ingest", label: "catalogue-d.pdf", file: files.D, conversationId, requestId: "req-proc-d", now: "2026-10-30T10:00:00.000Z", answers: ["chairC"] });
    expect(p2.code, p2.stderr).toBe(0);
    const d = p2.out as unknown as Out;
    expect(d.items.map((i) => i.decision)).toEqual(["same_picture", "new"]);
    expect(d.items[0].itemId).toBe(a.items[0].itemId);
    expect(d.items[0].operations).toMatchObject({ analysis: "reused", comparison: "reused", solSent: 0 });
    expect(d.items[1].operations).toMatchObject({ analysis: "computed", comparison: "computed" });
    expect(d.lunaCallsHere).toBe(1);
    expect(await lines("luna-calls.log")).toHaveLength(4);
  }, 120_000);

  it("a repeated catalogue (process 3) and a repeated request (process 4) do no paid work again", async () => {
    const solBefore = (await lines("sol-calls.log")).length;
    const p3 = await step({ mode: "ingest", label: "catalogue-a.pdf", file: files.A, conversationId, requestId: "req-proc-a-again", now: "2026-10-31T10:00:00.000Z", answers: [] });
    expect(p3.code, p3.stderr).toBe(0);
    const again = p3.out as unknown as Out;
    expect(again.items.map((i) => i.decision)).toEqual(["identical", "identical", "identical", "identical"]);
    expect(again.items.every((i) => i.operations.analysis === "reused" && i.operations.comparison === "reused" && i.operations.solSent === 0)).toBe(true);
    const p4 = await step({ mode: "ingest", label: "catalogue-a.pdf", file: files.A, conversationId, requestId: "req-proc-a-again", now: "2026-10-31T10:05:00.000Z", answers: [] });
    expect(p4.code, p4.stderr).toBe(0);
    expect((p4.out as unknown as Out).reused).toBe(true);
    expect((p4.out as unknown as Out).ingestionId).toBe(again.ingestionId);
    expect(await lines("luna-calls.log")).toHaveLength(4);
    expect(await lines("sol-calls.log")).toHaveLength(solBefore);

    // What is on disk: one canonical item per piece of furniture, every occurrence traceable, one offer snapshot.
    const items = (await listRecords<FurnitureItem>(ctx.paths, "local", "item")).filter((i) => i.origin === "ingested");
    expect(items).toHaveLength(4);
    const occs = await listRecords<Occurrence>(ctx.paths, "local", "occurrence");
    const ofA = occs.filter((o) => o.itemId === again.items[0].itemId).map((o) => `${o.source.documentName} p${o.source.page} ${o.identity.decision}`).sort();
    expect(ofA).toEqual(["catalogue-a.pdf p1 identical", "catalogue-a.pdf p1 new", "catalogue-a.pdf p3 identical", "catalogue-a.pdf p3 identical", "catalogue-d.pdf p1 same_picture"]);
    const offers = await readOffers(ctx.paths, "local", "1000000000001");
    expect(offers!.snapshots).toHaveLength(1);
    // Observed on 1 October: on 31 October the price (14 days) is stale and the minimum order (30 days) just current; a day later it is stale too.
    expect(currentOffer(offers, new Date("2026-10-31T10:00:00.000Z"), freshnessPolicy({}))).toMatchObject({ price: { fresh: false }, minimumOrder: { fresh: true, ageDays: 30 }, supplier: { fresh: true } });
    expect(currentOffer(offers, new Date("2026-11-01T10:00:00.000Z"), freshnessPolicy({}))).toMatchObject({ minimumOrder: { fresh: false }, supplier: { fresh: true } });
  }, 120_000);

  it("a process killed during a paid analysis: the next process resumes without sending it again", async () => {
    const before = (await lines("luna-calls.log")).length;
    const crashed = await step({ mode: "ingest", label: "catalogue-e.pdf", file: files.E, conversationId, requestId: "req-proc-e", now: "2026-11-01T10:00:00.000Z", answers: ["chairB", "tableA"], crashOnLunaCall: 2 });
    expect(crashed.signal, `${JSON.stringify(crashed.out)} ${crashed.stderr}`).toBe("SIGKILL");
    expect(await lines("luna-calls.log")).toHaveLength(before + 2);
    const resumed = await step({ mode: "resume", label: "resume", now: "2026-11-01T10:10:00.000Z", answers: ["tableA"] });
    expect(resumed.code, resumed.stderr).toBe(0);
    const r = resumed.out as unknown as { resumed: string[]; jobs: { state: string; starts: number; items: { state: string; operations: Ops; detail: string | null }[] }[]; lunaCallsHere: number };
    expect(r.resumed).toHaveLength(1);
    expect(r.jobs[0]).toMatchObject({ state: "finished", starts: 2 });
    expect(r.jobs[0].items[0].operations.analysis).toBe("computed"); // finished before the crash, kept
    expect(r.jobs[0].items[1].operations.analysis).not.toBe("computed"); // the request that was out is never repeated
    expect(r.lunaCallsHere).toBe(0);
    expect(await lines("luna-calls.log")).toHaveLength(before + 2);
    const luna = (await readLedger(ctx.paths.autonomousRuns)).requests.filter((x) => x.kind === "luna");
    expect(luna.map((x) => x.outcome).filter((o) => o === "unknown")).toHaveLength(1);
  }, 120_000);

  it("two processes ingesting the same new catalogue at once create each piece of furniture once", async () => {
    const before = (await lines("luna-calls.log")).length;
    const [x, y] = await Promise.all([
      step({ mode: "ingest", label: "catalogue-f.pdf", file: files.F, conversationId: null, requestId: "req-proc-f-1", now: "2026-11-02T10:00:00.000Z", answers: ["chairA", "chairA"] }),
      step({ mode: "ingest", label: "catalogue-f.pdf", file: files.F, conversationId: null, requestId: "req-proc-f-2", now: "2026-11-02T10:00:00.000Z", answers: ["chairA", "chairA"] }),
    ]);
    expect(x.code, x.stderr).toBe(0);
    expect(y.code, y.stderr).toBe(0);
    const ix = (x.out as unknown as Out).items.map((i) => i.itemId), iy = (y.out as unknown as Out).items.map((i) => i.itemId);
    expect(ix).toEqual(iy); // the same two canonical items in both conversations
    expect(new Set(ix).size).toBe(2);
    expect((await lines("luna-calls.log")).length - before).toBe(2); // one analysis per piece of furniture
    const jobs = (await listRecords<IngestionJob>(ctx.paths, "local", "ingestion")).filter((j) => j.requestId.startsWith("req-proc-f"));
    expect(jobs.every((j) => j.state === "finished" && j.items.every((i) => i.state === "done"))).toBe(true);
  }, 180_000);
});
