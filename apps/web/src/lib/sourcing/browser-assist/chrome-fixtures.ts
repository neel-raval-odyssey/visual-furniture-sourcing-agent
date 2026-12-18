import { checker, encodePng } from "./test-png";

/**
 * Local pages reproducing the product-gallery structure observed on a real
 * Alibaba.com product page (developer inspection, 2026-11-04), for the
 * real-Chrome capture tests:
 *
 *   #productImageMain > [data-testid="product-image-view"]
 *     > [role="group"][aria-roledescription="slide"] > [data-testid="main-image-media-frame"]
 *       > [data-testid="media-image"] > .current-main-image > img
 *
 * The gallery is a horizontal carousel clipped by the view; the title and
 * price panel sits to its right, over where the next slides lie (the layout
 * that produced the wrong capture). Everything is generated: no marketplace
 * page, picture or text is copied. File names carry a made-up product id.
 */

export const OWN_ID = "900000000001";
export const pageFile = (name: string) => `TEST-${name}_${OWN_ID}.html`;

/** Distinct tints, so a capture shows which slide it came from. */
export const SLIDE_TINTS: [number, number, number][] = [
  [200, 40, 40],
  [40, 120, 200],
  [40, 160, 60],
  [150, 60, 170],
];

export const PICTURES: Record<string, Buffer> = {
  ...Object.fromEntries(SLIDE_TINTS.flatMap((tint, i) => [[`slide-${i + 1}-960.png`, encodePng(960, 960, checker(tint))], [`slide-${i + 1}-480.png`, encodePng(480, 480, checker(tint))]])),
  "small-300.png": encodePng(300, 300, checker(SLIDE_TINTS[0])),
  "banner.png": encodePng(2520, 240, () => [250, 180, 0]),
  "thumb.png": encodePng(220, 220, () => [120, 120, 120]),
  "variant.png": encodePng(240, 240, () => [90, 70, 50]),
  "recommended.png": encodePng(900, 900, () => [30, 200, 160]),
};

export const SIDE = 452;
const placeholder = "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==";

interface GalleryOptions {
  /** 1-based slide shown. */
  active?: number;
  /** Mark the other slides aria-hidden (not done on the observed page, so off by default). */
  ariaHidden?: boolean;
  /** Replace the shown slide's picture with a lazy-loading placeholder. */
  lazyActive?: boolean;
  /** The shown slide uses this picture instead of its responsive pair. */
  activeSrc?: string;
  /** Extra element inside the gallery view, over the picture. */
  coverInView?: string;
  script?: string;
  /** Omit the observed gallery containers (a page layout the app does not recognise). */
  unrecognised?: boolean;
}

function slides(o: GalleryOptions) {
  const active = o.active ?? 1;
  return SLIDE_TINTS.map((_, i) => {
    const n = i + 1;
    let img = `<img alt="" src="slide-${n}-480.png" srcset="slide-${n}-480.png 480w, slide-${n}-960.png 960w" sizes="${SIDE}px" style="width:${SIDE}px;height:${SIDE}px;display:block;object-fit:contain">`;
    if (n === active && o.lazyActive) img = `<img alt="" src="${placeholder}" data-src="slide-${n}-960.png" loading="lazy" style="width:${SIDE}px;height:${SIDE}px;display:block">`;
    else if (n === active && o.activeSrc) img = `<img alt="" src="${o.activeSrc}" style="width:${SIDE}px;height:${SIDE}px;display:block">`;
    return `
        <div role="group" aria-roledescription="slide" aria-label="${n} of ${SLIDE_TINTS.length}"${o.ariaHidden && n !== active ? ' aria-hidden="true"' : ""} style="flex:0 0 ${SIDE}px;height:${SIDE}px">
          <div data-testid="main-image-media-frame" style="position:relative;width:${SIDE}px;height:${SIDE}px">
            <div data-testid="media-image" style="width:100%;height:100%"><div class="current-main-image" style="width:100%;height:100%">${img}</div></div>
          </div>
        </div>`;
  }).join("");
}

