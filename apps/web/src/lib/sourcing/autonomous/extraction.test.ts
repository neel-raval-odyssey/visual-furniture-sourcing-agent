import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalListingUrl, canonicalSupplierUrl, type EvidenceDocument } from "./evidence";
import { JSON_LD_PAGE, OBSERVED_ID, OBSERVED_IMAGE, OBSERVED_LAYOUT, OBSERVED_URL, page, snapshot } from "./fixtures";
import { parseHtml, textOf } from "./html";
import { completeness, extractProducts, tierProblem } from "./normalize";
import { parseMinimumOrder, parseMoney, parseNumber, parseQuantityRange } from "./parse";

const fetchSpy = vi.fn();
beforeEach(() => vi.stubGlobal("fetch", fetchSpy)); // extraction never fetches anything
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const one = (docs: EvidenceDocument[]) => {
  const r = extractProducts(docs);
  expect(r.products).toHaveLength(1);
  return r.products[0];
};

describe("parsing displayed prices and quantities", () => {
  it("reads localized money without guessing the currency", () => {
    expect(parseMoney("₹1,552.59")).toEqual({ amount: 1552.59, currency: "INR", marker: "₹" });
    expect(parseMoney("US$ 12.50")).toMatchObject({ amount: 12.5, currency: "USD" });
    expect(parseMoney("1.234,50 €")).toMatchObject({ amount: 1234.5, currency: "EUR" });
    expect(parseMoney("INR 1455.56")).toMatchObject({ amount: 1455.56, currency: "INR" });
    expect(parseMoney("$45.00")).toMatchObject({ amount: 45, currency: null }); // "$" alone is not a currency
    expect(parseMoney("$45.00", "USD")).toMatchObject({ currency: "USD" });
    expect(parseMoney("¥300")).toMatchObject({ currency: null });
    expect(parseMoney("CN¥300")).toMatchObject({ currency: "CNY" });
    expect(parseNumber("1,55,259.00")).toBe(155259);
    expect(parseNumber("12,5")).toBe(12.5);
    expect(parseNumber("12a")).toBeNull();
  });

  it("reads tier quantities and minimum orders", () => {
    expect(parseQuantityRange("200-999 pieces")).toEqual({ min: 200, max: 999, unit: "piece" });
    expect(parseQuantityRange("200 - 999 pieces")).toEqual({ min: 200, max: 999, unit: "piece" });
    expect(parseQuantityRange("≥1,000 pieces")).toEqual({ min: 1000, max: null, unit: "piece" });
    expect(parseQuantityRange(">= 50 sets")).toEqual({ min: 50, max: null, unit: "set" });
    expect(parseQuantityRange("1000+ pcs")).toEqual({ min: 1000, max: null, unit: "piece" });
    expect(parseQuantityRange("> 99 units")).toEqual({ min: 100, max: null, unit: "unit" });
    expect(parseQuantityRange("999-200 pieces")).toBeNull();
    expect(parseQuantityRange("Color: Brown")).toBeNull();
    expect(parseMinimumOrder("Min. order: 200 pieces")).toEqual({ quantity: 200, unit: "piece" });
    expect(parseMinimumOrder("MOQ 2 sets")).toEqual({ quantity: 2, unit: "set" });
    expect(parseMinimumOrder("Minimum order quantity: 1,000 pcs")).toEqual({ quantity: 1000, unit: "piece" });
  });

  it("removes tracking from listing and storefront addresses", () => {
    expect(canonicalListingUrl(`${OBSERVED_URL}?spm=a2700.details&s=p#x`)).toEqual({ url: OBSERVED_URL, id: OBSERVED_ID });
    expect(canonicalListingUrl("https://www.aliexpress.com/item/1005001.html")).toBeNull();
    expect(canonicalSupplierUrl("https://zzbetterhome.m.en.alibaba.com/?spm=a2700.details.0.0&wx_navbar_transparent=true&productId=11000004200656&from=detail_company_card")).toBe("https://zzbetterhome.en.alibaba.com/");
    expect(canonicalSupplierUrl("https://zzbetterhome.en.alibaba.com/company_profile.html?spm=1")).toBe("https://zzbetterhome.en.alibaba.com/company_profile.html");
    expect(canonicalSupplierUrl("https://www.alibaba.com/")).toBeNull();
    expect(canonicalSupplierUrl("https://evil.en.alibaba.com.example.net/")).toBeNull();
  });

  it("reads HTML leniently without running scripts", () => {
    const root = parseHtml(`<div>a<p>one<p>two</div><script>document.write("<b>x</b>")</script><img src=x.jpg alt="a > b">`);
    expect(textOf(root)).toBe("a one two");
  });
});

