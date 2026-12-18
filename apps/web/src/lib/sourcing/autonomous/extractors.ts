import { z } from "zod";
import { manifestCandidateSchema, manifestSupplierSchema } from "../discovery/curated/manifest";
import { canonicalImageUrl, canonicalListingUrl, canonicalSupplierUrl, type ExtractedFields, type Found, type PriceTier, type ProductEvidenceExtractor, type ProductImage } from "./evidence";
import { ancestors, find, findAll, isInside, locator, parseHtml, textOf, type HtmlElement } from "./html";
import { NON_UNIT_PRICE, normalizeUnit, parseMinimumOrder, parseMoney, parseMoneyRange, parseQuantityRange } from "./parse";

/**
 * Deterministic extractors, in priority order. Each reads one evidence
 * document and returns only what it finds, with a locator for every value.
 * None fetches anything or invents a value; none uses a language model.
 */

type Out = Partial<ExtractedFields>;
const found = <T>(value: T, locator: string, method: Found<T>["method"], note?: string): Found<T> => ({ value, locator, method, ...(note ? { note } : {}) });
const cleanTitle = (t: string) => t.replace(/\s*[-|–]\s*Buy .*? on Alibaba\.com\s*$/i, "").replace(/\s*[-|–]\s*Alibaba\.com\s*$/i, "").replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------- 1. structured provider record

/**
 * The shape an authorized provider adapter (official API or approved partner) maps its response into. Field names
 * are this project's; the adapter documents the provider fields each comes from.
 */
export const providerProductRecordSchema = z.strictObject({
  productId: z.string().regex(/^\d{6,}$/),
  url: z.string(),
  title: z.string().min(1).nullable(),
  category: z.string().nullable().optional(),
  supplier: z.strictObject({ name: z.string().nullable(), profileUrl: z.string().nullable(), location: z.string().nullable().optional() }).nullable(),
  images: z.array(z.strictObject({ url: z.string(), role: z.enum(["primary", "gallery", "variant"]), width: z.int().positive().nullable().optional(), height: z.int().positive().nullable().optional() })),
  priceTiers: z.array(z.strictObject({ minQuantity: z.int().positive(), maxQuantity: z.int().positive().nullable(), price: z.number().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/).nullable(), unit: z.string().nullable() })).nullable(),
  samplePrice: z.strictObject({ price: z.number().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/).nullable(), unit: z.string().nullable() }).nullable().optional(),
  minimumOrder: z.strictObject({ quantity: z.int().positive(), unit: z.string().nullable() }).nullable(),
  attributes: z.record(z.string(), z.string()).nullable().optional(),
});
export type ProviderProductRecord = z.output<typeof providerProductRecordSchema>;

export const structuredRecordExtractor: ProductEvidenceExtractor = {
  id: "structured_record",
  accepts: (doc) => doc.kind === "structured_record" && providerProductRecordSchema.safeParse(doc.content).success,
  extract(doc) {
    const r = providerProductRecordSchema.parse(doc.content);
    const m = "structured_record" as const;
    const out: Out = { marketplaceProductId: found(r.productId, "record:productId", m) };
    if (r.title) out.title = found(cleanTitle(r.title), "record:title", m);
    if (r.category) out.category = found(r.category, "record:category", m);
    if (r.supplier?.name) out.supplierName = found(r.supplier.name.trim(), "record:supplier.name", m);
    const profile = canonicalSupplierUrl(r.supplier?.profileUrl);
    if (profile) out.supplierProfileUrl = found(profile, "record:supplier.profileUrl", m);
    if (r.supplier?.location) out.supplierLocation = found(r.supplier.location, "record:supplier.location", m);
    const images = r.images.flatMap((i): ProductImage[] => {
      const url = canonicalImageUrl(i.url);
      return url ? [{ url, role: i.role, width: i.width ?? null, height: i.height ?? null }] : [];
    });
    if (images.length) out.images = found(images, "record:images", m);
    if (r.priceTiers?.length) out.priceTiers = found(r.priceTiers.map((t) => ({ ...t, unit: normalizeUnit(t.unit) ?? t.unit })), "record:priceTiers", m);
    if (r.samplePrice) out.samplePrice = found(r.samplePrice, "record:samplePrice", m);
    if (r.minimumOrder) out.minimumOrder = found({ quantity: r.minimumOrder.quantity, unit: normalizeUnit(r.minimumOrder.unit) ?? r.minimumOrder.unit }, "record:minimumOrder", m);
    if (r.attributes && Object.keys(r.attributes).length) out.attributes = found(r.attributes, "record:attributes", m);
    return out;
  },
};

