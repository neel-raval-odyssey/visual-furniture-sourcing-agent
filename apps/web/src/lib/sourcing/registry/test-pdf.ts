import { deflateSync } from "node:zlib";
import sharp from "sharp";
import { SYNTHETIC_RAW_CHAIR } from "../understanding/openai/test-fixtures";

/**
 * TEST-ONLY synthetic inputs for the registry: drawn furniture pictures
 * (nothing photographic, nothing from Alibaba.com) and a minimal PDF writer
 * that embeds pictures the way catalogue PDFs do. No test-runner imports, so
 * local proof scripts can use it too.
 */

type RGB = [number, number, number];
export interface Picture {
  width: number;
  height: number;
  rgb: Uint8Array;
}

function canvas(w: number, h: number, bg: RGB): Picture {
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) rgb.set(bg, i * 3);
  return { width: w, height: h, rgb };
}
function rect(p: Picture, x: number, y: number, w: number, h: number, c: RGB) {
  for (let yy = Math.max(0, Math.round(y)); yy < Math.min(p.height, Math.round(y + h)); yy++)
    for (let xx = Math.max(0, Math.round(x)); xx < Math.min(p.width, Math.round(x + w)); xx++) p.rgb.set(c, (yy * p.width + xx) * 3);
}
/** A floor gradient and a soft wall texture, so pictures are not flat. */
function room(w: number, h: number, wall: RGB, floor: RGB, seed: number): Picture {
  const p = canvas(w, h, wall);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const base = y > h * 0.72 ? floor : wall;
      const n = ((x * 7 + y * 13 + seed * 31) % 17) - 8;
      const shade = y > h * 0.72 ? -Math.round(((y - h * 0.72) / h) * 40) : 0;
      p.rgb.set(base.map((v) => Math.max(0, Math.min(255, v + n + shade))) as RGB, (y * w + x) * 3);
    }
  return p;
}

export interface ChairSpec {
  legs: 3 | 4;
  back: "slats" | "solid" | "round";
  arms: boolean;
  wood: RGB;
  seat: RGB;
  wall?: RGB;
  seed?: number;
}

export function drawChair(s: ChairSpec, w = 360, h = 360): Picture {
  const p = room(w, h, s.wall ?? [226, 220, 208], [150, 128, 104], s.seed ?? 1);
  const cx = w / 2;
  // Seat
  rect(p, cx - 80, 190, 160, 26, s.seat);
  // Legs
  const legXs = s.legs === 4 ? [cx - 76, cx - 44, cx + 32, cx + 64] : [cx - 76, cx - 6, cx + 64];
  for (const x of legXs) rect(p, x, 216, 12, 92, s.wood);
  // Back
  if (s.back === "slats") {
    rect(p, cx - 80, 70, 14, 120, s.wood);
    rect(p, cx + 66, 70, 14, 120, s.wood);
    for (let i = 0; i < 4; i++) rect(p, cx - 56 + i * 34, 84, 12, 100, s.wood);
    rect(p, cx - 80, 64, 160, 16, s.wood);
  } else if (s.back === "solid") {
    rect(p, cx - 80, 110, 160, 80, s.wood);
  } else {
    for (let y = 60; y < 190; y++) {
      const half = 80 * Math.sqrt(Math.max(0, 1 - ((y - 125) / 70) ** 2));
      rect(p, cx - half, y, half * 2, 1, s.wood);
    }
  }
  if (s.arms) {
    rect(p, cx - 100, 150, 24, 16, s.wood);
    rect(p, cx + 76, 150, 24, 16, s.wood);
    rect(p, cx - 100, 150, 10, 66, s.wood);
    rect(p, cx + 90, 150, 10, 66, s.wood);
  }
  return p;
}

export function drawTable(top: RGB, legs: RGB, w = 360, h = 360, seed = 3): Picture {
  const p = room(w, h, [214, 222, 226], [140, 132, 118], seed);
  rect(p, 50, 170, 260, 22, top);
  for (const x of [62, 110, 236, 284]) rect(p, x, 192, 14, 110, legs);
  rect(p, 70, 250, 220, 8, legs);
  return p;
}

export const CHAIR_A: ChairSpec = { legs: 4, back: "slats", arms: false, wood: [92, 58, 34], seat: [176, 120, 72], seed: 1 };
export const CHAIR_B: ChairSpec = { legs: 4, back: "round", arms: false, wood: [40, 40, 44], seat: [56, 92, 150], wall: [236, 232, 224], seed: 2 };
/** Looks like Chair A (same timber, colours and room) but is built differently: three legs and arms. */
export const CHAIR_C: ChairSpec = { ...CHAIR_A, legs: 3, arms: true, seed: 1 };

export async function encode(p: Picture, format: "png" | "jpeg" = "png", quality = 90): Promise<Buffer> {
  const img = sharp(Buffer.from(p.rgb), { raw: { width: p.width, height: p.height, channels: 3 } });
  return format === "png" ? img.png({ compressionLevel: 9 }).toBuffer() : img.jpeg({ quality }).toBuffer();
}

