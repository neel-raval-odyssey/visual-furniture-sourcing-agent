import { inflateSync, constants as zc } from "node:zlib";
import sharp from "sharp";

/**
 * Extracts the product photographs embedded in a PDF catalogue, page by page,
 * with where each one is placed on its page. Deterministic and local: no
 * rendering, no network, no scripts. Supported: classic and compressed
 * (object-stream) PDFs; JPEG images (DCTDecode) and 8-bit Flate/raw images in
 * Gray, RGB, CMYK, ICC-based and Indexed colour, with or without PNG
 * predictors. Anything else (JPEG 2000, fax and JBIG2 images, vector-only
 * drawings, encrypted files) is reported, never guessed.
 */

export interface PdfImagePlacement {
  page: number; // 1-based
  /** Position on the page as fractions of its width and height, origin top-left. */
  region: { x: number; y: number; width: number; height: number };
  objectId: string; // "12 0"
  width: number;
  height: number;
  /** PNG or JPEG bytes ready for the image pipeline. */
  bytes: Uint8Array;
  encoding: "jpeg" | "png";
}

export interface PdfPageReport {
  page: number;
  size: { width: number; height: number } | null;
  images: number;
  problems: string[];
  /** One picture covers most of the page: a scanned page or a composite photo (its products are not separated). */
  fullPagePicture: boolean;
  /** No picture, but many vector drawing operations: a drawing, which is not read. */
  vectorDrawing: boolean;
}

export interface PdfExtraction {
  pages: number;
  images: PdfImagePlacement[];
  pageReports: PdfPageReport[];
  problems: string[];
}

export class PdfRejected extends Error {
  constructor(
    readonly code: "not_pdf" | "encrypted" | "unreadable" | "too_many_pages",
    message: string,
  ) {
    super(message);
  }
}

export const PDF_LIMITS = { maxPages: 300, maxImages: 1000, maxStreamBytes: 60 * 1024 * 1024 };

// ---------------------------------------------------------------- values

class Ref {
  constructor(
    readonly num: number,
    readonly gen: number,
  ) {}
  get key() {
    return `${this.num} ${this.gen}`;
  }
}
class Name {
  constructor(readonly name: string) {}
}
class Str {
  constructor(readonly bytes: Buffer) {}
}
class Op {
  constructor(readonly op: string) {}
}
type Val = number | boolean | null | Name | Str | Ref | Val[] | Dict | Op;
type Dict = Map<string, Val>;
interface PdfObject {
  value: Val;
  stream: Buffer | null;
}

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

