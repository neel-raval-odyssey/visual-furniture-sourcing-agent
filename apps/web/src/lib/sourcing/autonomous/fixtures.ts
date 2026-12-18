import type { EvidenceDocument } from "./evidence";

/**
 * Product-page snapshots for extraction tests. All hand-written: none is a
 * copy of an Alibaba.com page. OBSERVED_LAYOUT follows the layout and the
 * visible values the developer reported for product 11000004200656 on
 * 2026-11-04 (gallery structure from DevTools; title, prices, sample price,
 * supplier and storefront as shown); the markup around them is invented.
 * The others are synthetic ([TEST], made-up ids).
 */

export const OBSERVED_ID = "11000004200656";
export const OBSERVED_URL = "https://www.alibaba.com/product-detail/Wooden-Coffee-Table-Home-Furniture-Side_11000004200656.html";
export const OBSERVED_IMAGE = "https://s.alicdn.com/@sc04/kf/A086e588d142142518636babf17141cccq.png_960x960q80.jpg";

const gallery = (urls: string[]) => `
<div id="productImageMain"><div data-testid="product-image-view">
  ${urls
    .map(
      (u, i) => `<div role="group" aria-roledescription="slide" aria-label="${i + 1} of ${urls.length}"><div data-testid="main-image-media-frame"><div data-testid="media-image"><div class="current-main-image"><img src="${u}" alt=""></div></div></div></div>`,
    )
    .join("\n  ")}
  <button class="fav">&#9829;</button>
</div></div>`;

const recommendations = `
<div class="recommend-list">
  <h2>You may also like</h2>
  <div class="item"><a href="https://www.alibaba.com/product-detail/Other-Table_1600000000099.html"><img src="https://s.alicdn.com/@sc04/kf/OTHER.jpg_300x300.jpg"></a>
    <div class="price-item"><div>₹999.00</div><div>2 - 49 pieces</div></div>
    <a href="https://othersupplier.en.alibaba.com/">Other Furniture Factory Co., Ltd.</a></div>
</div>`;

export const OBSERVED_LAYOUT = `<!doctype html><html><head>
<title>Wooden Coffee Table Home Furniture Side Table Metal Customized Modern Coffee Table In Living Room - Buy Product on Alibaba.com</title>
<link rel="canonical" href="${OBSERVED_URL}">
</head><body>
<header class="site-header"><a href="https://sale.alibaba.com/">Deals</a></header>
<nav aria-label="breadcrumb"><ol><li><a href="#">Home &amp; Garden</a></li><li><a href="#">Furniture</a></li><li><a href="#">Coffee Tables</a></li></ol></nav>
<main>
${gallery([OBSERVED_IMAGE, "https://s.alicdn.com/@sc04/kf/SECOND.png_960x960q80.jpg"])}
<div class="product-info">
  <h1>Wooden Coffee Table Home Furniture Side Table Metal Customized Modern Coffee Table in Living Room</h1>
  <div class="review">No reviews yet</div>
  <div class="price-list">
    <div class="price-item"><div class="price">₹1,552.59</div><div class="quality">200-999 pieces</div></div>
    <div class="price-item"><div class="price">₹1,455.56</div><div class="quality">≥1,000 pieces</div></div>
  </div>
  <div class="sample-price"><span>Sample price:</span> <span>₹4,851.84</span></div>
  <div class="sku">Color: Brown</div>
  <div class="shipping">Shipping fee: <span>₹2,310.00</span> for 1 piece</div>
</div>
<div class="company-card">
  <a href="https://zzbetterhome.m.en.alibaba.com/?spm=a2700.details.0.0.556f59908HKHXK&amp;wx_navbar_transparent=true&amp;productId=11000004200656&amp;from=detail_company_card">Zhangzhou Betterhome Commodity Co., Ltd.</a>
  <a href="https://zzbetterhome.en.alibaba.com/company_profile.html">Company profile</a>
</div>
</main>
${recommendations}
<footer><a href="https://www.alibaba.com/">Alibaba.com</a></footer>
</body></html>`;

/** Synthetic: JSON-LD with quantity-bound offers and a seller, plus a sparse page. */
export const JSON_LD_PAGE = `<!doctype html><html><head>
<script type="application/ld+json">${JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    { "@type": "BreadcrumbList", itemListElement: [] },
    {
      "@type": "Product",
      name: "[TEST] Oak nesting table set - Buy Nesting Table Product on Alibaba.com",
      productID: "900000000001",
      category: "Coffee Tables",
      image: ["https://s.alicdn.com/@sc04/kf/TEST-A.jpg_960x960.jpg", { "@type": "ImageObject", url: "https://s.alicdn.com/@sc04/kf/TEST-B.jpg", width: 800, height: 800 }],
      brand: { "@type": "Brand", name: "Some Trademark" },
      offers: [
        { "@type": "Offer", price: "45.00", priceCurrency: "USD", eligibleQuantity: { minValue: 2, maxValue: 49, unitText: "sets" }, seller: { "@type": "Organization", name: "[TEST] Example Furniture Co., Ltd.", url: "https://testshop.en.alibaba.com/?spm=x" } },
        { "@type": "Offer", price: "39.50", priceCurrency: "USD", eligibleQuantity: { minValue: 50, unitText: "sets" } },
      ],
    },
  ],
})}</script>
<link rel="canonical" href="https://www.alibaba.com/product-detail/TEST-Oak-Nesting-Table_900000000001.html">
</head><body><h1>[TEST] Oak nesting table set</h1></body></html>`;

/** Synthetic page variants built on one template. */
export function page(o: {
  id?: string;
  canonicalId?: string;
  tiers?: [string, string][];
  moqText?: string;
  currencyMeta?: string;
  supplierLinks?: [string, string][];
  title?: string | null;
  galleryUrls?: string[];
  layout?: "divs" | "table";
}): string {
  const id = o.id ?? "900000000002";
  const tiers = o.tiers ?? [["US$45.00", "2 - 49 sets"], ["US$39.50", "≥50 sets"]];
  const priceBlock =
    o.layout === "table"
      ? `<table class="ladder"><tr><th>Quantity</th><th>Price</th></tr>${tiers.map(([p, q]) => `<tr><td>${q}</td><td><span>${p}</span></td></tr>`).join("")}</table>`
      : `<div class="price-list">${tiers.map(([p, q]) => `<div class="price-item"><div class="price">${p}</div><div class="quality">${q}</div></div>`).join("")}</div>`;
  return `<!doctype html><html><head>
${o.currencyMeta ? `<meta itemprop="priceCurrency" content="${o.currencyMeta}">` : ""}
<link rel="canonical" href="https://www.alibaba.com/product-detail/TEST-Table_${o.canonicalId ?? id}.html">
</head><body>
${gallery(o.galleryUrls ?? [`https://s.alicdn.com/@sc04/kf/TEST-${id}.jpg_960x960.jpg`])}
${o.title === null ? "" : `<h1>${o.title ?? "[TEST] Walnut side table"}</h1>`}
${priceBlock}
${o.moqText ? `<div class="moq">${o.moqText}</div>` : ""}
<div class="company-card">${(o.supplierLinks ?? [["https://testshop.en.alibaba.com/", "[TEST] Example Furniture Co., Ltd."]]).map(([h, t]) => `<a href="${h}">${t}</a>`).join("")}</div>
${recommendations}
</body></html>`;
}

export const snapshot = (html: string, listingUrl: string, documentId = "fixture.html"): EvidenceDocument => ({ documentId, kind: "html_snapshot", acquisition: "fixture", listingUrl, retrievedAt: "2026-11-04T10:45:24.000Z", content: html });