// A hand-written page built around the values the developer reported for listing 11000004200656. It checks the
// extraction rules, not accuracy on real Alibaba.com pages: no real page snapshot has been tested.
describe("a hand-written page with the values reported for listing 11000004200656", () => {
  it("extracts every reported value with its own provenance, keeping the tiers and the sample price apart", () => {
    const p = one([snapshot(OBSERVED_LAYOUT, `${OBSERVED_URL}?spm=tracking`, "observed.html")]);
    expect(p.marketplaceProductId).toBe(OBSERVED_ID);
    expect(p.listingUrl).toBe(OBSERVED_URL);
    expect(p.title.value).toBe("Wooden Coffee Table Home Furniture Side Table Metal Customized Modern Coffee Table in Living Room");
    expect(p.supplierName.value).toBe("Zhangzhou Betterhome Commodity Co., Ltd.");
    expect(p.supplierProfileUrl.value).toBe("https://zzbetterhome.en.alibaba.com/");
    expect(p.priceTiers.value).toEqual([
      { minQuantity: 200, maxQuantity: 999, price: 1552.59, currency: "INR", unit: "piece" },
      { minQuantity: 1000, maxQuantity: null, price: 1455.56, currency: "INR", unit: "piece" },
    ]);
    expect(p.samplePrice.value).toEqual({ price: 4851.84, currency: "INR", unit: null });
    expect(p.minimumOrder.value).toEqual({ quantity: 200, unit: "piece" });
    expect(p.minimumOrder.provenance[0]).toMatchObject({ method: "derived", note: expect.stringMatching(/not stated; .*first price tier/) });
    expect(p.checks.find((c) => c.check === "minimum order")).toMatchObject({ outcome: "flagged", detail: expect.stringContaining("derived") });
    expect(p.images.value?.[0]).toEqual({ url: OBSERVED_IMAGE, role: "primary", width: null, height: null });
    expect(p.images.value).toHaveLength(2); // the gallery only: no recommended product pictures
    expect(p.category.value).toBe("Coffee Tables");
    // Shipping and the recommended product's price and supplier never leak in.
    expect(JSON.stringify(p)).not.toMatch(/2310|999\.00|othersupplier|Other Furniture/);
    for (const f of [p.title, p.supplierName, p.priceTiers, p.samplePrice]) {
      expect(f.status).toBe("valid");
      expect(f.provenance[0]).toMatchObject({ documentId: "observed.html", retrievedAt: "2026-11-04T10:45:24.000Z" });
      expect(f.provenance[0].locator.length).toBeGreaterThan(3);
    }
    expect(p.checks.find((c) => c.check === "listing identity")).toMatchObject({ outcome: "passed" });
    expect(completeness(p)).toEqual({ known: 6, of: 6, missing: [] });
  });
});