// ---------------------------------------------------------------- 2. saved project record

/** A product already recorded in this project's candidate manifests (local replay). */
export const savedRecordSchema = z.strictObject({
  manifest: z.string(),
  index: z.int().nonnegative(),
  candidate: manifestCandidateSchema,
  supplier: manifestSupplierSchema.nullable(),
  /** The listing's saved photo, when the catalogue copied one. */
  localPhoto: z.strictObject({ localPath: z.string(), sha256: z.string(), width: z.int(), height: z.int() }).nullable(),
});
export type SavedRecord = z.output<typeof savedRecordSchema>;

export const savedRecordExtractor: ProductEvidenceExtractor = {
  id: "saved_record",
  accepts: (doc) => doc.kind === "structured_record" && savedRecordSchema.safeParse(doc.content).success,
  extract(doc) {
    const r = savedRecordSchema.parse(doc.content);
    const c = r.candidate;
    const at = (f: string) => `record:${r.manifest}#candidates[${r.index}].${f}`;
    const m = "structured_record" as const;
    const out: Out = {};
    const id = c.marketplaceProductId ?? canonicalListingUrl(c.listingUrl)?.id;
    if (id) out.marketplaceProductId = found(id, at(c.marketplaceProductId ? "marketplaceProductId" : "listingUrl"), m);
    out.title = found(cleanTitle(c.title), at("title"), m);
    if (c.category) out.category = found(c.category, at("category"), m);
    if (r.supplier) {
      out.supplierName = found(r.supplier.name, `record:${r.manifest}#suppliers[${r.supplier.ref}].name`, m);
      const profile = canonicalSupplierUrl(r.supplier.profileUrl);
      if (profile) out.supplierProfileUrl = found(profile, `record:${r.manifest}#suppliers[${r.supplier.ref}].profileUrl`, m);
      if (r.supplier.location) out.supplierLocation = found(r.supplier.location, `record:${r.manifest}#suppliers[${r.supplier.ref}].location`, m);
    }
    const images: ProductImage[] = [];
    if (r.localPhoto) images.push({ url: `local:${r.localPhoto.localPath}`, role: "primary", width: r.localPhoto.width, height: r.localPhoto.height });
    for (const img of c.images) {
      if ("localPath" in img) {
        // A photo saved with the record (relative to its manifest's folder): the comparison uses it, so it is evidence too.
        if (!r.localPhoto) images.push({ url: `local:${img.localPath}`, role: img.role === "primary" || images.length === 0 ? "primary" : "gallery", width: null, height: null });
        continue;
      }
      const url = canonicalImageUrl(img.url);
      if (url) images.push({ url, role: img.role === "primary" ? "primary" : "gallery", width: null, height: null });
    }
    if (images.length) out.images = found(images, r.localPhoto ? "catalogue:photo" : at("images"), m, images.every((i) => i.url.startsWith("local:")) ? "photo saved with the record" : undefined);
    if (c.priceTiers?.length) {
      out.priceTiers = found(c.priceTiers.map((t) => ({ ...t, unit: normalizeUnit(c.price?.unit) ?? c.price?.unit ?? null })), at("priceTiers"), m);
    } else if (c.price && c.minimumOrder && c.price.max != null && c.price.max === c.price.min) {
      // A single recorded price with a minimum order is one open-ended tier.
      out.priceTiers = found([{ minQuantity: c.minimumOrder.quantity, maxQuantity: null, price: c.price.min, currency: c.price.currency ?? null, unit: normalizeUnit(c.price.unit) ?? c.price.unit ?? null }], at("price"), m, "single recorded price from the minimum order upward");
    } else if (c.price) {
      // A recorded range without quantity breaks: kept as attributes, not invented tiers.
      out.attributes = found({ priceRangeAsRecorded: `${c.price.currency ?? ""} ${c.price.min}${c.price.max != null ? `–${c.price.max}` : ""}${c.price.unit ? ` per ${c.price.unit}` : ""}`.trim() }, at("price"), m, "range without quantity breaks");
    }
    if (c.minimumOrder) out.minimumOrder = found({ quantity: c.minimumOrder.quantity, unit: normalizeUnit(c.minimumOrder.unit) ?? c.minimumOrder.unit ?? null }, at("minimumOrder"), m);
    if (c.attributes && Object.keys(c.attributes).length) out.attributes = found({ ...(out.attributes?.value ?? {}), ...c.attributes }, at("attributes"), m);
    return out;
  },
};

