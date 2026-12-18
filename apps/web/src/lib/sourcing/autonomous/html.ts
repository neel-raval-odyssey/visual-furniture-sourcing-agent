/**
 * A small, tolerant HTML reader for product-page evidence snapshots.
 *
 * It builds an element tree from an HTML string without running scripts,
 * loading resources or touching the network, and offers the few queries the
 * extraction profiles need. It is not a browser: no CSS, no layout. Malformed
 * markup is handled leniently (unclosed elements close at their parent's end).
 */

export interface HtmlElement {
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
  parent: HtmlElement | null;
  /** Position among all elements in document order, for stable locators. */
  order: number;
}
export type HtmlNode = HtmlElement | string;

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title"]);
/** Elements whose start implicitly closes an open element of the listed kinds. */
const AUTO_CLOSE: Record<string, string[]> = { p: ["p"], li: ["li"], option: ["option"], tr: ["tr", "td", "th"], td: ["td", "th"], th: ["td", "th"], dt: ["dt", "dd"], dd: ["dt", "dd"] };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ge: "≥", le: "≤", times: "×", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", hellip: "…", euro: "€", pound: "£", yen: "¥", rupee: "₹", middot: "·" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function parseHtml(html: string): HtmlElement {
  const root: HtmlElement = { tag: "#document", attrs: {}, children: [], parent: null, order: 0 };
  let current = root;
  let order = 1;
  let i = 0;
  const n = html.length;
  const close = (tag: string) => {
    for (let e: HtmlElement | null = current; e && e !== root; e = e.parent) {
      if (e.tag === tag) {
        current = e.parent ?? root;
        return;
      }
    }
  };
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      current.children.push(decodeEntities(html.slice(i)));
      break;
    }
    if (lt > i) current.children.push(decodeEntities(html.slice(i, lt)));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (html[lt + 1] === "/") {
      const end = html.indexOf(">", lt);
      const tag = html.slice(lt + 2, end < 0 ? n : end).trim().toLowerCase();
      close(tag);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const m = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(lt, lt + 64));
    if (!m) {
      current.children.push("<");
      i = lt + 1;
      continue;
    }
    const tag = m[1].toLowerCase();
    // Attributes, honouring quotes so ">" inside a value does not end the tag.
    let j = lt + m[0].length;
    const attrs: Record<string, string> = {};
    let selfClosing = false;
    while (j < n) {
      while (j < n && /\s/.test(html[j])) j++;
      if (html[j] === ">") {
        j++;
        break;
      }
      if (html[j] === "/" && html[j + 1] === ">") {
        selfClosing = true;
        j += 2;
        break;
      }
      const nm = /^[^\s"'>/=]+/.exec(html.slice(j, j + 256));
      if (!nm) {
        j++;
        continue;
      }
      const name = nm[0].toLowerCase();
      j += nm[0].length;
      while (j < n && /\s/.test(html[j])) j++;
      let value = "";
      if (html[j] === "=") {
        j++;
        while (j < n && /\s/.test(html[j])) j++;
        const q = html[j];
        if (q === '"' || q === "'") {
          const end = html.indexOf(q, j + 1);
          value = html.slice(j + 1, end < 0 ? n : end);
          j = end < 0 ? n : end + 1;
        } else {
          const vm = /^[^\s>]*/.exec(html.slice(j, j + 4096))!;
          value = vm[0];
          j += vm[0].length;
        }
      }
      if (!(name in attrs)) attrs[name] = decodeEntities(value);
    }
    for (const t of AUTO_CLOSE[tag] ?? []) if (current.tag === t) current = current.parent ?? root;
    const el: HtmlElement = { tag, attrs, children: [], parent: current, order: order++ };
    current.children.push(el);
    i = j;
    if (VOID.has(tag) || selfClosing) continue;
    if (RAW.has(tag)) {
      const end = html.toLowerCase().indexOf(`</${tag}`, i);
      const text = html.slice(i, end < 0 ? n : end);
      el.children.push(tag === "script" || tag === "style" ? text : decodeEntities(text));
      const gt = end < 0 ? n : html.indexOf(">", end);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    current = el;
  }
  return root;
}

export function* descendants(el: HtmlElement): Generator<HtmlElement> {
  for (const c of el.children) {
    if (typeof c === "string") continue;
    yield c;
    yield* descendants(c);
  }
}

export function findAll(el: HtmlElement, pred: (e: HtmlElement) => boolean): HtmlElement[] {
  const out: HtmlElement[] = [];
  for (const d of descendants(el)) if (pred(d)) out.push(d);
  return out;
}

export const find = (el: HtmlElement, pred: (e: HtmlElement) => boolean): HtmlElement | null => {
  for (const d of descendants(el)) if (pred(d)) return d;
  return null;
};

export const hasClass = (e: HtmlElement, cls: string) => (e.attrs.class ?? "").split(/\s+/).includes(cls);
export const classMatches = (e: HtmlElement, re: RegExp) => re.test(e.attrs.class ?? "");
export const ancestors = function* (e: HtmlElement): Generator<HtmlElement> {
  for (let p = e.parent; p && p.tag !== "#document"; p = p.parent) yield p;
};
export const isInside = (e: HtmlElement, pred: (a: HtmlElement) => boolean) => {
  for (const a of ancestors(e)) if (pred(a)) return true;
  return false;
};

/** Visible-style text: whitespace collapsed, script/style/template content excluded. */
export function textOf(el: HtmlElement): string {
  const parts: string[] = [];
  const walk = (e: HtmlElement) => {
    if (e.tag === "script" || e.tag === "style" || e.tag === "template" || e.tag === "noscript") return;
    if (e.attrs.hidden !== undefined || e.attrs["aria-hidden"] === "true") return;
    for (const c of e.children) {
      if (typeof c === "string") parts.push(c);
      else {
        const block = /^(div|p|li|tr|td|th|h[1-6]|section|dd|dt|br|span)$/.test(c.tag);
        if (block) parts.push(" ");
        walk(c);
        if (block) parts.push(" ");
      }
    }
  };
  walk(el);
  return parts.join("").replace(/[\s ]+/g, " ").trim();
}

/** A short, stable description of where an element is, for provenance (tag, id, test id, classes, order). */
export function locator(e: HtmlElement): string {
  const bits = [e.tag];
  if (e.attrs.id) bits.push(`#${e.attrs.id}`);
  if (e.attrs["data-testid"]) bits.push(`[data-testid="${e.attrs["data-testid"]}"]`);
  const cls = (e.attrs.class ?? "").split(/\s+/).filter(Boolean).slice(0, 3);
  if (cls.length) bits.push(`.${cls.join(".")}`);
  return `${bits.join("")}@${e.order}`;
}