class Lexer {
  pos: number;
  constructor(
    readonly buf: Buffer,
    start = 0,
    readonly end = buf.length,
  ) {
    this.pos = start;
  }
  skip() {
    for (;;) {
      while (this.pos < this.end && WS.has(this.buf[this.pos])) this.pos++;
      if (this.buf[this.pos] === 0x25) {
        while (this.pos < this.end && this.buf[this.pos] !== 0x0a && this.buf[this.pos] !== 0x0d) this.pos++;
      } else return;
    }
  }
  regular(): string {
    const s = this.pos;
    while (this.pos < this.end && !WS.has(this.buf[this.pos]) && !DELIM.has(this.buf[this.pos])) this.pos++;
    return this.buf.toString("latin1", s, this.pos);
  }
  /** One value; keywords other than true/false/null come back as Op. Null at the end. */
  next(): Val | undefined {
    this.skip();
    if (this.pos >= this.end) return undefined;
    const c = this.buf[this.pos];
    if (c === 0x3c && this.buf[this.pos + 1] === 0x3c) {
      this.pos += 2;
      const d: Dict = new Map();
      for (;;) {
        this.skip();
        if (this.pos >= this.end) return d;
        if (this.buf[this.pos] === 0x3e && this.buf[this.pos + 1] === 0x3e) {
          this.pos += 2;
          return d;
        }
        const k = this.next();
        if (!(k instanceof Name)) {
          if (k === undefined) return d;
          continue;
        }
        const v = this.next();
        if (v === undefined) return d;
        d.set(k.name, v);
      }
    }
    if (c === 0x5b) {
      this.pos++;
      const a: Val[] = [];
      for (;;) {
        this.skip();
        if (this.pos >= this.end) return a;
        if (this.buf[this.pos] === 0x5d) {
          this.pos++;
          return a;
        }
        const v = this.next();
        if (v === undefined) return a;
        a.push(v);
      }
    }
    if (c === 0x2f) {
      this.pos++;
      return new Name(this.regular().replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))));
    }
    if (c === 0x28) return new Str(this.literal());
    if (c === 0x3c) {
      this.pos++;
      const s = this.pos;
      while (this.pos < this.end && this.buf[this.pos] !== 0x3e) this.pos++;
      const hex = this.buf.toString("latin1", s, this.pos).replace(/\s+/g, "");
      this.pos++;
      return new Str(Buffer.from(hex.length % 2 ? `${hex}0` : hex, "hex"));
    }
    if (c === 0x5d || c === 0x3e || c === 0x29 || c === 0x7b || c === 0x7d) {
      this.pos++;
      return new Op(String.fromCharCode(c));
    }
    const word = this.regular();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      const n = Number(word);
      // "num gen R" is a reference.
      if (/^\d+$/.test(word)) {
        const save = this.pos;
        this.skip();
        const gen = this.regular();
        this.skip();
        if (/^\d+$/.test(gen) && this.buf[this.pos] === 0x52 && (this.pos + 1 >= this.end || WS.has(this.buf[this.pos + 1]) || DELIM.has(this.buf[this.pos + 1]))) {
          this.pos++;
          return new Ref(n, Number(gen));
        }
        this.pos = save;
      }
      return n;
    }
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    if (word === "") {
      this.pos++;
      return new Op("?");
    }
    return new Op(word);
  }
  literal(): Buffer {
    this.pos++;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < this.end) {
      const c = this.buf[this.pos++];
      if (c === 0x5c) {
        const n = this.buf[this.pos++];
        const map: Record<number, number> = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c };
        if (n in map) out.push(map[n]);
        else if (n >= 0x30 && n <= 0x37) {
          let v = n - 0x30;
          for (let k = 0; k < 2 && this.buf[this.pos] >= 0x30 && this.buf[this.pos] <= 0x37; k++) v = v * 8 + (this.buf[this.pos++] - 0x30);
          out.push(v & 0xff);
        } else if (n === 0x0d && this.buf[this.pos] === 0x0a) this.pos++;
        else if (n !== 0x0a && n !== 0x0d) out.push(n);
        continue;
      }
      if (c === 0x28) depth++;
      if (c === 0x29 && --depth === 0) break;
      out.push(c);
    }
    return Buffer.from(out);
  }
}

// ---------------------------------------------------------------- document

const num = (v: Val | undefined): number | null => (typeof v === "number" ? v : null);
const nameOf = (v: Val | undefined): string | null => (v instanceof Name ? v.name : null);
const isDict = (v: Val | undefined): v is Dict => v instanceof Map;

class PdfDoc {
  objects = new Map<string, PdfObject>();
  trailers: Dict[] = [];
  problems: string[] = [];

