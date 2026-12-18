import { createHash } from "node:crypto";
import sharp, { type Metadata, type OutputInfo } from "sharp";

/**
 * Cheap, deterministic identity signals for one furniture image, computed
 * locally with no model:
 *
 * - sha256 of the file bytes (exact duplicate);
 * - sha256 of the decoded pixels (the same picture saved again losslessly);
 * - a 128×128 greyscale thumbnail of the content box (the image with any
 *   uniform border trimmed), from which perceptual hashes are compared with a
 *   crop-tolerant alignment search (re-encoding, resizing, margins and crops
 *   of up to about 12% per side).
 *
 * These signals can show that two images are the same picture. They can never
 * show that two different pictures show the same product; see identity.ts.
 */

/** 2: framing also trims a studio background inside fill-coloured corners; 128 px thumbnails. */
export const SIGNALS_VERSION = 2;
const THUMB = 128;
const COLOUR = 32;

export class ImageRejected extends Error {
  constructor(
    readonly code: "unsupported" | "corrupt" | "too_small" | "too_large",
    message: string,
  ) {
    super(message);
  }
}

export interface ImageSignals {
  signalsVersion: number;
  sha256: string;
  pixelSha256: string;
  format: "png" | "jpeg" | "webp";
  width: number;
  height: number;
  /** Content box within the image (uniform border trimmed). */
  box: { left: number; top: number; width: number; height: number };
  /** 128×128 greyscale of the content box, base64. */
  thumb: string;
  /** 64-bit difference hash of the content box, hex. */
  dhash: string;
  /** 32×32 sRGB thumbnail of the content box, base64: compared over the aligned windows, so a recoloured copy is told apart. */
  colourThumb: string;
  /** Colour histogram (16 levels per channel, 4096 bins, base64 Uint16) of the middle 80% of a 64×64 copy of the content box. */
  palette: string;
}

export const MIN_SIDE = 96;
export const MAX_PIXELS = 40_000_000;

export async function imageSignals(bytes: Uint8Array): Promise<ImageSignals> {
  let meta: Metadata;
  try {
    meta = await sharp(bytes, { failOn: "error", limitInputPixels: MAX_PIXELS }).metadata();
  } catch (error) {
    throw new ImageRejected("corrupt", `not a readable image (${error instanceof Error ? error.message.slice(0, 80) : "unknown"})`);
  }
  const format = meta.format === "jpeg" || meta.format === "png" || meta.format === "webp" ? meta.format : null;
  if (!format) throw new ImageRejected("unsupported", `image format ${meta.format ?? "unknown"} is not supported (PNG, JPEG or WebP)`);
  const width = meta.autoOrient?.width ?? meta.width ?? 0;
  const height = meta.autoOrient?.height ?? meta.height ?? 0;
  if (width * height > MAX_PIXELS) throw new ImageRejected("too_large", `${width}×${height} is larger than ${MAX_PIXELS / 1e6} megapixels`);
  if (Math.min(width, height) < MIN_SIDE) throw new ImageRejected("too_small", `${width}×${height} is too small to identify furniture (at least ${MIN_SIDE} px per side)`);
  let raw: { data: Buffer; info: OutputInfo };
  try {
    raw = await sharp(bytes, { failOn: "error", limitInputPixels: MAX_PIXELS }).autoOrient().removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  } catch (error) {
    throw new ImageRejected("corrupt", `the image could not be decoded (${error instanceof Error ? error.message.slice(0, 80) : "unknown"})`);
  }
  const pixelSha256 = createHash("sha256").update(`${raw.info.width}x${raw.info.height}x${raw.info.channels}:`).update(raw.data).digest("hex");
  const box = contentBox(raw.data, raw.info.width, raw.info.height, raw.info.channels);
  const thumbBuf = await sharp(raw.data, { raw: { width: raw.info.width, height: raw.info.height, channels: raw.info.channels as 3 } })
    .extract(box)
    .greyscale()
    .resize(THUMB, THUMB, { fit: "fill", kernel: "cubic" })
    .raw()
    .toBuffer();
  const thumb = new Uint8Array(thumbBuf.buffer, thumbBuf.byteOffset, THUMB * THUMB);
  const colourBuf = await sharp(raw.data, { raw: { width: raw.info.width, height: raw.info.height, channels: raw.info.channels as 3 } })
    .extract(box)
    .resize(COLOUR, COLOUR, { fit: "fill", kernel: "cubic" })
    .raw()
    .toBuffer();
  // Palette of the middle 80% of the content box (clear of margins, crops and a turned copy's corners), taken from a
  // 64×64 area-averaged copy so that resizing (which blends colours along hard edges) changes it as little as possible.
  const small = await sharp(raw.data, { raw: { width: raw.info.width, height: raw.info.height, channels: raw.info.channels as 3 } })
    .extract(box)
    .resize(64, 64, { fit: "fill", kernel: "linear" })
    .raw()
    .toBuffer();
  const bins = new Float64Array(4096);
  let np = 0;
  for (let y = 6; y < 58; y++)
    for (let x = 6; x < 58; x++) {
      const i = (y * 64 + x) * 3;
      bins[((small[i] >> 4) << 8) | ((small[i + 1] >> 4) << 4) | (small[i + 2] >> 4)]++;
      np++;
    }
  const palette = new Uint16Array(4096);
  for (let i = 0; i < 4096; i++) palette[i] = Math.round((bins[i] / Math.max(1, np)) * 65535);
  return {
    signalsVersion: SIGNALS_VERSION,
    palette: Buffer.from(palette.buffer).toString("base64"),
    colourThumb: Buffer.from(colourBuf.subarray(0, COLOUR * COLOUR * 3)).toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    pixelSha256,
    format,
    width: raw.info.width,
    height: raw.info.height,
    box,
    thumb: Buffer.from(thumb).toString("base64"),
    dhash: hex(dhashBits(summedArea(thumb), [0, 0, 1, 1])),
  };
}