function productPage(o: GalleryOptions = {}) {
  const active = o.active ?? 1;
  const gallery = o.unrecognised
    ? `<div class="detail-gallery" style="width:${SIDE}px"><div class="main-image" style="width:${SIDE}px;height:${SIDE}px"><img src="slide-1-960.png" style="width:${SIDE}px;height:${SIDE}px;display:block"></div></div>`
    : `<div id="productImageMain" style="width:${SIDE}px;flex:0 0 ${SIDE}px">
      <div data-testid="product-image-view" style="position:relative;width:${SIDE}px;height:${SIDE}px;overflow:hidden;border-radius:12px;background:#eee">
        <div class="track" style="display:flex;width:${SIDE * SLIDE_TINTS.length}px;transform:translateX(${-SIDE * (active - 1)}px)">${slides(o)}
        </div>
        <button data-overlay="fav" style="position:absolute;top:12px;right:12px;width:44px;height:44px;border-radius:22px;background:#fff;border:0">&#9829;</button>
        <button data-overlay="lens" style="position:absolute;top:68px;right:12px;width:44px;height:44px;border-radius:22px;background:#fff;border:0">&#8981;</button>
        <button data-overlay="next" style="position:absolute;top:206px;right:8px;width:40px;height:40px;border-radius:20px;background:#fff;border:0">&#8250;</button>${o.coverInView ?? ""}
      </div>
      <div class="thumbs" style="display:flex;gap:8px;margin-top:8px">${Array.from({ length: 4 }, () => `<img src="thumb.png" style="width:60px;height:60px">`).join("")}</div>
    </div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>[TEST] Nesting table - Buy Product on Alibaba.com</title></head>
<body style="margin:0;font-family:sans-serif;background:#fff">
  <div class="promo-banner" style="height:120px;padding:0 10px"><img src="banner.png" style="width:1260px;height:120px;display:block"></div>
  <div style="display:flex;gap:24px;padding:10px">
    ${gallery}
    <div class="product-info" style="position:relative;z-index:1;width:620px;background:#fff">
      <h1 style="margin:0 0 12px;font-size:28px">[TEST] Wooden nesting coffee table set</h1>
      <p style="font-size:36px;font-weight:700;margin:0">$12.34 – $15.67</p>
      <p>Colour:</p><img src="variant.png" style="width:110px;height:110px;border:2px solid #333;border-radius:8px">
      <p>Size: W80×D55×H39cm</p>
    </div>
  </div>
  <div class="recommend-list"><a href="https://www.alibaba.com/product-detail/TEST-Other_900000000099.html"><img src="recommended.png" style="width:600px;height:600px"></a></div>
  ${o.script ? `<script>${o.script}</script>` : ""}
</body></html>`;
}

export const PAGES: Record<string, string> = {
  /** Slide 1 shown; slides 2–4 lie clipped under the price panel, not marked hidden (as observed). */
  gallery: productPage(),
  /** The carousel moved to slide 3: slides 1–2 are clipped to its left, slide 4 under the price panel. */
  third: productPage({ active: 3 }),
  /** Inactive slides marked aria-hidden. */
  ariaHidden: productPage({ active: 2, ariaHidden: true }),
  /** The shown picture has not loaded yet. */
  lazy: productPage({ lazyActive: true }),
  /** The page's picture has fewer pixels than its on-screen size. */
  small: productPage({ activeSrc: "small-300.png" }),
  /** A large element inside the gallery covers most of the picture (e.g. a video play panel). */
  covered: productPage({ coverInView: `<div data-overlay="cover" style="position:absolute;left:0;right:0;bottom:0;height:300px;background:rgba(0,0,0,0.55);color:#fff">Play video</div>` }),
  /** The carousel keeps sliding. */
  moving: productPage({ script: `const t = document.querySelector(".track"); let k = 0; setInterval(() => { k++; t.style.transform = "translateX(" + -(k % 200) + "px)"; }, 4);` }),
  /** A product page without the observed gallery containers. */
  unrecognised: productPage({ unrecognised: true }),
};