/** A different encoding and crop of the same picture (what a second catalogue typically contains). */
export async function recropped(bytes: Buffer, crop: { left: number; top: number; right: number; bottom: number }, quality = 72): Promise<Buffer> {
  const m = await sharp(bytes).metadata();
  const w = m.width!, h = m.height!;
  const left = Math.round(w * crop.left), top = Math.round(h * crop.top);
  return sharp(bytes).extract({ left, top, width: w - left - Math.round(w * crop.right), height: h - top - Math.round(h * crop.bottom) }).jpeg({ quality }).toBuffer();
}

// ---------------------------------------------------------------- PDF

export type PdfImage =
  | { kind: "jpeg"; bytes: Buffer; width: number; height: number }
  | { kind: "rgb"; picture: Picture; predictor?: boolean }
  /** An image in a codec this project does not read (JPEG 2000, JBIG2, fax): placeholder bytes. */
  | { kind: "codec"; filter: "JPXDecode" | "JBIG2Decode" | "CCITTFaxDecode"; width: number; height: number };
export interface PdfPage {
  width?: number;
  height?: number;
  /** Placements in PDF points (origin bottom-left). */
  draw: { image: number; x: number; y: number; w: number; h: number }[];
  /** Raw content operators added to the page (vector drawings, text). */
  operators?: string;
  /** Pictures written inline in the content stream (BI … ID … EI), as raw RGB. */
  inline?: { picture: Picture; x: number; y: number; w: number; h: number; ascii?: boolean }[];
  rotate?: 0 | 90 | 180 | 270;
}

export async function jpegImage(p: Picture, quality = 88): Promise<PdfImage> {
  return { kind: "jpeg", bytes: await encode(p, "jpeg", quality), width: p.width, height: p.height };
}