/**
 * Trims borders whose colour stays within a small tolerance of the corners' colour, repeatedly (an added white margin
 * around a photo with its own plain background is trimmed in two passes), so a picture and the same picture with
 * margins added or removed end up with the same content box.
 */
function contentBox(data: Buffer, w: number, h: number, ch: number) {
  let box = { left: 0, top: 0, width: w, height: h };
  for (let pass = 0; pass < 3; pass++) {
    const next = trimOnce(data, w, ch, box);
    if (next.left === box.left && next.top === box.top && next.width === box.width && next.height === box.height) break;
    box = next;
  }
  return box;
}

function trimOnce(data: Buffer, w: number, ch: number, b: { left: number; top: number; width: number; height: number }) {
  const px = (x: number, y: number) => {
    const i = (y * w + x) * ch;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const x0 = b.left, y0 = b.top, x1 = b.left + b.width - 1, y1 = b.top + b.height - 1;
  const corners = [px(x0, y0), px(x1, y0), px(x0, y1), px(x1, y1)];
  const bg = [0, 1, 2].map((c) => Math.round(corners.reduce((s, p) => s + p[c], 0) / 4));
  if (!corners.every((p) => p.every((v, c) => Math.abs(v - bg[c]) <= 24))) return b;
  const near = (p: number[], q: number[]) => p.every((v, c) => Math.abs(v - q[c]) <= 24);
  // A turned copy has fill-coloured corners around the picture's own corners. The same rule as for an unturned
  // picture then applies one step inside: when the picture's own corners (a frame 6% inside the edges, clear of
  // the thin fill triangles a turn of a few degrees leaves) agree on a colour, that colour is background too.
  let bg2: number[] | null = null;
  const ix = Math.round(b.width * 0.06), iy = Math.round(b.height * 0.06);
  if (b.width > 40 && b.height > 40) {
    const patch = (cx: number, cy: number) => {
      const acc = [0, 0, 0];
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) px(cx + dx, cy + dy).forEach((v, c) => (acc[c] += v / 9));
      return acc;
    };
    const inner = [patch(x0 + ix, y0 + iy), patch(x1 - ix, y0 + iy), patch(x0 + ix, y1 - iy), patch(x1 - ix, y1 - iy)];
    const mean = [0, 1, 2].map((c) => inner.reduce((sum, p) => sum + p[c], 0) / 4);
    if (inner.every((p) => near(p, mean)) && !near(mean, bg)) bg2 = mean;
  }
  const isBg = (x: number, y: number) => {
    const p = px(x, y);
    return near(p, bg) || (bg2 !== null && near(p, bg2));
  };
  // A row or column is border when at most 1% of it differs from the background.
  const rowBg = (y: number) => {
    let n = 0;
    for (let x = x0; x <= x1; x++) if (!isBg(x, y)) n++;
    return n <= b.width * 0.01;
  };
  const colBg = (x: number, ya: number, yb: number) => {
    let n = 0;
    for (let y = ya; y <= yb; y++) if (!isBg(x, y)) n++;
    return n <= (yb - ya + 1) * 0.01;
  };
  let top = y0;
  while (top < y1 && rowBg(top)) top++;
  let bottom = y1;
  while (bottom > top && rowBg(bottom)) bottom--;
  let left = x0;
  while (left < x1 && colBg(left, top, bottom)) left++;
  let right = x1;
  while (right > left && colBg(right, top, bottom)) right--;
  const next = { left, top, width: right - left + 1, height: bottom - top + 1 };
  // Nearly everything trimmed (a blank image) or a sliver: keep what we had.
  return next.width < b.width * 0.1 || next.height < b.height * 0.1 ? b : next;
}