  constructor(readonly buf: Buffer) {
    const text = buf.toString("latin1");
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const lex = new Lexer(buf, m.index + m[0].length);
      const value = lex.next();
      if (value === undefined) break;
      lex.skip();
      let stream: Buffer | null = null;
      if (text.startsWith("stream", lex.pos)) {
        let start = lex.pos + 6;
        if (buf[start] === 0x0d) start++;
        if (buf[start] === 0x0a) start++;
        const declared = isDict(value) ? num(value.get("Length")) : null;
        let end = -1;
        if (declared !== null && declared >= 0 && /^\s*endstream/.test(text.slice(start + declared, start + declared + 20))) end = start + declared;
        else {
          end = text.indexOf("endstream", start);
          if (end < 0) end = buf.length;
          // Drop the end-of-line before "endstream".
          if (buf[end - 1] === 0x0a) end--;
          if (buf[end - 1] === 0x0d) end--;
        }
        if (end - start > PDF_LIMITS.maxStreamBytes) this.problems.push(`object ${m[1]} ${m[2]}: stream larger than the limit, skipped`);
        else stream = buf.subarray(start, end);
        const after = text.indexOf("endstream", end);
        re.lastIndex = after < 0 ? buf.length : after + 9;
      } else re.lastIndex = Math.max(re.lastIndex, lex.pos);
      this.objects.set(`${m[1]} ${m[2]}`, { value, stream });
    }
    for (const tm of text.matchAll(/trailer\s*<</g)) {
      const t = new Lexer(buf, tm.index! + tm[0].length - 2).next();
      if (isDict(t)) this.trailers.push(t);
    }
    // Compressed objects (PDF 1.5 object streams).
    for (const [key, o] of [...this.objects]) {
      if (!isDict(o.value)) continue;
      if (nameOf(o.value.get("Type")) === "XRef") this.trailers.push(o.value);
      if (nameOf(o.value.get("Type")) !== "ObjStm" || !o.stream) continue;
      const data = this.decodeStream(o.value, o.stream, `object stream ${key}`);
      if (!data) continue;
      const n = num(o.value.get("N")) ?? 0;
      const first = num(o.value.get("First")) ?? 0;
      const head = new Lexer(data, 0, first);
      const pairs: [number, number][] = [];
      for (let i = 0; i < n; i++) {
        const a = head.next();
        const b = head.next();
        if (typeof a !== "number" || typeof b !== "number") break;
        pairs.push([a, b]);
      }
      for (const [objNum, off] of pairs) {
        const key2 = `${objNum} 0`;
        if (this.objects.has(key2)) continue; // a direct object of the same number is newer
        const v = new Lexer(data, first + off).next();
        if (v !== undefined) this.objects.set(key2, { value: v, stream: null });
      }
    }
  }

  get encrypted() {
    return this.trailers.some((t) => t.has("Encrypt"));
  }

  resolve(v: Val | undefined, depth = 0): Val | undefined {
    if (v instanceof Ref && depth < 16) return this.resolve(this.objects.get(v.key)?.value, depth + 1);
    return v;
  }
  dict(v: Val | undefined): Dict | null {
    const r = this.resolve(v);
    return isDict(r) ? r : null;
  }
  object(v: Val | undefined): PdfObject | null {
    return v instanceof Ref ? this.objects.get(v.key) ?? null : null;
  }

  /** Applies the stream's filters except a final image codec (DCT stays as JPEG bytes). */
  decodeStream(dict: Dict, raw: Buffer, what: string): Buffer | null {
    const filters = this.filters(dict);
    let data = raw;
    for (const f of filters) {
      if (f === "FlateDecode" || f === "Fl") {
        try {
          data = inflateSync(data);
        } catch {
          try {
            data = inflateSync(data, { finishFlush: zc.Z_SYNC_FLUSH });
            this.problems.push(`${what}: damaged compressed data, partly recovered`);
          } catch {
            this.problems.push(`${what}: compressed data cannot be read`);
            return null;
          }
        }
      } else if (f === "DCTDecode" || f === "DCT") return data;
      else if (f === "ASCIIHexDecode" || f === "AHx") data = asciiHex(data);
      else if (f === "ASCII85Decode" || f === "A85") data = ascii85(data);
      else {
        this.problems.push(`${what}: ${f} is not supported`);
        return null;
      }
    }
    return data;
  }

  filters(dict: Dict): string[] {
    const f = this.resolve(dict.get("Filter"));
    if (f instanceof Name) return [f.name];
    if (Array.isArray(f)) return f.map((x) => nameOf(this.resolve(x)) ?? "?");
    return [];
  }
}

// ---------------------------------------------------------------- pages and placements

type Matrix = [number, number, number, number, number, number];
const mul = (m: Matrix, n: Matrix): Matrix => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];

type Placement = { kind: "xobject"; ref: Ref; ctm: Matrix } | { kind: "inline"; id: string; dict: Dict; data: Buffer; ctm: Matrix };