// ---------------------------------------------------------------- 3. JSON-LD Product

const asArray = <T>(v: T | T[] | undefined | null): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : null);

function jsonLdProducts(root: HtmlElement): { product: Json; where: string }[] {
  const out: { product: Json; where: string }[] = [];
  findAll(root, (e) => e.tag === "script" && (e.attrs.type ?? "").toLowerCase() === "application/ld+json").forEach((s, si) => {
    let data: unknown;
    try {
      data = JSON.parse(String(s.children[0] ?? ""));
    } catch {
      return;
    }
    const visit = (node: unknown, path: string) => {
      for (const [i, item] of asArray(node as Json | Json[]).entries()) {
        if (!item || typeof item !== "object") continue;
        const types = asArray(item["@type"] as string | string[]);
        if (types.includes("Product")) out.push({ product: item, where: `json-ld[${si}]${path}${Array.isArray(node) ? `[${i}]` : ""}` });
        if (item["@graph"]) visit(item["@graph"], `${path}.@graph`);
      }
    };
    visit(data, "");
  });
  return out;
}

export const jsonLdExtractor: ProductEvidenceExtractor = {
  id: "json_ld",
  accepts: (doc) => doc.kind === "html_snapshot" && typeof doc.content === "string" && /application\/ld\+json/i.test(doc.content),
  extract(doc) {
    const products = jsonLdProducts(parseHtml(String(doc.content)));
    if (products.length !== 1) return {}; // none, or several products on one page: not attributable
    const { product: p, where } = products[0];
    const m = "json_ld" as const;
    const out: Out = {};
    // productID only: a SKU identifies a variant or stock unit, not the listing, so it never decides identity.
    const id = str(p.productID);
    if (id && /^\d{6,}$/.test(id)) out.marketplaceProductId = found(id, `${where}.productID`, m);
    const urlId = str(p.url) ? canonicalListingUrl(str(p.url)!)?.id : null;
    if (!out.marketplaceProductId && urlId) out.marketplaceProductId = found(urlId, `${where}.url`, m);
    const name = str(p.name);
    if (name) out.title = found(cleanTitle(name), `${where}.name`, m);
    const category = str(p.category);
    if (category) out.category = found(category, `${where}.category`, m);
    const images = asArray(p.image as unknown).flatMap((im, i): ProductImage[] => {
      const u = typeof im === "string" ? im : str((im as Json)?.url) ?? str((im as Json)?.contentUrl);
      const url = u ? canonicalImageUrl(u) : null;
      return url ? [{ url, role: i === 0 ? "primary" : "gallery", width: num((im as Json)?.width), height: num((im as Json)?.height) }] : [];
    });
    if (images.length) out.images = found(images, `${where}.image`, m);
    // The seller is the supplier; brand and manufacturer are not (a brand can be a trademark of someone else).
    const offers = asArray(p.offers as Json | Json[]);
    const seller = (offers.map((o) => o?.seller).find(Boolean) ?? null) as Json | null;
    if (seller && str(seller.name)) out.supplierName = found(str(seller.name)!, `${where}.offers.seller.name`, m);
    const sellerUrl = seller ? canonicalSupplierUrl(str(seller.url)) : null;
    if (sellerUrl) out.supplierProfileUrl = found(sellerUrl, `${where}.offers.seller.url`, m);
    // Price tiers only from offers that state their quantity range; an AggregateOffer's low/high is not a tier.
    const tiers: PriceTier[] = [];
    offers.forEach((o) => {
      if (!o || typeof o !== "object") return;
      const specs = [o, ...asArray(o.priceSpecification as Json | Json[])];
      for (const s of specs) {
        const q = (s.eligibleQuantity ?? null) as Json | null;
        const price = num(s.price);
        const min = q ? num(q.minValue) : null;
        if (price === null || min === null || !Number.isInteger(min)) continue;
        const max = q ? num(q.maxValue) : null;
        tiers.push({ minQuantity: min, maxQuantity: max !== null && Number.isInteger(max) ? max : null, price, currency: str(s.priceCurrency) ?? str(o.priceCurrency), unit: normalizeUnit(str(q?.unitText)) ?? str(q?.unitText) });
      }
    });
    if (tiers.length) out.priceTiers = found(tiers, `${where}.offers[].eligibleQuantity`, m);
    return out;
  },
};