// ---------------------------------------------------------------- comparison

type Sat = Float64Array;
/** Summed-area table of a thumbnail, (THUMB+1)² entries. */
function summedArea(thumb: Uint8Array): Sat {
  const n = THUMB + 1;
  const s = new Float64Array(n * n);
  for (let y = 1; y < n; y++) {
    let row = 0;
    for (let x = 1; x < n; x++) {
      row += thumb[(y - 1) * THUMB + (x - 1)];
      s[y * n + x] = s[(y - 1) * n + x] + row;
    }
  }
  return s;
}

/** Mean of a rectangle given in thumbnail coordinates (fractional edges rounded to the pixel grid, at least one pixel). */
function mean(s: Sat, x0: number, y0: number, x1: number, y1: number) {
  const n = THUMB + 1;
  const a = Math.max(0, Math.min(THUMB - 1, Math.round(x0)));
  const b = Math.max(0, Math.min(THUMB - 1, Math.round(y0)));
  const c = Math.max(a + 1, Math.min(THUMB, Math.round(x1)));
  const d = Math.max(b + 1, Math.min(THUMB, Math.round(y1)));
  return (s[d * n + c] - s[b * n + c] - s[d * n + a] + s[b * n + a]) / ((c - a) * (d - b));
}

/** Grid of means over a window [l, t, r, b] given as fractions of the thumbnail. */
function grid(s: Sat, win: number[], cols: number, rows: number): number[] {
  const [l, t, r, b] = win.map((f) => f * THUMB);
  const cw = (r - l) / cols;
  const rh = (b - t) / rows;
  const out: number[] = [];
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) out.push(mean(s, l + x * cw, t + y * rh, l + (x + 1) * cw, t + (y + 1) * rh));
  return out;
}

function dhashBits(s: Sat, win: number[]): boolean[] {
  const g = grid(s, win, 9, 8);
  const bits: boolean[] = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits.push(g[y * 9 + x] > g[y * 9 + x + 1]);
  return bits;
}

function hex(bits: boolean[]): string {
  let out = "";
  for (let i = 0; i < bits.length; i += 4) out += ((bits[i] ? 8 : 0) | (bits[i + 1] ? 4 : 0) | (bits[i + 2] ? 2 : 0) | (bits[i + 3] ? 1 : 0)).toString(16);
  return out;
}

function ncc(a: number[], b: number[]): number {
  const ma = a.reduce((x, y) => x + y, 0) / a.length;
  const mb = b.reduce((x, y) => x + y, 0) / b.length;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  // Two flat images: identical only if their levels agree.
  if (da === 0 || db === 0) return da === db && Math.abs(ma - mb) < 8 ? 1 : 0;
  return num / Math.sqrt(da * db);
}