/** A minimal, valid PDF embedding the images on the given pages. `objectStreams` stores page objects compressed (PDF 1.5). */
export function buildPdf(images: PdfImage[], pages: PdfPage[], opts: { objectStreams?: boolean; encrypt?: boolean } = {}): Buffer {
  const chunks: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (b: Buffer | string) => {
    const buf = typeof b === "string" ? Buffer.from(b, "latin1") : b;
    chunks.push(buf);
    length += buf.length;
  };
  push("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
  const objText = (n: number, body: string) => {
    offsets[n] = length;
    push(`${n} 0 obj\n${body}\nendobj\n`);
  };
  const objStream = (n: number, dict: string, data: Buffer) => {
    offsets[n] = length;
    push(`${n} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`);
    push(data);
    push("\nendstream\nendobj\n");
  };
  // Numbering: 1 catalog, 2 pages, images from 3, then per page: page object and content stream.
  const imageObj = (i: number) => 3 + i;
  const pageObj = (p: number) => 3 + images.length + p * 2;
  const contentObj = (p: number) => pageObj(p) + 1;
  images.forEach((img, i) => {
    if (img.kind === "codec") objStream(imageObj(i), `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /${img.filter}`, Buffer.from("[TEST] codec data not decoded"));
    else if (img.kind === "jpeg") objStream(imageObj(i), `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`, img.bytes);
    else {
      const { width, height, rgb } = img.picture;
      let raw: Buffer = Buffer.from(rgb);
      let parms = "";
      if (img.predictor) {
        const rows: Buffer[] = [];
        for (let y = 0; y < height; y++) {
          const row = Buffer.from(rgb.subarray(y * width * 3, (y + 1) * width * 3));
          const prev = y > 0 ? rgb.subarray((y - 1) * width * 3, y * width * 3) : null;
          const up = Buffer.alloc(row.length);
          for (let i = 0; i < row.length; i++) up[i] = (row[i] - (prev ? prev[i] : 0)) & 0xff;
          rows.push(Buffer.from([2]), up); // PNG "Up" filter
        }
        raw = Buffer.concat(rows);
        parms = ` /DecodeParms << /Predictor 15 /Colors 3 /Columns ${width} /BitsPerComponent 8 >>`;
      }
      objStream(imageObj(i), `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode${parms}`, deflateSync(raw));
    }
  });
  const pageDicts: [number, string][] = [];
  pages.forEach((pg, p) => {
    const w = pg.width ?? 595, h = pg.height ?? 842;
    const ops = pg.draw.map((d) => `q ${d.w} 0 0 ${d.h} ${d.x} ${d.y} cm /Im${d.image} Do Q`).join("\n");
    const inline = (pg.inline ?? []).map((im) => {
      const data = im.ascii ? Buffer.from(`${Buffer.from(im.picture.rgb).toString("hex")}>`, "latin1") : Buffer.from(im.picture.rgb);
      return Buffer.concat([Buffer.from(`q ${im.w} 0 0 ${im.h} ${im.x} ${im.y} cm\nBI /W ${im.picture.width} /H ${im.picture.height} /CS /RGB /BPC 8${im.ascii ? " /F /AHx" : ""} ID `, "latin1"), data, Buffer.from("\nEI Q\n", "latin1")]);
    });
    objStream(contentObj(p), "/Filter /FlateDecode", deflateSync(Buffer.concat([Buffer.from(`${ops}\n${pg.operators ?? ""}\n`, "latin1"), ...inline])));
    const xo = [...new Set(pg.draw.map((d) => d.image))].map((i) => `/Im${i} ${imageObj(i)} 0 R`).join(" ");
    pageDicts.push([pageObj(p), `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}]${pg.rotate ? ` /Rotate ${pg.rotate}` : ""} /Resources << /XObject << ${xo} >> >> /Contents ${contentObj(p)} 0 R >>`]);
  });
  const kids = pages.map((_, p) => `${pageObj(p)} 0 R`).join(" ");
  const structural: [number, string][] = [[1, "<< /Type /Catalog /Pages 2 0 R >>"], [2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`], ...pageDicts];
  const total = 3 + images.length + pages.length * 2;
  if (opts.objectStreams) {
    // Pages tree, catalog and page dictionaries inside one compressed object stream.
    const bodies = structural.map(([, b]) => b);
    let header = "";
    let offset = 0;
    structural.forEach(([n], i) => {
      header += `${n} ${offset} `;
      offset += bodies[i].length + 1;
    });
    const first = header.length;
    const data = Buffer.from(header + bodies.join("\n") + "\n", "latin1");
    objStream(total, `/Type /ObjStm /N ${structural.length} /First ${first} /Filter /FlateDecode`, deflateSync(data));
    objText(total + 1, `<< /Type /XRef /Size ${total + 2} /Root 1 0 R${opts.encrypt ? " /Encrypt << /Filter /Standard >>" : ""} /W [1 4 2] /Length 0 >>\nstream\n\nendstream`);
    push(`startxref\n${offsets[total + 1]}\n%%EOF\n`);
  } else {
    for (const [n, b] of structural) objText(n, b);
    const xrefAt = length;
    push(`xref\n0 ${total}\n0000000000 65535 f \n`);
    for (let n = 1; n < total; n++) push(`${String(offsets[n] ?? 0).padStart(10, "0")} 00000 n \n`);
    push(`trailer\n<< /Size ${total} /Root 1 0 R${opts.encrypt ? " /Encrypt << /Filter /Standard >>" : ""} >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  }
  return Buffer.concat(chunks);
}


/** Several pictures side by side in one picture (a composite catalogue image). */
export function composite(pictures: Picture[], gap = 20): Picture {
  const h = Math.max(...pictures.map((p) => p.height));
  const w = pictures.reduce((n, p) => n + p.width, 0) + gap * (pictures.length - 1);
  const out = canvas(w, h, [250, 250, 248]);
  let x0 = 0;
  for (const p of pictures) {
    for (let y = 0; y < p.height; y++) out.rgb.set(p.rgb.subarray(y * p.width * 3, (y + 1) * p.width * 3), (y * w + x0) * 3);
    x0 += p.width + gap;
  }
  return out;
}

/** A scanned catalogue page: off-white paper, grey text lines, and the given product pictures placed on it. */
export function scannedPage(products: { picture: Picture; x: number; y: number }[], w = 620, h = 877): Picture {
  const page = canvas(w, h, [244, 241, 232]);
  for (let line = 0; line < 12; line++) rect(page, 40, 40 + line * 14, 300 + ((line * 37) % 200), 6, [120, 118, 112]);
  for (const pr of products) for (let y = 0; y < pr.picture.height; y++) page.rgb.set(pr.picture.rgb.subarray(y * pr.picture.width * 3, (y + 1) * pr.picture.width * 3), ((pr.y + y) * w + pr.x) * 3);
  return page;
}

/** Vector drawing operators for a chair outline (no picture). */
export const VECTOR_CHAIR = Array.from({ length: 8 }, (_, i) => `${100 + i * 30} 300 20 160 re f`).join("\n") + "\n100 460 260 30 re f\n100 280 260 20 re f\n120 120 m 140 280 l S 340 120 m 320 280 l S";

// ---------------------------------------------------------------- controlled GPT-6 Luna answers (TEST-ONLY)

const feature = (attribute: string, value: string) => ({ attribute, certainty: "observed" as const, value, rationale: null });
const raw = (category: string, subtype: string, structure: ReturnType<typeof feature>[], queries: string[]) => ({
  ...SYNTHETIC_RAW_CHAIR,
  outcome_reason: `[TEST] ${subtype}`,
  furniture: { ...SYNTHETIC_RAW_CHAIR.furniture, category, subtype, structure, distinctive_features: [], search_queries: queries },
});
export const RAW = {
  chairA: raw("Chair", "Dining Chair", [feature("leg_count", "4"), feature("armrests", "none"), feature("backrest", "tall slatted back")], ["slatted dining chair"]),
  chairB: raw("Chair", "Dining Chair", [feature("leg_count", "4"), feature("armrests", "none"), feature("backrest", "round solid back")], ["round back dining chair"]),
  tableA: raw("Table", "Coffee Table", [feature("leg_count", "4"), feature("top_shape", "rectangular")], ["wooden coffee table"]),
  chairC: raw("Chair", "Dining Chair", [feature("leg_count", "3"), feature("armrests", "present, two"), feature("backrest", "tall slatted back")], ["slatted dining armchair"]),
};

