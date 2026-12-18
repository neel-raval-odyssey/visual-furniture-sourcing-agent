import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { extractPdfImages, PdfRejected, type PdfExtraction } from "./pdf";
import { buildPdf, CHAIR_A, CHAIR_B, CHAIR_C, composite, drawChair, drawTable, jpegImage, scannedPage, VECTOR_CHAIR, type PdfImage } from "./test-pdf";

/**
 * Catalogue structures, built offline from drawn (synthetic) furniture, with the number of pieces of furniture each
 * really contains. The extractor reads embedded photographs only: what it cannot see is counted as missed, never
 * invented. COVERAGE_OUT=<file> writes the table.
 */

const A = drawChair(CHAIR_A), B = drawChair(CHAIR_B), C = drawChair(CHAIR_C), T = drawTable([170, 130, 90], [80, 60, 40]);
const small = (p: typeof A, f = 0.5) => ({ width: Math.round(p.width * f), height: Math.round(p.height * f), rgb: downscale(p, f) });
function downscale(p: typeof A, f: number): Uint8Array {
  const w = Math.round(p.width * f), h = Math.round(p.height * f);
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.set(p.rgb.subarray((Math.floor(y / f) * p.width + Math.floor(x / f)) * 3, (Math.floor(y / f) * p.width + Math.floor(x / f)) * 3 + 3), (y * w + x) * 3);
  return out;
}
const rgb = (picture: typeof A): PdfImage => ({ kind: "rgb", picture });
const full = (image: number) => ({ image, x: 0, y: 0, w: 595, h: 842 });

interface Case {
  name: string;
  actual: number;
  pdf: () => Promise<Buffer>;
  expectExtracted: number;
  missed: string;
}

const cases: Case[] = [
  {
    name: "one product per page",
    actual: 3,
    expectExtracted: 3,
    missed: "none",
    pdf: async () => buildPdf([rgb(A), await jpegImage(B), rgb(T)], [0, 1, 2].map((i) => ({ draw: [{ image: i, x: 100, y: 300, w: 380, h: 380 }] }))),
  },
  {
    name: "several separate photos on one page",
    actual: 4,
    expectExtracted: 4,
    missed: "none",
    pdf: async () => buildPdf([rgb(A), rgb(B), rgb(C), rgb(T)], [{ draw: [0, 1, 2, 3].map((i) => ({ image: i, x: 40 + (i % 2) * 270, y: 440 - Math.floor(i / 2) * 290, w: 250, h: 250 })) }]),
  },
  {
    name: "several products inside one composite picture",
    actual: 3,
    expectExtracted: 1,
    missed: "2: the composite is one picture; its products are not separated (no local object detector)",
    pdf: async () => buildPdf([rgb(composite([A, B, T]))], [{ draw: [{ image: 0, x: 30, y: 400, w: 535, h: 165 }] }]),
  },
  {
    name: "scanned pages (one full-page picture each)",
    actual: 3,
    expectExtracted: 2,
    missed: "1: page 2 shows two products in one scan; each scanned page is one picture",
    pdf: async () =>
      buildPdf(
        [await jpegImage(scannedPage([{ picture: small(A, 0.9), x: 140, y: 300 }]), 80), await jpegImage(scannedPage([{ picture: small(B, 0.7), x: 40, y: 320 }, { picture: small(T, 0.7), x: 330, y: 320 }]), 80)],
        [{ draw: [full(0)] }, { draw: [full(1)] }],
      ),
  },
  {
    name: "vector-heavy pages",
    actual: 3,
    expectExtracted: 1,
    missed: "2: furniture drawn with vector graphics is not read (page 1 is flagged; on page 2, beside a photo, it is not)",
    pdf: async () => buildPdf([rgb(T)], [{ draw: [], operators: VECTOR_CHAIR }, { draw: [{ image: 0, x: 320, y: 400, w: 250, h: 250 }], operators: VECTOR_CHAIR }]),
  },
  {
    name: "unsupported image codecs",
    actual: 3,
    expectExtracted: 1,
    missed: "2: JPEG 2000 and JBIG2 pictures are reported as not supported",
    pdf: async () =>
      buildPdf(
        [{ kind: "codec", filter: "JPXDecode", width: 400, height: 400 }, { kind: "codec", filter: "JBIG2Decode", width: 400, height: 400 }, rgb(B), { kind: "codec", filter: "CCITTFaxDecode", width: 800, height: 60 }],
        [{ draw: [{ image: 0, x: 40, y: 440, w: 250, h: 250 }, { image: 1, x: 300, y: 440, w: 250, h: 250 }, { image: 2, x: 40, y: 150, w: 250, h: 250 }, { image: 3, x: 40, y: 60, w: 500, h: 40 }] }],
      ),
  },
  {
    name: "inline pictures in the page content",
    actual: 2,
    expectExtracted: 2,
    missed: "none",
    pdf: async () => buildPdf([], [{ draw: [], inline: [{ picture: small(A), x: 40, y: 400, w: 250, h: 250 }, { picture: small(T), x: 310, y: 400, w: 250, h: 250, ascii: true }] }]),
  },
  {
    name: "rotated page (/Rotate 90)",
    actual: 1,
    expectExtracted: 1,
    missed: "none",
    pdf: async () => buildPdf([rgb(A)], [{ draw: [{ image: 0, x: 0, y: 0, w: 297, h: 421 }], rotate: 90 }]),
  },
];