/**
 * Mean colour difference (sRGB units) between a window of one picture's colour thumbnail and a window of the
 * other's, over a 6×6 grid of cells. Re-encoding, resizing and cropping leave it small; a recolour does not.
 */
function colourDifference(a: ImageSignals, winA: number[], b: ImageSignals, winB: number[]): number {
  if (!a.colourThumb || !b.colourThumb) return 0;
  return colourBufferDifference(Buffer.from(a.colourThumb, "base64"), winA, Buffer.from(b.colourThumb, "base64"), winB);
}

function colourBufferDifference(ca: Uint8Array, winA: number[], cb: Uint8Array, winB: number[]): number {
  const cells = 6;
  const cell = (t: Uint8Array, w: number[], gx: number, gy: number) => {
    const x0 = (w[0] + ((w[2] - w[0]) * gx) / cells) * COLOUR, x1 = (w[0] + ((w[2] - w[0]) * (gx + 1)) / cells) * COLOUR;
    const y0 = (w[1] + ((w[3] - w[1]) * gy) / cells) * COLOUR, y1 = (w[1] + ((w[3] - w[1]) * (gy + 1)) / cells) * COLOUR;
    const acc = [0, 0, 0];
    let n = 0;
    for (let y = Math.max(0, Math.round(y0)); y < Math.min(COLOUR, Math.max(Math.round(y0) + 1, Math.round(y1))); y++)
      for (let x = Math.max(0, Math.round(x0)); x < Math.min(COLOUR, Math.max(Math.round(x0) + 1, Math.round(x1))); x++) {
        const i = (y * COLOUR + x) * 3;
        acc[0] += t[i];
        acc[1] += t[i + 1];
        acc[2] += t[i + 2];
        n++;
      }
    return acc.map((v) => v / Math.max(1, n));
  };
  const diffs: number[] = [];
  for (let gy = 0; gy < cells; gy++)
    for (let gx = 0; gx < cells; gx++) {
      const p = cell(ca, winA, gx, gy), q = cell(cb, winB, gx, gy);
      diffs.push(Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]));
    }
  diffs.sort((x, y) => x - y);
  return diffs.reduce((n, v) => n + v, 0) / diffs.length;
}

/**
 * Share of one picture's palette in colours the other hardly has (either direction, the larger), with neighbouring
 * colour bins counted as present: a recolour adds new colours; re-encoding, resizing, cropping or a small turn do not.
 */
export function colourNovelty(a: ImageSignals, b: ImageSignals): number {
  if (!a.palette || !b.palette) return 0;
  const pa = new Uint16Array(new Uint8Array(Buffer.from(a.palette, "base64")).buffer.slice(0));
  const pb = new Uint16Array(new Uint8Array(Buffer.from(b.palette, "base64")).buffer.slice(0));
  const near = (p: Uint16Array, i: number) => {
    const r = i >> 8, g = (i >> 4) & 15, bl = i & 15;
    let sum = 0;
    for (let dr = -1; dr <= 1; dr++) for (let dg = -1; dg <= 1; dg++) for (let db = -1; db <= 1; db++) {
      const rr = r + dr, gg = g + dg, bb = bl + db;
      if (rr >= 0 && rr < 16 && gg >= 0 && gg < 16 && bb >= 0 && bb < 16) sum += p[(rr << 8) | (gg << 4) | bb];
    }
    return sum;
  };
  const novel = (p: Uint16Array, q: Uint16Array) => {
    let n = 0;
    for (let i = 0; i < 4096; i++) if (p[i]) n += Math.max(0, p[i] - 2 * near(q, i));
    return n / 65535;
  };
  return Math.max(novel(pa, pb), novel(pb, pa));
}

function zscores(v: number[]): number[] {
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length) || 1;
  return v.map((x) => (x - m) / sd);
}

const hamming = (a: boolean[], b: boolean[]) => a.reduce((n, v, i) => n + (v !== b[i] ? 1 : 0), 0);