describe("other page structures and failure modes", () => {
  it("prefers structured JSON-LD offers, with the seller (not the brand) as supplier", () => {
    const p = one([snapshot(JSON_LD_PAGE, "https://www.alibaba.com/product-detail/TEST-Oak-Nesting-Table_900000000001.html")]);
    expect(p.title.value).toBe("[TEST] Oak nesting table set");
    expect(p.supplierName.value).toBe("[TEST] Example Furniture Co., Ltd.");
    expect(p.supplierProfileUrl.value).toBe("https://testshop.en.alibaba.com/");
    expect(p.priceTiers.value).toEqual([
      { minQuantity: 2, maxQuantity: 49, price: 45, currency: "USD", unit: "set" },
      { minQuantity: 50, maxQuantity: null, price: 39.5, currency: "USD", unit: "set" },
    ]);
    expect(p.priceTiers.provenance[0].method).toBe("json_ld");
    expect(p.images.value?.map((i) => i.width)).toEqual([null, 800]);
    expect(p.category.value).toBe("Coffee Tables");
  });

  it("parses a table-based price layout the same way", () => {
    const p = one([snapshot(page({ layout: "table" }), "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html")]);
    expect(p.priceTiers.value).toHaveLength(2);
    expect(p.priceTiers.value?.[1]).toMatchObject({ minQuantity: 50, maxQuantity: null, price: 39.5, currency: "USD" });
  });

  it("keeps a currency unknown when only '$' is shown, unless the page states it", () => {
    const url = "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html";
    const bare = one([snapshot(page({ tiers: [["$45.00", "2 - 49 sets"], ["$39.50", "≥50 sets"]] }), url)]);
    expect(bare.priceTiers.value?.every((t) => t.currency === null)).toBe(true);
    expect(bare.checks.find((c) => c.check === "price currency")?.outcome).toBe("flagged");
    const stated = one([snapshot(page({ tiers: [["$45.00", "2 - 49 sets"]], currencyMeta: "USD" }), url)]);
    expect(stated.priceTiers.value?.[0].currency).toBe("USD");
  });

  it("withholds a minimum order that contradicts the price tiers", () => {
    const p = one([snapshot(page({ moqText: "Min. order: 10 sets" }), "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html")]);
    expect(p.minimumOrder).toMatchObject({ value: null, status: "conflict" });
    expect(p.minimumOrder.alternatives?.map((a) => a.value.quantity)).toEqual([10, 2]);
    expect(p.priceTiers.status).toBe("valid");
  });

  it("withholds incoherent tiers", () => {
    expect(tierProblem([{ minQuantity: 2, maxQuantity: 49, price: 1, currency: "USD", unit: null }, { minQuantity: 40, maxQuantity: null, price: 1, currency: "USD", unit: null }])).toMatch(/overlap/);
    expect(tierProblem([{ minQuantity: 2, maxQuantity: 49, price: 1, currency: "USD", unit: null }, { minQuantity: 50, maxQuantity: null, price: 1, currency: "EUR", unit: null }])).toMatch(/mixed currencies/);
    const p = one([snapshot(page({ tiers: [["US$45.00", "2 - 49 sets"], ["US$39.50", "40 - 99 sets"]] }), "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html")]);
    expect(p.priceTiers).toMatchObject({ value: null, status: "rejected" });
    expect(p.minimumOrder.value).toBeNull(); // not derived from withheld tiers
  });

  it("leaves missing values unavailable instead of filling them", () => {
    const p = one([snapshot(page({ tiers: [], title: null, supplierLinks: [] }), "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html")]);
    expect(p.title).toMatchObject({ value: null, status: "unavailable" });
    expect(p.supplierName.value).toBeNull();
    expect(p.priceTiers.value).toBeNull();
    expect(p.minimumOrder.value).toBeNull();
    expect(completeness(p).missing).toEqual(["title", "supplier name", "supplier storefront", "price tiers", "minimum order"]);
  });

  it("does not choose between two storefronts on one page", () => {
    const p = one([snapshot(page({ supplierLinks: [["https://shopa.en.alibaba.com/", "[TEST] A Furniture Co., Ltd."], ["https://shopb.en.alibaba.com/", "[TEST] B Furniture Co., Ltd."]] }), "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html")]);
    expect(p.supplierName.value).toBeNull();
    expect(p.supplierProfileUrl.value).toBeNull();
  });

  it("rejects evidence that belongs to a different listing", () => {
    const r = extractProducts([snapshot(page({ canonicalId: "900000000777" }), "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html", "wrong.html")]);
    expect(r.products).toEqual([]);
    expect(r.rejectedDocuments).toEqual([{ documentId: "wrong.html", reason: expect.stringContaining("states product 900000000777") }]);
    expect(extractProducts([snapshot(page({}), "https://www.aliexpress.com/item/1.html")]).rejectedDocuments[0].reason).toMatch(/not an Alibaba\.com product-detail/);
  });

  it("drops pictures that are not on Alibaba.com's hosts", () => {
    const p = one([snapshot(page({ galleryUrls: ["https://cdn.example.net/x.jpg", "https://s.alicdn.com/@sc04/kf/OK.jpg"] }), "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html")]);
    expect(p.images.value?.map((i) => i.url)).toEqual(["https://s.alicdn.com/@sc04/kf/OK.jpg"]);
    expect(p.checks.find((c) => c.check === "images")?.outcome).toBe("flagged");
  });

  it("merges duplicate evidence for one listing, and flags disagreement instead of choosing", () => {
    const url = "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html";
    const record: EvidenceDocument = {
      documentId: "provider:run-1#3",
      kind: "structured_record",
      acquisition: "authorized_provider",
      listingUrl: url,
      retrievedAt: "2026-11-04T09:00:00.000Z",
      content: {
        productId: "900000000002",
        url,
        title: "[TEST] Walnut side table",
        supplier: { name: "[TEST] Different Name Ltd.", profileUrl: "https://testshop.m.en.alibaba.com/?spm=1", location: "Fujian, China" },
        images: [{ url: "https://s.alicdn.com/@sc04/kf/RECORD.jpg", role: "primary", width: 960, height: 960 }],
        priceTiers: [{ minQuantity: 2, maxQuantity: 49, price: 45, currency: "USD", unit: "sets" }, { minQuantity: 50, maxQuantity: null, price: 39.5, currency: "USD", unit: "sets" }],
        minimumOrder: { quantity: 2, unit: "sets" },
      },
    };
    const p = one([record, snapshot(page({}), url, "page.html")]);
    expect(p.sources.map((s) => s.documentId)).toEqual(["provider:run-1#3", "page.html"]);
    expect(p.title.status).toBe("valid");
    expect(p.title.provenance.map((x) => x.documentId)).toEqual(["provider:run-1#3", "page.html"]);
    expect(p.priceTiers.status).toBe("valid");
    expect(p.supplierProfileUrl.value).toBe("https://testshop.en.alibaba.com/");
    expect(p.supplierName).toMatchObject({ value: null, status: "conflict" });
    expect(p.supplierName.alternatives?.map((a) => a.value)).toEqual(["[TEST] Different Name Ltd.", "[TEST] Example Furniture Co., Ltd."]);
    expect(p.supplierLocation.value).toBe("Fujian, China");
    expect(p.images.value?.map((i) => i.url)).toEqual(["https://s.alicdn.com/@sc04/kf/RECORD.jpg", "https://s.alicdn.com/@sc04/kf/TEST-900000000002.jpg_960x960.jpg"]);
  });
});