describe("catalogue structures: furniture present, extracted and missed", () => {
  it("extracts every embedded photograph and reports what it cannot read", async () => {
    const table: { structure: string; actual: number; extracted: number; missed: number; why: string; flags: string[] }[] = [];
    for (const c of cases) {
      const out: PdfExtraction = await extractPdfImages(new Uint8Array(await c.pdf()));
      const flags = out.pageReports.flatMap((r) => [...(r.fullPagePicture ? [`p${r.page} full-page picture`] : []), ...(r.vectorDrawing ? [`p${r.page} vector drawing`] : []), ...r.problems.filter((p) => /not supported/.test(p)).map((p) => `p${r.page} ${p}`)]);
      table.push({ structure: c.name, actual: c.actual, extracted: out.images.length, missed: c.actual - out.images.length, why: c.missed, flags });
      expect(out.images.length, c.name).toBe(c.expectExtracted);
    }
    const byName = Object.fromEntries(table.map((t) => [t.structure, t]));
    expect(byName["scanned pages (one full-page picture each)"].flags).toEqual(["p1 full-page picture", "p2 full-page picture"]);
    expect(byName["vector-heavy pages"].flags).toEqual(["p1 vector drawing"]);
    expect(byName["unsupported image codecs"].flags.join(" ")).toMatch(/JPXDecode images are not supported.*JBIG2Decode images are not supported.*CCITTFaxDecode/);
    if (process.env.COVERAGE_OUT) await writeFile(process.env.COVERAGE_OUT, JSON.stringify(table, null, 1));
  });

  it("places pictures on a rotated page as the page is shown", async () => {
    const out = await extractPdfImages(new Uint8Array(await cases.find((c) => c.name.startsWith("rotated"))!.pdf()));
    // Drawn in the lower-left quarter of the unrotated page; turned 90° clockwise it is in the upper-left quarter.
    expect(out.images[0].region).toEqual({ x: 0, y: 0, width: 0.5, height: 0.4992 });
    expect(out.pageReports[0].size).toEqual({ width: 842, height: 595 });
  });

  it("reads inline pictures exactly (raw and ASCIIHex)", async () => {
    const out = await extractPdfImages(new Uint8Array(await cases.find((c) => c.name.startsWith("inline"))!.pdf()));
    expect(out.images.map((i) => [i.width, i.height, i.encoding])).toEqual([[180, 180, "png"], [180, 180, "png"]]);
  });

  it("damaged files: keeps what is readable, reports the rest, refuses what is not a usable PDF", async () => {
    const good = buildPdf([rgb(A), rgb(B), rgb(T)], [0, 1, 2].map((i) => ({ draw: [{ image: i, x: 100, y: 300, w: 380, h: 380 }] })));
    // Truncated: the last part of the file (with later pictures and the page tree) is gone.
    const truncated = await extractPdfImages(new Uint8Array(good.subarray(0, Math.floor(good.length * 0.6)))).catch((e: unknown) => e);
    if (truncated instanceof PdfRejected) expect(truncated.code).toBe("unreadable");
    else expect((truncated as PdfExtraction).images.length).toBeLessThan(3);
    // Damaged picture data inside an otherwise good file: that picture is reported, the others are kept.
    const damaged = Buffer.from(good);
    const at = damaged.indexOf("stream", damaged.indexOf("/Subtype /Image")) + 400;
    damaged.fill(0x41, at, at + 4000);
    const d = await extractPdfImages(new Uint8Array(damaged));
    expect(d.images.length).toBe(2);
    expect(d.pageReports[0].problems.join(" ")).toMatch(/cannot be read|damaged/);
    await expect(extractPdfImages(new Uint8Array(buildPdf([], [{ draw: [] }], { encrypt: true })))).rejects.toMatchObject({ code: "encrypted" });
    await expect(extractPdfImages(new Uint8Array(Buffer.from("%PDF-1.7\n garbage only")))).rejects.toMatchObject({ code: "unreadable" });
    await expect(extractPdfImages(new Uint8Array(Buffer.from("not a pdf")))).rejects.toMatchObject({ code: "not_pdf" });
  });
});