export interface SignalComparison {
  exactBytes: boolean;
  exactPixels: boolean;
  /** Smallest 64-bit dHash distance over the alignments tried (0–64). */
  dhashDistance: number;
  /** Correlation of 16×16 greyscale grids at that alignment (−1…1). */
  correlation: number;
  /** Correlation of 32×32 grids at that alignment: sensitive to small structural differences (a leg, an arm). */
  fineCorrelation: number;
  /** Largest difference of one 16×16 cell after normalising both images (a local change shows here). */
  maxCellDifference: number;
  /** Which image was cropped and by how much (fractions of its content box). */
  alignment: { cropped: "first" | "second" | "neither"; window: number[] };
  /** Mean colour difference over the aligned windows (sRGB units): a recolour moves it, a re-encode or crop barely. */
  colourDistance: number;
  /** Share of either picture's palette in colours the other hardly has (0–1): a recoloured product or part adds new colours. */
  colourNovelty: number;
  /**
   * Degrees one picture had to be turned to line up with the other (0: none). A small rotation is searched only for
   * pictures that already look alike, and its measurements replace the unrotated ones when they fit better.
   */
  rotation: number;
}

const STEPS = [0, 0.04, 0.08, 0.12];
const decodeThumb = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));
const clamp01 = (v: number) => Math.max(0, Math.min(0.2, v));

/** The comparison without the rotation search (exported for calibration). */
export function compareUnrotated(a: ImageSignals, b: ImageSignals): SignalComparison {
  const exactBytes = a.sha256 === b.sha256;
  const exactPixels = exactBytes || a.pixelSha256 === b.pixelSha256;
  const sa = summedArea(decodeThumb(a.thumb));
  const sb = summedArea(decodeThumb(b.thumb));
  const full = [0, 0, 1, 1];
  const target = { first: { d: dhashBits(sa, full), g: grid(sa, full, 32, 32) }, second: { d: dhashBits(sb, full), g: grid(sb, full, 32, 32) } };
  type Cand = { cropped: "first" | "second" | "neither"; crop: number[]; d: number; f: number };
  const score = (cropped: Cand["cropped"], crop: number[]): Cand => {
    // "second" cropped means: a window of the first image matches the whole second image.
    const [big, small] = cropped === "first" ? [sb, target.first] : [sa, target.second];
    const win = [crop[0], crop[1], 1 - crop[2], 1 - crop[3]];
    return { cropped, crop, d: hamming(dhashBits(big, win), small.d), f: ncc(grid(big, win, 32, 32), small.g) };
  };
  // 1. Coarse search over crops of up to 12% per side, in either direction.
  let best = score("neither", [0, 0, 0, 0]);
  const better = (x: Cand, y: Cand) => x.f > y.f + 1e-9 || (Math.abs(x.f - y.f) <= 1e-9 && x.d < y.d);
  for (const dir of ["second", "first"] as const)
    for (const l of STEPS) for (const t of STEPS) for (const r of STEPS) for (const bo of STEPS) {
      if (l + t + r + bo === 0) continue;
      const c = score(dir, [l, t, r, bo]);
      if (better(c, best)) best = c;
    }
  // 2. Refine each side of the best crop in small steps (sub-pixel crops line up much better).
  if (best.cropped !== "neither") {
    for (const step of [0.02, 0.01, 0.005, 0.0025]) {
      for (let round = 0; round < 2; round++) {
        for (let side = 0; side < 4; side++) {
          for (const delta of [-step, step]) {
            const crop = best.crop.slice();
            crop[side] = clamp01(crop[side] + delta);
            const c = score(best.cropped, crop);
            if (better(c, best)) best = c;
          }
        }
      }
    }
  }
  // 3. Measurements at the chosen alignment.
  const [bigSat, smallSat] = best.cropped === "first" ? [sb, sa] : [sa, sb];
  const win = [best.crop[0], best.crop[1], 1 - best.crop[2], 1 - best.crop[3]];
  const za = zscores(grid(bigSat, win, 16, 16));
  const zb = zscores(grid(smallSat, full, 16, 16));
  const maxCell = za.reduce((m, v, i) => Math.max(m, Math.abs(v - zb[i])), 0);
  return {
    exactBytes,
    exactPixels,
    dhashDistance: best.d,
    correlation: Number(ncc(grid(bigSat, win, 16, 16), grid(smallSat, full, 16, 16)).toFixed(4)),
    fineCorrelation: Number(best.f.toFixed(4)),
    maxCellDifference: Number(maxCell.toFixed(3)),
    alignment: { cropped: best.cropped, window: win.map((v) => Number(v.toFixed(4))) },
    colourDistance: Number((best.cropped === "first" ? colourDifference(b, win, a, full) : colourDifference(a, win, b, full)).toFixed(1)),
    colourNovelty: Number(colourNovelty(a, b).toFixed(4)),
    rotation: 0,
  };
}