// ---------------------------------------------------------------- 4. Alibaba.com product-page profile + semantic text

/** Gallery structure observed on a real Alibaba.com product page (developer inspection, 2026-11-04). */
const GALLERY_ROOT = (e: HtmlElement) => e.attrs.id === "productImageMain" || e.attrs["data-testid"] === "product-image-view";
const GALLERY_IMG = (e: HtmlElement) =>
  e.tag === "img" && isInside(e, (a) => a.attrs["data-testid"] === "media-image") && isInside(e, (a) => a.attrs["data-testid"] === "main-image-media-frame") && isInside(e, GALLERY_ROOT);
/** Areas that show other products, other suppliers or advertising; nothing there describes this listing. */
const ELSEWHERE = /recommend|similar|also-?like|you-?may|related|other-?products|ads?-|advert|sponsor|footer|header|nav|banner|promo/i;
const inElsewhere = (e: HtmlElement) => [e, ...ancestors(e)].some((a) => ELSEWHERE.test(`${a.attrs.class ?? ""} ${a.attrs.id ?? ""} ${a.attrs["data-testid"] ?? ""}`) || a.tag === "header" || a.tag === "footer" || a.tag === "nav");
/** Link texts that are actions or page names, not the company's name. */
const NOT_A_NAME = /^(company profile|profile|contact( supplier| us)?|chat( now)?|visit (store|shop)|view (store|shop|more)|follow)$/i;
const COMPANY = /\b(co\.?,?\s*ltd\.?|company|corporation|corp\.?|limited|ltd\.?|inc\.?|llc|gmbh|factory|industr(y|ies|ial)|manufactur\w*|trading|furniture|enterprise)\b/i;

const SAMPLE = /\bsamples?\b/i;
const MOQ = /\b(min(?:imum)?\.?\s*order|moq)\b/i;
/** "US$12.50 - 15.00", "₹1,455.56 - ₹1,552.59 / piece": a range, not one price. */
const PRICE_RANGE = /^[^\d]{0,6}\d[\d.,]*\s*[-–—~]\s*[^\d]{0,6}\d[\d.,]*(\s*\/\s*[A-Za-z]+)?$/;
const inPriceRange = (leaf: HtmlElement) => [leaf, leaf.parent].some((e) => !!e && PRICE_RANGE.test(textOf(e)) && !!parseMoneyRange(textOf(e)));
/** The words next to an element: its nearest ancestor (two levels at most) with more text than the element itself. */
function labelOf(e: HtmlElement): string {
  const own = textOf(e);
  for (let a = e.parent, d = 0; a && d < 2; a = a.parent, d++) {
    const t = textOf(a);
    if (t !== own) return t;
  }
  return own;
}