/** Operators that draw vector paths: a page full of them and without pictures is a drawing, not a photograph. */
const PATH_OPS = new Set(["re", "l", "c", "v", "y", "f", "F", "f*", "B", "B*", "b", "b*", "S", "s"]);
interface ContentStats {
  pathOps: number;
  inlineImages: number;
}

function pageList(doc: PdfDoc): { dict: Dict; resources: Dict | null; mediaBox: number[] | null; rotate: number }[] {
  const catalogs = [...doc.objects.values()].map((o) => o.value).filter((v): v is Dict => isDict(v) && nameOf(v.get("Type")) === "Catalog");
  const root = catalogs.at(-1);
  const out: { dict: Dict; resources: Dict | null; mediaBox: number[] | null; rotate: number }[] = [];
  const seen = new Set<Dict>();
  const walk = (node: Dict | null, resources: Dict | null, mediaBox: number[] | null, depth: number, rotate = 0) => {
    if (!node || seen.has(node) || depth > 32 || out.length > PDF_LIMITS.maxPages) return;
    seen.add(node);
    const res = doc.dict(node.get("Resources")) ?? resources;
    const mb = doc.resolve(node.get("MediaBox"));
    const box = Array.isArray(mb) && mb.length === 4 && mb.every((x) => typeof doc.resolve(x) === "number") ? mb.map((x) => doc.resolve(x) as number) : mediaBox;
    const type = nameOf(node.get("Type"));
    const rot = typeof doc.resolve(node.get("Rotate")) === "number" ? (doc.resolve(node.get("Rotate")) as number) : rotate;
    if (type === "Page" || (!type && !node.has("Kids"))) out.push({ dict: node, resources: res, mediaBox: box, rotate: rot });
    else {
      const kids = doc.resolve(node.get("Kids"));
      if (Array.isArray(kids)) for (const k of kids) walk(doc.dict(k), res, box, depth + 1, rot);
    }
  };
  walk(root ? doc.dict(root.get("Pages")) : null, null, null, 0);
  if (!out.length) {
    // No usable page tree: fall back to every page object in file order.
    for (const v of doc.objects.values()) if (isDict(v.value) && nameOf(v.value.get("Type")) === "Page") out.push({ dict: v.value, resources: doc.dict(v.value.get("Resources")), mediaBox: null, rotate: 0 });
  }
  return out;
}

function contentOf(doc: PdfDoc, contents: Val | undefined, what: string): Buffer {
  const parts: Buffer[] = [];
  const items = Array.isArray(doc.resolve(contents)) ? (doc.resolve(contents) as Val[]) : [contents];
  for (const c of items) {
    const o = doc.object(c);
    if (!o?.stream || !isDict(o.value)) continue;
    const d = doc.decodeStream(o.value, o.stream, what);
    if (d) parts.push(d, Buffer.from("\n"));
  }
  return Buffer.concat(parts);
}