// ---------------------------------------------------------------- small rotations

/** Bilinear rotation of a thumbnail about its centre (degrees, counter-clockwise); outside the source: the mean level. */
function rotateThumb(t: Uint8Array, deg: number): Uint8Array {
  const out = new Uint8Array(THUMB * THUMB);
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const c = (THUMB - 1) / 2;
  let mean = 0;
  for (const v of t) mean += v;
  mean /= t.length;
  for (let y = 0; y < THUMB; y++)
    for (let x = 0; x < THUMB; x++) {
      // Source position of this output pixel (inverse rotation).
      const sx = cos * (x - c) + sin * (y - c) + c;
      const sy = -sin * (x - c) + cos * (y - c) + c;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      if (x0 < 0 || y0 < 0 || x0 >= THUMB - 1 || y0 >= THUMB - 1) {
        out[y * THUMB + x] = mean;
        continue;
      }
      const fx = sx - x0, fy = sy - y0;
      const p = (xx: number, yy: number) => t[yy * THUMB + xx];
      out[y * THUMB + x] = Math.round(p(x0, y0) * (1 - fx) * (1 - fy) + p(x0 + 1, y0) * fx * (1 - fy) + p(x0, y0 + 1) * (1 - fx) * fy + p(x0 + 1, y0 + 1) * fx * fy);
    }
  return out;
}

/** The colour thumbnail turned like rotateThumb (each channel; outside the source: that channel's mean). */
function rotateColour(t: Uint8Array, deg: number): Uint8Array {
  const out = new Uint8Array(COLOUR * COLOUR * 3);
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const c = (COLOUR - 1) / 2;
  const mean = [0, 1, 2].map((ch) => {
    let m = 0;
    for (let i = ch; i < t.length; i += 3) m += t[i];
    return m / (COLOUR * COLOUR);
  });
  for (let y = 0; y < COLOUR; y++)
    for (let x = 0; x < COLOUR; x++) {
      const sx = cos * (x - c) + sin * (y - c) + c;
      const sy = -sin * (x - c) + cos * (y - c) + c;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      for (let ch = 0; ch < 3; ch++) {
        if (x0 < 0 || y0 < 0 || x0 >= COLOUR - 1 || y0 >= COLOUR - 1) {
          out[(y * COLOUR + x) * 3 + ch] = mean[ch];
          continue;
        }
        const fx = sx - x0, fy = sy - y0;
        const p = (xx: number, yy: number) => t[(yy * COLOUR + xx) * 3 + ch];
        out[(y * COLOUR + x) * 3 + ch] = Math.round(p(x0, y0) * (1 - fx) * (1 - fy) + p(x0 + 1, y0) * fx * (1 - fy) + p(x0, y0 + 1) * (1 - fx) * fy + p(x0 + 1, y0 + 1) * fx * fy);
      }
    }
  return out;
}

const ROTATION_ANGLES = [-6, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5, 6];
const ROTATION_CROPS = [0, 0.05, 0.1, 0.15, 0.2];

/**
 * The best match of one picture turned by up to ±6° against windows of the other, in either direction. The turned
 * picture's corners (outside its source) are left out by comparing only its inner part.
 */