/** Smallest elements whose own text is just a price. */
function priceLeaves(root: HtmlElement, currency: string | null) {
  return findAll(root, (e) => {
    if (inElsewhere(e) || e.tag === "script" || e.tag === "style") return false;
    const t = textOf(e);
    if (!t || t.length > 40 || !/\d/.test(t)) return false;
    const money = parseMoney(t, currency);
    if (!money?.marker) return false; // a bare number is not a price
    // Only leaves: no child element is itself a price.
    return !e.children.some((c) => typeof c !== "string" && parseMoney(textOf(c), currency)?.marker);
  });
}

export const alibabaPageExtractor: ProductEvidenceExtractor = {
  id: "alibaba_page",
  accepts: (doc) => doc.kind === "html_snapshot" && typeof doc.content === "string",
  extract(doc) {
    const root = parseHtml(String(doc.content));
    const out: Out = {};
    const dom = "dom_profile" as const;
    const text = "text_parse" as const;

    // Identity: the page's own canonical address.
    const canonical = find(root, (e) => e.tag === "link" && (e.attrs.rel ?? "").toLowerCase() === "canonical" && !!e.attrs.href) ?? find(root, (e) => e.tag === "meta" && e.attrs.property === "og:url" && !!e.attrs.content);
    const canonicalId = canonical ? canonicalListingUrl(canonical.attrs.href ?? canonical.attrs.content ?? "")?.id : null;
    if (canonicalId) out.marketplaceProductId = found(canonicalId, locator(canonical!), dom);

    // Stated currency (for "$" or "¥" alone).
    const metaCurrency = find(root, (e) => (e.attrs.itemprop === "priceCurrency" || e.attrs.property === "product:price:currency") && /^[A-Z]{3}$/.test(e.attrs.content ?? ""));
    const stated = metaCurrency?.attrs.content ?? null;

    // Title: the product heading outside other-product areas.
    const h1 = findAll(root, (e) => e.tag === "h1" && !inElsewhere(e) && textOf(e).length > 3);
    if (h1.length === 1) out.title = found(cleanTitle(textOf(h1[0])), locator(h1[0]), dom);
    else if (h1.length === 0) {
      const og = find(root, (e) => e.tag === "meta" && e.attrs.property === "og:title" && !!e.attrs.content);
      if (og) out.title = found(cleanTitle(og.attrs.content), locator(og), dom);
    }

    // Gallery pictures (observed structure), in slide order; first is primary.
    const imgs = findAll(root, GALLERY_IMG);
    const seen = new Set<string>();
    const images: ProductImage[] = [];
    for (const img of imgs) {
      const best = (img.attrs.srcset ?? "").split(/,\s+/).map((p) => p.trim().split(/\s+/)).filter((p) => p[0]).sort((a, b) => parseFloat(b[1] ?? "0") - parseFloat(a[1] ?? "0"))[0]?.[0];
      const raw = best ?? img.attrs.src ?? img.attrs["data-src"];
      const url = raw && !raw.startsWith("data:") ? canonicalImageUrl(raw) : null;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      images.push({ url, role: images.length === 0 ? "primary" : "gallery", width: null, height: null });
    }
    if (images.length) out.images = found(images, `${locator(imgs[0])}…(${imgs.length} gallery pictures)`, dom);

    // Price tiers: a price beside a quantity range, inside one small block, outside sample/shipping/promotion wording.
    // A price range ("US$12.50 - 15.00") is never a tier price, and a price both near sample wording and in a
    // quantity block is ambiguous: neither a tier nor a sample price.
    const tiers: { tier: PriceTier; where: HtmlElement }[] = [];
    const samples: Found<{ price: number; currency: string | null; unit: string | null }>[] = [];
    for (const leaf of priceLeaves(root, stated)) {
      if (inPriceRange(leaf)) continue;
      let block: HtmlElement | null = null;
      let qty: ReturnType<typeof parseQuantityRange> = null;
      for (let a = leaf.parent, d = 0; a && d < 3; a = a.parent, d++) {
        const kids = a.children.filter((c): c is HtmlElement => typeof c !== "string");
        const q = kids.map((k) => (k === leaf || k.children.includes(leaf) ? null : parseQuantityRange(textOf(k)))).find(Boolean) ?? null;
        if (q) {
          block = a;
          qty = q;
          break;
        }
      }
      const money = parseMoney(textOf(leaf), stated)!;
      const label = labelOf(leaf);
      const nearSample = SAMPLE.test(label);
      if (block && (nearSample || SAMPLE.test(textOf(block)))) continue; // ambiguous
      if (nearSample) {
        const unit = normalizeUnit(/\/\s*([A-Za-z]+)/.exec(label)?.[1] ?? null);
        samples.push(found({ price: money.amount, currency: money.currency, unit }, locator(leaf), text, "labelled as a sample price"));
        continue;
      }
      if (!block || !qty || NON_UNIT_PRICE.test(textOf(block))) continue;
      tiers.push({ tier: { minQuantity: qty.min, maxQuantity: qty.max, price: money.amount, currency: money.currency, unit: qty.unit }, where: block });
    }
    if (tiers.length) out.priceTiers = found(tiers.map((t) => t.tier), tiers.map((t) => locator(t.where)).join(" "), text);
    // One sample price, or none: two different ones are not attributable.
    if (samples.length && samples.every((x) => x.value.price === samples[0].value.price && x.value.currency === samples[0].value.currency)) out.samplePrice = samples[0];

    // Minimum order, when the page states it in words (the innermost statements, sample wording excluded); statements that disagree are withheld.
    const moqEls = findAll(root, (e) => !inElsewhere(e) && MOQ.test(textOf(e)) && textOf(e).length < 80).filter(
      (e, _, all) => !all.some((o) => o !== e && isInside(o, (a) => a === e)) && !SAMPLE.test(labelOf(e)) && !SAMPLE.test(textOf(e)),
    );
    const moqs = moqEls.map((e) => ({ e, v: parseMinimumOrder(textOf(e)) })).filter((x): x is { e: HtmlElement; v: NonNullable<ReturnType<typeof parseMinimumOrder>> } => x.v !== null);
    if (moqs.length && moqs.every((x) => x.v.quantity === moqs[0].v.quantity && x.v.unit === moqs[0].v.unit)) out.minimumOrder = found(moqs[0].v, locator(moqs[0].e), text, moqs.length > 1 ? `stated ${moqs.length} times, consistently` : undefined);

    // Supplier: storefront links with a company-like name, outside other-product areas; must be one storefront.
    const links = findAll(root, (e) => e.tag === "a" && !!canonicalSupplierUrl(e.attrs.href) && !inElsewhere(e));
    const named = links.filter((a) => COMPANY.test(textOf(a)) && !NOT_A_NAME.test(textOf(a)));
    const stores = new Set(links.map((a) => canonicalSupplierUrl(a.attrs.href)!.replace(/company_profile\.html$|profile\.html$/, "")));
    if (stores.size === 1) {
      const store = [...stores][0];
      out.supplierProfileUrl = found(store, locator(links[0]), dom);
      const names = new Set(named.map((a) => textOf(a)));
      if (names.size === 1) out.supplierName = found([...names][0], locator(named[0]), dom);
    }

    // Category from the breadcrumb trail, when there is one.
    const crumbs = find(root, (e) => (e.attrs["aria-label"] ?? "").toLowerCase() === "breadcrumb" || /breadcrumb/i.test(e.attrs.class ?? ""));
    if (crumbs) {
      // Linked crumbs are categories; the unlinked last crumb is usually the product itself.
      const items = findAll(crumbs, (e) => e.tag === "a").map(textOf).filter(Boolean);
      const last = items.filter((t) => t.length < 60).at(-1);
      if (last) out.category = found(last, locator(crumbs), dom);
    }
    return out;
  },
};

export const EXTRACTORS: readonly ProductEvidenceExtractor[] = [structuredRecordExtractor, savedRecordExtractor, jsonLdExtractor, alibabaPageExtractor];