describe("the existing product contract", () => {
  const meta = {
    caseId: "test-case",
    referenceImageId: "ref-test",
    fingerprintId: "fp-test",
    capturedAt: "2026-11-04T10:45:24.000Z",
    provider: { providerId: "test-provider", service: "test", source: "[TEST] authorized provider", access: "official_api" as const, runId: "run-1", startedAt: null, finishedAt: null },
  };
  const url = "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html";
  const providerRecord = (content: Record<string, unknown>): EvidenceDocument => ({ documentId: "provider:run-1#0", kind: "structured_record", acquisition: "authorized_provider", listingUrl: url, retrievedAt: "2026-11-04T10:45:24.000Z", content });

  it("maps an authorized provider's products into a valid candidate manifest, leaving withheld values out", async () => {
    const { toCandidateManifest } = await import("./to-manifest");
    const full = one([
      providerRecord({
        productId: "900000000002",
        url,
        title: "[TEST] Walnut side table",
        supplier: { name: "[TEST] Example Furniture Co., Ltd.", profileUrl: "https://testshop.m.en.alibaba.com/?spm=1" },
        images: [{ url: "https://s.alicdn.com/@sc04/kf/TEST-A.jpg", role: "primary" }],
        priceTiers: [{ minQuantity: 200, maxQuantity: 999, price: 1552.59, currency: "INR", unit: "pieces" }, { minQuantity: 1000, maxQuantity: null, price: 1455.56, currency: "INR", unit: "pieces" }],
        samplePrice: { price: 4851.84, currency: "INR", unit: null },
        minimumOrder: null,
      }),
    ]);
    const sparse = one([{ ...providerRecord({ productId: "900000000003", url: url.replace("0002", "0003"), title: "[TEST] Sparse", supplier: null, images: [], priceTiers: null, minimumOrder: null }), listingUrl: url.replace("0002", "0003"), documentId: "provider:run-1#1" }]);
    const m = toCandidateManifest([full, sparse], meta);
    expect(m.capture).toMatchObject({ method: "provider_api", provider: { access: "official_api" } });
    expect(m.suppliers).toEqual([{ ref: "s1", name: "[TEST] Example Furniture Co., Ltd.", profileUrl: "https://testshop.en.alibaba.com/" }]);
    expect(m.candidates[0]).toMatchObject({
      listingUrl: url,
      marketplaceProductId: "900000000002",
      price: { min: 1455.56, max: 1552.59, currency: "INR", unit: "piece" },
      priceTiers: [{ minQuantity: 200, maxQuantity: 999, price: 1552.59, currency: "INR" }, { minQuantity: 1000, maxQuantity: null, price: 1455.56, currency: "INR" }],
      minimumOrder: { quantity: 200, unit: "piece" },
      supplierRef: "s1",
      attributes: { samplePrice: "INR 4851.84 (sample, as displayed)" },
    });
    expect(m.candidates[1].price).toBeUndefined();
    expect(m.candidates[1].supplierRef).toBeUndefined();
    expect(m.candidates[1].minimumOrder).toBeUndefined();
  });

  it("refuses to record a hand-written fixture or a replayed saved record as a provider capture", async () => {
    const { toCandidateManifest } = await import("./to-manifest");
    const fromFixture = one([snapshot(OBSERVED_LAYOUT, OBSERVED_URL, "observed.html")]);
    expect(() => toCandidateManifest([fromFixture], meta)).toThrow(/not from an authorized provider/);
    const replayed = { ...fromFixture, sources: [{ documentId: "evals/local/candidates/x.json#candidates[0]", acquisition: "saved_record" as const, retrievedAt: "2026-11-04T10:45:24.000Z" }] };
    expect(() => toCandidateManifest([replayed], meta)).toThrow(/not from an authorized provider/);
  });
});