function rotatedMatch(a: ImageSignals, b: ImageSignals): { deg: number; f: number; c: number; m: number; window: number[]; colour: number } | null {
  const ta = decodeThumb(a.thumb), tb = decodeThumb(b.thumb);
  let best: { deg: number; applied: number; f: number; c: number; m: number; window: number[]; big: Sat; small: Sat; inner: number[] } | null = null;
  const tryAngle = (deg: number, turned: Uint8Array, bigSat: Sat, sign: number) => {
    const rs = summedArea(rotateThumb(turned, deg));
    const margin = Math.abs(Math.sin((deg * Math.PI) / 180)) + 0.015;
    const inner = [margin, margin, 1 - margin, 1 - margin];
    const g16 = grid(rs, inner, 16, 16), g32 = grid(rs, inner, 32, 32);
    let local = { crop: [0, 0, 0, 0], c: -2 };
    for (const l of ROTATION_CROPS) for (const t of ROTATION_CROPS) for (const r of ROTATION_CROPS) for (const bo of ROTATION_CROPS) {
      const c = ncc(grid(bigSat, [l, t, 1 - r, 1 - bo], 16, 16), g16);
      if (c > local.c) local = { crop: [l, t, r, bo], c };
    }
    let crop = local.crop;
    let f = ncc(grid(bigSat, [crop[0], crop[1], 1 - crop[2], 1 - crop[3]], 32, 32), g32);
    for (const step of [0.025, 0.0125, 0.006, 0.003]) {
      for (let side = 0; side < 4; side++) {
        for (const delta of [-step, step]) {
          const next = crop.slice();
          next[side] = Math.max(0, Math.min(0.3, next[side] + delta));
          const nf = ncc(grid(bigSat, [next[0], next[1], 1 - next[2], 1 - next[3]], 32, 32), g32);
          if (nf > f) {
            f = nf;
            crop = next;
          }
        }
      }
    }
    const window = [crop[0], crop[1], 1 - crop[2], 1 - crop[3]];
    if (!best || f > best.f) best = { deg: deg * sign, applied: deg, f, c: 0, m: 0, window, big: bigSat, small: rs, inner };
  };
  const sa = summedArea(ta), sb = summedArea(tb);
  for (const deg of ROTATION_ANGLES) {
    tryAngle(deg, tb, sa, -1); // turn the second back by deg
    tryAngle(deg, ta, sb, 1); // or the first
  }
  if (!best) return null;
  // Refine the angle around the best one, in the same direction, in sub-degree steps.
  const turnSecond = (best as { big: Sat }).big === sa;
  const coarseAngle = (best as { applied: number }).applied;
  for (const delta of [-0.75, -0.5, -0.25, 0.25, 0.5, 0.75]) {
    if (turnSecond) tryAngle(coarseAngle + delta, tb, sa, -1);
    else tryAngle(coarseAngle + delta, ta, sb, 1);
  }
  const b0 = best as { deg: number; f: number; window: number[]; big: Sat; small: Sat; inner: number[] };
  const za = zscores(grid(b0.big, b0.window, 16, 16));
  const zb = zscores(grid(b0.small, b0.inner, 16, 16));
  const bigSig = b0.big === sa ? a : b, smallSig = b0.big === sa ? b : a;
  // Colour over the same alignment: the turned picture's colour thumbnail is turned the same way.
  const applied = (best as { applied: number }).applied;
  const colour =
    bigSig.colourThumb && smallSig.colourThumb
      ? colourBufferDifference(Buffer.from(bigSig.colourThumb, "base64"), b0.window, rotateColour(new Uint8Array(Buffer.from(smallSig.colourThumb, "base64")), applied), b0.inner)
      : 0;
  return {
    colour,
    deg: b0.deg,
    f: b0.f,
    c: ncc(grid(b0.big, b0.window, 16, 16), grid(b0.small, b0.inner, 16, 16)),
    m: za.reduce((m, v, i) => Math.max(m, Math.abs(v - zb[i])), 0),
    window: b0.window,
  };
}