/** Image XObjects drawn by a content stream, with the transformation they are drawn with. */
function placements(doc: PdfDoc, content: Buffer, resources: Dict | null, base: Matrix, depth: number, what: string, stats: ContentStats = { pathOps: 0, inlineImages: 0 }): Placement[] {
  const out: Placement[] = [];
  const xobjects = resources ? doc.dict(resources.get("XObject")) : null;
  const lex = new Lexer(content);
  const stack: Matrix[] = [];
  let ctm = base;
  let operands: Val[] = [];
  for (let guard = 0; guard < 2_000_000; guard++) {
    const t = lex.next();
    if (t === undefined) break;
    if (!(t instanceof Op)) {
      operands.push(t);
      continue;
    }
    switch (t.op) {
      case "q":
        stack.push(ctm);
        break;
      case "Q":
        ctm = stack.pop() ?? base;
        break;
      case "cm":
        if (operands.length >= 6 && operands.slice(-6).every((x) => typeof x === "number")) ctm = mul(operands.slice(-6) as Matrix, ctm);
        break;
      case "Do": {
        const name = nameOf(operands.at(-1));
        const ref = name && xobjects ? xobjects.get(name) : undefined;
        const o = doc.object(ref);
        if (ref instanceof Ref && o && isDict(o.value)) {
          const sub = nameOf(o.value.get("Subtype"));
          if (sub === "Image") out.push({ kind: "xobject", ref, ctm });
          else if (sub === "Form" && depth < 4 && o.stream) {
            const m = doc.resolve(o.value.get("Matrix"));
            const fm: Matrix = Array.isArray(m) && m.length === 6 && m.every((x) => typeof x === "number") ? (m as Matrix) : [1, 0, 0, 1, 0, 0];
            const data = doc.decodeStream(o.value, o.stream, `${what}, form ${ref.key}`);
            if (data) out.push(...placements(doc, data, doc.dict(o.value.get("Resources")) ?? resources, mul(fm, ctm), depth + 1, what, stats));
          }
        }
        break;
      }
      case "BI": {
        // An inline image: its abbreviated dictionary up to ID, then its data up to EI.
        const dict: Dict = new Map();
        for (;;) {
          const k = lex.next();
          if (k === undefined || (k instanceof Op && k.op === "ID")) break;
          if (k instanceof Name) {
            const v = lex.next();
            if (v !== undefined) dict.set(k.name, v);
          }
        }
        let start = lex.pos;
        if (WS.has(content[start])) start++;
        let end = start;
        for (;;) {
          end = content.indexOf("EI", end);
          if (end < 0) break;
          if (WS.has(content[end - 1]) && (end + 2 >= content.length || WS.has(content[end + 2]))) break;
          end += 2;
        }
        const stop = end < 0 ? content.length : end;
        stats.inlineImages++;
        out.push({ kind: "inline", id: `inline ${stats.inlineImages}`, dict: expandInline(dict), data: content.subarray(start, Math.max(start, stop - 1)), ctm });
        lex.pos = end < 0 ? content.length : end + 2;
        break;
      }
      default:
        if (PATH_OPS.has(t.op)) stats.pathOps++;
    }
    operands = [];
  }
  return out;
}

const INLINE_KEYS: Record<string, string> = { W: "Width", H: "Height", CS: "ColorSpace", BPC: "BitsPerComponent", F: "Filter", DP: "DecodeParms", D: "Decode", IM: "ImageMask", I: "Interpolate" };
const INLINE_NAMES: Record<string, string> = { G: "DeviceGray", RGB: "DeviceRGB", CMYK: "DeviceCMYK", I: "Indexed", AHx: "ASCIIHexDecode", A85: "ASCII85Decode", LZW: "LZWDecode", Fl: "FlateDecode", RL: "RunLengthDecode", CCF: "CCITTFaxDecode", DCT: "DCTDecode" };
function expandInline(d: Dict): Dict {
  const out: Dict = new Map();
  const name = (v: Val): Val => (v instanceof Name && INLINE_NAMES[v.name] ? new Name(INLINE_NAMES[v.name]) : Array.isArray(v) ? v.map(name) : v);
  for (const [k, v] of d) out.set(INLINE_KEYS[k] ?? k, k === "CS" || k === "F" || k === "ColorSpace" || k === "Filter" ? name(v) : v);
  return out;
}