describe("audit corrections: values that must stay unavailable rather than be guessed", () => {
  const url = "https://www.alibaba.com/product-detail/TEST-Table_900000000002.html";
  const html = (body: string, head = "") => `<html><head><link rel="canonical" href="${url}">${head}</head><body><h1>[TEST] Table</h1>${body}</body></html>`;

  it("never reads trade terms or other capitals as a currency", () => {
    expect(parseMoney("FOB 12.50")).toMatchObject({ amount: 12.5, currency: null, marker: null });
    expect(parseMoney("12.50 MOQ")).toMatchObject({ currency: null });
    expect(parseMoney("TOP 12.50")).toMatchObject({ currency: null });
    expect(parseMoney("12.50 USD")).toMatchObject({ currency: "USD", marker: "USD" });
    expect(parseMoney("AR$ 120")).toMatchObject({ currency: null }); // not Brazil's R$
    expect(parseMoney("R$ 120")).toMatchObject({ currency: "BRL" });
    expect(parseMoney("Rs. 450")).toMatchObject({ currency: "INR" });
  });

  it("does not read a number whose separator is ambiguous", () => {
    expect(parseNumber("1.552")).toBeNull(); // 1.552 or 1552
    expect(parseNumber("0.125")).toBe(0.125);
    expect(parseNumber("1.552,59")).toBe(1552.59);
    expect(parseNumber("1.552.000")).toBe(1552000);
    expect(parseQuantityRange("≥1.000 pieces")).toBeNull();
  });

  it("never turns a price range into a tier price", () => {
    expect(one([snapshot(page({ tiers: [["US$12.50 - 15.00", "2 - 49 sets"]] }), url)]).priceTiers.value).toBeNull();
    const split = html(`<div class="price-item"><div class="price"><span>US$12.50</span> - <span>US$15.00</span></div><div>2 - 49 sets</div></div>`);
    const p = one([snapshot(split, url)]);
    expect(p.priceTiers.value).toBeNull();
    expect(p.minimumOrder.value).toBeNull();
  });

  it("treats a price near sample wording inside a quantity block as neither a tier nor a sample price", () => {
    const p = one([snapshot(html(`<div class="price-item"><div class="price">US$45.00</div><div>2 - 49 sets</div><a>Get a sample</a></div>`), url)]);
    expect(p.priceTiers.value).toBeNull();
    expect(p.samplePrice.value).toBeNull();
    const sampleOnly = one([snapshot(html(`<div class="price-item"><div class="price">US$45.00</div><div>2 - 49 sets</div></div><div><span>Sample price:</span><span>US$60.00</span></div>`), url)]);
    expect(sampleOnly.priceTiers.value).toEqual([{ minQuantity: 2, maxQuantity: 49, price: 45, currency: "USD", unit: "set" }]);
    expect(sampleOnly.samplePrice.value).toMatchObject({ price: 60, currency: "USD" });
  });

  it("withholds two different sample prices and two different minimum orders", () => {
    const p = one([snapshot(html(`<div><span>Sample price:</span><span>US$60.00</span></div><div><span>Sample price:</span><span>US$75.00</span></div><div class="a">Min. order: 2 sets</div><div class="b">MOQ: 5 sets</div>`), url)]);
    expect(p.samplePrice.value).toBeNull();
    expect(p.minimumOrder.value).toBeNull();
    const sampleMoq = one([snapshot(html(`<div class="price-item"><div class="price">US$45.00</div><div>2 - 49 sets</div></div><div>Min. order: 2 sets</div><div class="s">Sample: Min. order 1 set</div>`), url)]);
    expect(sampleMoq.minimumOrder).toMatchObject({ value: { quantity: 2, unit: "set" }, status: "valid" }); // the sample's own minimum is not the product's
  });

  it("does not take a SKU for the listing id, or the unlinked last breadcrumb for the category", () => {
    const ld = { "@type": "Product", name: "[TEST] Table", productID: undefined, sku: "123456789012", offers: [] };
    const p = one([snapshot(html(`<nav aria-label="breadcrumb"><a href="#">Furniture</a> › <a href="#">Side Tables</a> › <span>[TEST] Table</span></nav>`, `<script type="application/ld+json">${JSON.stringify(ld)}</script>`), url)]);
    expect(p.marketplaceProductId).toBe("900000000002");
    expect(p.category.value).toBe("Side Tables");
  });

  it("withholds an attribute two sources disagree on, keeping the rest", () => {
    const rec = (documentId: string, attributes: Record<string, string>): EvidenceDocument => ({
      documentId,
      kind: "structured_record",
      acquisition: "authorized_provider",
      listingUrl: url,
      retrievedAt: "2026-11-04T10:45:24.000Z",
      content: { productId: "900000000002", url, title: "[TEST] Table", supplier: null, images: [], priceTiers: null, minimumOrder: null, attributes },
    });
    const p = one([rec("a", { material: "oak", colour: "brown" }), rec("b", { material: "pine", finish: "matte" })]);
    expect(p.attributes.value).toEqual({ colour: "brown", finish: "matte" });
    expect(p.attributes.provenance[0].note).toMatch(/withheld: material/);
  });
});