/** Look-alikes this close without turning are worth the (slower) search for a small turn; every real 1–3° turn measured ≥ 0.868. */
export const ROTATION_SEARCH_MIN_CORRELATION = 0.85;

export function compareSignals(a: ImageSignals, b: ImageSignals, straightResult?: SignalComparison): SignalComparison {
  const straight = straightResult ?? compareUnrotated(a, b);
  const r = relation(straight);
  if (r !== "similar" || straight.correlation < ROTATION_SEARCH_MIN_CORRELATION) return straight;
  // Look-alikes only: is one a slightly turned copy of the other?
  const rot = rotatedMatch(a, b);
  if (!rot || rot.f <= straight.fineCorrelation) return straight;
  return {
    ...straight,
    correlation: Number(rot.c.toFixed(4)),
    fineCorrelation: Number(rot.f.toFixed(4)),
    maxCellDifference: Number(rot.m.toFixed(3)),
    colourDistance: Number(rot.colour.toFixed(1)),
    alignment: { cropped: "neither", window: rot.window.map((v) => Number(v.toFixed(4))) },
    rotation: rot.deg,
  };
}

/**
 * Same picture: re-encoded (JPEG, WebP), resized, margins changed or cropped by up to about 12% per side, after a
 * crop-alignment search. Calibrated on the 12 saved real photos (Ettrick, the coffee tables, the evaluation set):
 * every such variant measured fine correlation ≥ 0.98, largest local difference ≤ 0.73 and colour difference ≤ 6.9.
 * Negative controls: a drawn chair changed only in structure (arms added, a leg removed, another back) measured fine
 * correlation ≤ 0.96 and local difference ≥ 1.49; a real photo with part of the furniture painted out, local
 * difference ≥ 1.55; a recolour (hue +40°, desaturated, darkened), colour difference ≥ 11.3; a product or a part of
 * it recoloured (a seat, a whole table), palette novelty ≥ 0.043 against ≤ 0.028 for every variant above (the
 * largest: a 12% crop). Subtle hue
 * shifts (about 20°) of near-neutral colours are not told apart. The difference hash is
 * recorded as evidence but does not decide (it is unstable on low-contrast pictures).
 */
export const SAME_PICTURE = { minCorrelation: 0.97, minFineCorrelation: 0.98, maxCellDifference: 1.0, maxColourShift: 9, maxColourNovelty: 0.035 };
/**
 * Same picture turned by a few degrees (and possibly cropped or re-encoded). The turned thumbnail is resampled, so
 * the measurements are a little looser; they apply only when a turn of at least half a degree was found. Every 1–3°
 * turn of the 12 real photos (with crops, JPEG and WebP) measured fine correlation ≥ 0.967 and colour difference
 * ≤ 16.1, and all but one local difference ≤ 1.28 (one WebP copy, 1.36, stays a look-alike); turned structural
 * look-alikes measured local difference ≥ 1.72.
 */
export const SAME_PICTURE_TURNED = { minDegrees: 0.5, minCorrelation: 0.975, minFineCorrelation: 0.965, maxCellDifference: 1.3, maxColourShift: 18, maxColourNovelty: 0.035 };
/** Close enough to look for more evidence before deciding; never enough to merge on its own. */
export const SIMILAR_PICTURE = { minCorrelation: 0.6 };

export type PictureRelation = "identical" | "same_picture" | "similar" | "different";
export function relation(c: SignalComparison): PictureRelation {
  if (c.exactBytes || c.exactPixels) return "identical";
  const t = Math.abs(c.rotation) >= SAME_PICTURE_TURNED.minDegrees ? SAME_PICTURE_TURNED : SAME_PICTURE;
  const colourOk = !(c.colourDistance > t.maxColourShift) && !(c.colourNovelty > t.maxColourNovelty);
  if (colourOk && c.correlation >= t.minCorrelation && c.fineCorrelation >= t.minFineCorrelation && c.maxCellDifference <= t.maxCellDifference) return "same_picture";
  if (c.correlation >= SIMILAR_PICTURE.minCorrelation) return "similar";
  return "different";
}