function asciiHex(b: Buffer): Buffer {
  const hex = b.toString("latin1").replace(/>.*$/s, "").replace(/[^0-9a-fA-F]/g, "");
  return Buffer.from(hex.length % 2 ? `${hex}0` : hex, "hex");
}
function ascii85(b: Buffer): Buffer {
  const t = b.toString("latin1").replace(/^<~/, "").replace(/~>.*$/s, "").replace(/\s+/g, "");
  const out: number[] = [];
  let group: number[] = [];
  for (const ch of t) {
    if (ch === "z" && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) {
      let v = 0;
      for (const g of group) v = v * 85 + g;
      out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
      group = [];
    }
  }
  if (group.length > 1) {
    const n = group.length;
    while (group.length < 5) group.push(84);
    let v = 0;
    for (const g of group) v = v * 85 + g;
    out.push(...[(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].slice(0, n - 1));
  }
  return Buffer.from(out);
}

// ---------------------------------------------------------------- image decoding

function colourInfo(doc: PdfDoc, cs: Val | undefined): { channels: 1 | 3 | 4; palette: Buffer | null; paletteChannels: 1 | 3 | 4 } | null {
  const v = doc.resolve(cs);
  const n = nameOf(v);
  if (n === "DeviceGray" || n === "G" || n === "CalGray") return { channels: 1, palette: null, paletteChannels: 1 };
  if (n === "DeviceRGB" || n === "RGB" || n === "CalRGB") return { channels: 3, palette: null, paletteChannels: 3 };
  if (n === "DeviceCMYK" || n === "CMYK") return { channels: 4, palette: null, paletteChannels: 4 };
  if (Array.isArray(v) && v.length) {
    const kind = nameOf(doc.resolve(v[0]));
    if (kind === "ICCBased") {
      const o = doc.object(v[1]);
      const nComp = o && isDict(o.value) ? num(o.value.get("N")) : null;
      return nComp === 1 || nComp === 3 || nComp === 4 ? { channels: nComp, palette: null, paletteChannels: nComp } : null;
    }
    if (kind === "Indexed" || kind === "I") {
      const baseInfo = colourInfo(doc, v[1]);
      const lookup = doc.resolve(v[3]);
      let table: Buffer | null = lookup instanceof Str ? lookup.bytes : null;
      const lo = doc.object(v[3]);
      if (!table && lo?.stream && isDict(lo.value)) table = doc.decodeStream(lo.value, lo.stream, "palette");
      if (!baseInfo || baseInfo.palette || !table) return null;
      return { channels: 1, palette: table, paletteChannels: baseInfo.channels };
    }
    if (kind === "CalRGB" || kind === "CalGray" || kind === "Lab") return kind === "CalGray" ? { channels: 1, palette: null, paletteChannels: 1 } : kind === "CalRGB" ? { channels: 3, palette: null, paletteChannels: 3 } : null;
  }
  return null;
}

function unpredict(data: Buffer, columns: number, colors: number, bpc: number): Buffer | null {
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((columns * colors * bpc) / 8);
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = Buffer.alloc(rows * rowLen);
  for (let r = 0; r < rows; r++) {
    const f = data[r * (rowLen + 1)];
    const src = r * (rowLen + 1) + 1;
    const dst = r * rowLen;
    for (let i = 0; i < rowLen; i++) {
      const x = data[src + i];
      const a = i >= bpp ? out[dst + i - bpp] : 0;
      const b = r > 0 ? out[dst - rowLen + i] : 0;
      const c = r > 0 && i >= bpp ? out[dst - rowLen + i - bpp] : 0;
      let v: number;
      if (f === 0) v = x;
      else if (f === 1) v = x + a;
      else if (f === 2) v = x + b;
      else if (f === 3) v = x + ((a + b) >> 1);
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else return null;
      out[dst + i] = v & 0xff;
    }
  }
  return out;
}

async function decodeImage(doc: PdfDoc, d: Dict, raw: Buffer, label: string): Promise<{ bytes: Uint8Array; encoding: "jpeg" | "png"; width: number; height: number } | { problem: string }> {
  const width = num(doc.resolve(d.get("Width")));
  const height = num(doc.resolve(d.get("Height")));
  if (!width || !height) return { problem: "image size missing" };
  const filters = doc.filters(d);
  const last = filters.at(-1);
  if (d.get("ImageMask") === true) return { problem: "a mask, not a photograph" };
  if (last === "JPXDecode" || last === "CCITTFaxDecode" || last === "JBIG2Decode") return { problem: `${last} images are not supported` };
  const data = doc.decodeStream(d, raw, label);
  if (!data) return { problem: "image data cannot be read" };
  if (last === "DCTDecode" || last === "DCT") return { bytes: new Uint8Array(data), encoding: "jpeg", width, height };
  const bpc = num(doc.resolve(d.get("BitsPerComponent"))) ?? 8;
  const info = colourInfo(doc, d.get("ColorSpace"));
  if (!info) return { problem: "colour space not supported" };
  if (bpc !== 8 && bpc !== 16 && !(info.palette && (bpc === 1 || bpc === 2 || bpc === 4))) return { problem: `${bpc}-bit samples not supported` };
  let samples = data;
  const parms = doc.dict(Array.isArray(doc.resolve(d.get("DecodeParms"))) ? (doc.resolve(d.get("DecodeParms")) as Val[]).at(-1) : d.get("DecodeParms"));
  const predictor = parms ? num(parms.get("Predictor")) ?? 1 : 1;
  if (predictor >= 10) {
    const un = unpredict(data, num(parms!.get("Columns")) ?? width, num(parms!.get("Colors")) ?? info.channels, num(parms!.get("BitsPerComponent")) ?? bpc);
    if (!un) return { problem: "image row filter not supported" };
    samples = un;
  } else if (predictor !== 1) return { problem: `predictor ${predictor} not supported` };
  if (bpc === 16) {
    // 16-bit samples: the high byte of each is plenty for identity and display.
    const out = Buffer.alloc(samples.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = samples[i * 2];
    samples = out;
  }
  const decode = doc.resolve(d.get("Decode"));
  if (!info.palette && Array.isArray(decode) && decode.length >= info.channels * 2) {
    // An inverted Decode range ([1 0] for a component) flips that component.
    const flip = Array.from({ length: info.channels }, (_, c) => doc.resolve(decode[c * 2]) === 1 && doc.resolve(decode[c * 2 + 1]) === 0);
    if (flip.some(Boolean)) {
      samples = Buffer.from(samples);
      for (let i = 0; i < samples.length; i++) if (flip[i % info.channels]) samples[i] = 255 - samples[i];
    }
  }
  let channels: 1 | 3 | 4 = info.channels;
  if (info.palette) {
    const pc = info.paletteChannels;
    const rowBytes = Math.ceil((width * bpc) / 8);
    const out = Buffer.alloc(width * height * pc);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const bit = x * bpc;
        const byte = samples[y * rowBytes + (bit >> 3)] ?? 0;
        const idx = bpc === 8 ? byte : (byte >> (8 - bpc - (bit & 7))) & ((1 << bpc) - 1);
        for (let c = 0; c < pc; c++) out[(y * width + x) * pc + c] = info.palette[idx * pc + c] ?? 0;
      }
    }
    samples = out;
    channels = pc;
  }
  const need = width * height * channels;
  if (samples.length < need) return { problem: "image data shorter than its size" };
  let rgb = samples.subarray(0, need);
  if (channels === 4) {
    // CMYK → RGB (naive; enough for identity signals and display).
    const out = Buffer.alloc(width * height * 3);
    for (let i = 0, j = 0; i < need; i += 4, j += 3) {
      const k = rgb[i + 3];
      out[j] = 255 - Math.min(255, rgb[i] + k);
      out[j + 1] = 255 - Math.min(255, rgb[i + 1] + k);
      out[j + 2] = 255 - Math.min(255, rgb[i + 2] + k);
    }
    rgb = out;
    channels = 3;
  }
  const png = await sharp(rgb, { raw: { width, height, channels: channels as 1 | 3 } }).png({ compressionLevel: 6 }).toBuffer();
  return { bytes: new Uint8Array(png), encoding: "png", width, height };
}

// ---------------------------------------------------------------- entry point

export async function extractPdfImages(bytes: Uint8Array): Promise<PdfExtraction> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.subarray(0, 1024).toString("latin1").indexOf("%PDF-") < 0) throw new PdfRejected("not_pdf", "not a PDF file");
  let doc: PdfDoc;
  try {
    doc = new PdfDoc(buf);
  } catch (error) {
    throw new PdfRejected("unreadable", `the PDF cannot be read (${error instanceof Error ? error.message.slice(0, 80) : "unknown"})`);
  }
  if (doc.encrypted) throw new PdfRejected("encrypted", "the PDF is encrypted");
  const pages = pageList(doc);
  if (!pages.length) throw new PdfRejected("unreadable", "no pages could be found");
  if (pages.length > PDF_LIMITS.maxPages) throw new PdfRejected("too_many_pages", `${pages.length} pages; at most ${PDF_LIMITS.maxPages} are read`);
  const images: PdfImagePlacement[] = [];
  const reports: PdfPageReport[] = [];
  const decoded = new Map<string, Awaited<ReturnType<typeof decodeImage>>>();
  for (const [i, p] of pages.entries()) {
    const page = i + 1;
    const report: PdfPageReport = { page, size: null, images: 0, problems: [], fullPagePicture: false, vectorDrawing: false };
    const box = p.mediaBox ?? [0, 0, 612, 792];
    const [bx0, by0, bx1, by1] = [Math.min(box[0], box[2]), Math.min(box[1], box[3]), Math.max(box[0], box[2]), Math.max(box[1], box[3])];
    const pw = bx1 - bx0 || 1, ph = by1 - by0 || 1;
    const rotate = (((p.rotate % 360) + 360) % 360) as 0 | 90 | 180 | 270;
    report.size = rotate === 90 || rotate === 270 ? { width: ph, height: pw } : { width: pw, height: ph };
    const before = doc.problems.length;
    const content = contentOf(doc, p.dict.get("Contents"), `page ${page}`);
    const stats: ContentStats = { pathOps: 0, inlineImages: 0 };
    for (const pl of placements(doc, content, p.resources, [1, 0, 0, 1, 0, 0], 0, `page ${page}`, stats)) {
      if (images.length >= PDF_LIMITS.maxImages) {
        report.problems.push(`more than ${PDF_LIMITS.maxImages} images in the document; the rest are not read`);
        break;
      }
      const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => [pl.ctm[0] * u + pl.ctm[2] * v + pl.ctm[4], pl.ctm[1] * u + pl.ctm[3] * v + pl.ctm[5]]);
      const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
      const clamp = (v: number) => Math.max(0, Math.min(1, v));
      const x0 = clamp((Math.min(...xs) - bx0) / pw), x1 = clamp((Math.max(...xs) - bx0) / pw);
      const yTop = clamp((by1 - Math.max(...ys)) / ph), yBottom = clamp((by1 - Math.min(...ys)) / ph);
      if (x1 - x0 <= 0 || yBottom - yTop <= 0) continue; // drawn off the page
      const key = pl.kind === "xobject" ? pl.ref.key : `p${page} ${pl.id}`;
      if (!decoded.has(key)) {
        if (pl.kind === "xobject") {
          const o = doc.objects.get(pl.ref.key);
          decoded.set(key, o?.stream && isDict(o.value) ? await decodeImage(doc, o.value, o.stream, `image ${key}`) : { problem: "image data missing" });
        } else decoded.set(key, await decodeImage(doc, pl.dict, pl.data, key));
      }
      const img = decoded.get(key)!;
      if ("problem" in img) {
        report.problems.push(`${pl.kind === "xobject" ? `image ${key}` : key}: ${img.problem}`);
        continue;
      }
      report.images++;
      // Positions as the page is shown (its /Rotate applied).
      let r = { x: x0, y: yTop, width: x1 - x0, height: yBottom - yTop };
      if (rotate === 90) r = { x: 1 - r.y - r.height, y: r.x, width: r.height, height: r.width };
      else if (rotate === 180) r = { x: 1 - r.x - r.width, y: 1 - r.y - r.height, width: r.width, height: r.height };
      else if (rotate === 270) r = { x: r.y, y: 1 - r.x - r.width, width: r.height, height: r.width };
      if (r.width * r.height >= 0.85) report.fullPagePicture = true;
      images.push({ page, region: { x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height) }, objectId: key, width: img.width, height: img.height, bytes: img.bytes, encoding: img.encoding });
    }
    report.problems.push(...doc.problems.slice(before));
    if (!report.images && stats.pathOps >= 20) {
      report.vectorDrawing = true;
      report.problems.push(`drawn with vector graphics (${stats.pathOps} path operations) and no photograph: furniture drawn this way is not read`);
    } else if (!report.images && !report.problems.length) report.problems.push("no photographs on this page");
    if (report.fullPagePicture) report.problems.push("one picture covers the whole page (a scan or a composite): several products in it count as one picture");
    reports.push(report);
  }
  return { pages: pages.length, images, pageReports: reports, problems: doc.problems.slice() };
}

const round = (v: number) => Math.round(v * 10000) / 10000;
