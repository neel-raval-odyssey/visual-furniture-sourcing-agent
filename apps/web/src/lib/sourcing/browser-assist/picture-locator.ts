/**
 * Finding the main product photograph on the one Alibaba.com product page the
 * person chose ("Add this product"), recording what the page says about that
 * picture, and framing an optional screenshot of it.
 *
 * Only the product gallery is examined, using the structure observed on a
 * real Alibaba.com product page (developer inspection, 2026-11-04):
 *
 *   #productImageMain
 *     [data-testid="product-image-view"]
 *       [role="group"][aria-roledescription="slide"]      (one per gallery picture)
 *         [data-testid="main-image-media-frame"]
 *           [data-testid="media-image"]
 *             .current-main-image
 *               img
 *
 * The gallery is a carousel: the other slides sit beside the shown one,
 * inside the viewport but clipped by the gallery's overflow, with other page
 * content (title, prices) painted where they lie. A picture is accepted only
 * if it is inside that gallery, loaded, not on a hidden slide, visible after
 * clipping by every scrolling or clipping ancestor, and actually the thing the
 * browser paints at almost every sampled point of its area (a hit test).
 * Anything less certain fails closed: no picture is offered, and the person
 * can attach one themselves.
 *
 * The page scripts run in an isolated script world (shared DOM, separate
 * JavaScript). GATHER measures the gallery's pictures only and returns no
 * addresses or text. DESCRIBE returns the chosen picture's own addresses
 * (currentSrc, src, srcset) and size: nothing about any other element.
 * PREPARE hides small gallery controls over the picture for the moment of a
 * screenshot through inline styles that RESTORE puts back exactly; a timer in
 * the page restores them on its own if the connection is lost.
 */

export const GALLERY_ROOT = "#productImageMain";
export const GALLERY_VIEW = '[data-testid="product-image-view"]';
export const GALLERY_SLIDE = '[role="group"][aria-roledescription="slide"]';
export const GALLERY_IMAGE = '[data-testid="main-image-media-frame"] [data-testid="media-image"] img';
export const CURRENT_IMAGE = ".current-main-image img";

export interface PictureFacts {
  /** Position among the gallery's pictures, used only to refer back to it. */
  index: number;
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
  /** The drawn photograph (after object-fit), in viewport CSS pixels. */
  drawn: { left: number; top: number; width: number; height: number };
  /** The part actually visible: clipped by the viewport and every clipping ancestor. */
  visible: { left: number; top: number; width: number; height: number };
  /** Picture pixels per CSS pixel as drawn (0 when not loaded). */
  sourceDensity: number;
  /** Not hidden by display, visibility or opacity. */
  shown: boolean;
  /** Share of sampled points of the visible area where the browser paints this picture (or its own frame). */
  hitFraction: number;
  /** 1-based slide number and whether that slide is marked hidden (aria-hidden or inert). */
  slideIndex: number | null;
  slideHidden: boolean;
  /** Inside `.current-main-image`. */
  current: boolean;
}

export interface PageFacts {
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  /** Which observed gallery container was found, or null when the page has none. */
  gallery: { selector: string; slideCount: number } | null;
  pictures: PictureFacts[];
}

export type NotIdentified = "gallery_not_found" | "not_loaded" | "no_active_image" | "ambiguous";

export type Choice = { ok: true; picture: PictureFacts; gallery: NonNullable<PageFacts["gallery"]> } | { ok: false; reason: NotIdentified };

export const MIN_NATURAL_SIDE = 200;
export const MIN_VISIBLE_SIDE = 150;
/** The picture must be what is painted at this share of sampled points. */
export const MIN_HIT_FRACTION = 0.9;
/** After hiding the gallery controls, before and after the screenshot. */
export const MIN_HIT_FRACTION_AT_CAPTURE = 0.97;
export const LOW_SOURCE_SIDE = 500;
export const MAX_OUTPUT_SIDE = 2048;
export const MAX_DENSITY = 4;

/** The active gallery picture, or why it cannot be identified reliably. Never guesses. */
export function chooseMainPicture(facts: PageFacts): Choice {
  if (!facts.gallery) return { ok: false, reason: "gallery_not_found" };
  const onScreen = (p: PictureFacts) => p.shown && !p.slideHidden && p.visible.width >= MIN_VISIBLE_SIDE && p.visible.height >= MIN_VISIBLE_SIDE && p.hitFraction >= MIN_HIT_FRACTION;
  const loaded = (p: PictureFacts) => p.complete && p.naturalWidth >= MIN_NATURAL_SIDE && p.naturalHeight >= MIN_NATURAL_SIDE && p.sourceDensity > 0;
  const showing = facts.pictures.filter(onScreen);
  const usable = showing.filter(loaded);
  if (usable.length === 0) return { ok: false, reason: showing.length > 0 ? "not_loaded" : "no_active_image" };
  if (usable.length === 1) return { ok: true, picture: usable[0], gallery: facts.gallery };
  const current = usable.filter((p) => p.current);
  if (current.length === 1) return { ok: true, picture: current[0], gallery: facts.gallery };
  return { ok: false, reason: "ambiguous" };
}

export interface CapturePlan {
  /** The visible part of the drawn photograph, in whole viewport CSS pixels. */
  clip: { left: number; top: number; width: number; height: number };
  /** Output pixels per CSS pixel: never more than the picture's own pixels allow. */
  outputDensity: number;
  /** Chrome's screenshot scale (its output is CSS size × scale × device pixel ratio). */
  clipScale: number;
  partlyOffScreen: boolean;
  lowSourceResolution: boolean;
}

export function planCapture(p: PictureFacts, devicePixelRatio: number, limits = { maxSide: MAX_OUTPUT_SIDE, maxDensity: MAX_DENSITY }): CapturePlan {
  const box = p.visible;
  const left = Math.ceil(box.left);
  const top = Math.ceil(box.top);
  const clip = { left, top, width: Math.max(1, Math.floor(box.left + box.width) - left), height: Math.max(1, Math.floor(box.top + box.height) - top) };
  const outputDensity = Math.min(p.sourceDensity, limits.maxDensity, limits.maxSide / Math.max(clip.width, clip.height));
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1;
  return {
    clip,
    outputDensity,
    clipScale: outputDensity / dpr,
    partlyOffScreen: box.width * box.height < 0.98 * p.drawn.width * p.drawn.height,
    lowSourceResolution: Math.min(p.naturalWidth, p.naturalHeight) < LOW_SOURCE_SIDE || p.sourceDensity < 1,
  };
}

// ------------------------------------------------------------ resource addresses

/** Hosts Alibaba.com serves product pictures from. Only these are offered as "open the original picture" links. */
export function isAlibabaImageHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "alicdn.com" || h.endsWith(".alicdn.com") || h === "alibaba.com" || h.endsWith(".alibaba.com");
}

/**
 * A picture address as the page gave it, made absolute: protocol-relative
 * addresses become https. Inline data and blob addresses are not recorded.
 */
export function normalizeImageUrl(raw: string | null | undefined, base?: string): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!v || v.length > 2048 || /^(data|blob|javascript):/i.test(v)) return null;
  try {
    const u = new URL(v.startsWith("//") ? `https:${v}` : v, base);
    if (!/^(https?|file):$/.test(u.protocol)) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** An address the person can safely be offered as a link: https on an Alibaba image host. */
export function linkableImageUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && isAlibabaImageHost(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

export function parseSrcset(srcset: string | null | undefined, base?: string): { url: string; descriptor: string | null }[] {
  if (typeof srcset !== "string" || !srcset.trim()) return [];
  const out: { url: string; descriptor: string | null }[] = [];
  for (const part of srcset.split(/,(?=\s*(?:https?:|\/\/|[^\s,]))/)) {
    const [address, descriptor] = part.trim().split(/\s+/, 2);
    const url = normalizeImageUrl(address, base);
    if (url) out.push({ url, descriptor: descriptor && /^\d+(\.\d+)?[wx]$/.test(descriptor) ? descriptor : null });
    if (out.length >= 12) break;
  }
  return out;
}

/** What the page says about the chosen picture. Recorded for the person's review; nothing is fetched. */
export interface PageImage {
  /** The address the browser actually displays (currentSrc), absolute. */
  url: string | null;
  src: string | null;
  srcset: { url: string; descriptor: string | null }[];
  naturalWidth: number;
  naturalHeight: number;
  loaded: boolean;
  slideIndex: number | null;
  slideCount: number;
  /** The gallery container the picture was found in. */
  gallerySelector: string;
  identification: "active_gallery_slide";
}

export function describePageImage(raw: { currentSrc?: unknown; src?: unknown; srcset?: unknown; naturalWidth?: unknown; naturalHeight?: unknown; complete?: unknown; baseURI?: unknown }, picture: PictureFacts, gallery: NonNullable<PageFacts["gallery"]>): PageImage {
  const base = typeof raw.baseURI === "string" ? raw.baseURI : undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  const naturalWidth = n(raw.naturalWidth);
  const naturalHeight = n(raw.naturalHeight);
  return {
    url: normalizeImageUrl(typeof raw.currentSrc === "string" ? raw.currentSrc : null, base),
    src: normalizeImageUrl(typeof raw.src === "string" ? raw.src : null, base),
    srcset: parseSrcset(typeof raw.srcset === "string" ? raw.srcset : null, base),
    naturalWidth,
    naturalHeight,
    loaded: raw.complete === true && naturalWidth > 0,
    slideIndex: picture.slideIndex,
    slideCount: gallery.slideCount,
    gallerySelector: gallery.selector,
    identification: "active_gallery_slide",
  };
}

// ------------------------------------------------------------ capture records

export type CaptureMethod = "gallery_element" | "largest_visible_element" | "legacy_largest_visible";

/** How a screenshot was taken; kept in the session journal and summarised in the product's notes. */
export interface CaptureDetails {
  method: CaptureMethod;
  /** "active_slide" for current captures; the other values appear only in journals written by earlier versions. */
  selection: "active_slide" | "gallery" | "gallery_ambiguous" | "no_gallery_context" | "legacy";
  cssWidth: number;
  cssHeight: number;
  devicePixelRatio: number;
  outputDensity: number;
  naturalWidth: number | null;
  naturalHeight: number | null;
  overlaysHidden: number;
  overlaysKept: number;
  partlyOffScreen: boolean;
  lowSourceResolution: boolean;
}

/** Plain-language points for the person reviewing a screenshot. */
export function captureWarnings(d: CaptureDetails | null | undefined): string[] {
  if (!d) return [];
  const out: string[] = [];
  if (d.selection !== "active_slide") out.push("This picture was captured by an earlier method that did not confirm the gallery picture. Check it carefully.");
  if (d.partlyOffScreen) out.push("Only part of the picture was on screen. Scroll so the whole photo shows and add it again for a complete picture.");
  if (d.lowSourceResolution) out.push(`The page's own picture is small${d.naturalWidth && d.naturalHeight ? ` (${d.naturalWidth}×${d.naturalHeight})` : ""}; it was kept at that size, not enlarged.`);
  return out;
}

export function describeCapture(d: CaptureDetails, width: number, height: number): string {
  const where = d.selection === "active_slide" ? "the product gallery's shown picture" : d.method === "gallery_element" ? "the product gallery's main picture" : "the largest picture on screen";
  const source = d.naturalWidth && d.naturalHeight ? ` from a ${d.naturalWidth}×${d.naturalHeight} source` : "";
  const hidden = d.overlaysHidden > 0 ? `; ${d.overlaysHidden} page control${d.overlaysHidden === 1 ? "" : "s"} hidden only while capturing` : "";
  return `${where}, ${width}×${height} px${source}${hidden}`;
}

export const NOT_IDENTIFIED: Record<NotIdentified, string> = {
  gallery_not_found: "The product gallery was not recognised on this page, so no picture was taken. You can attach a photo yourself.",
  not_loaded: "The product photo had not finished loading. Wait until it shows in that tab and add it again, or attach a photo yourself.",
  no_active_image: "No gallery picture was fully visible. Scroll so the main photo shows completely (not covered or half off screen) and add it again, or attach a photo yourself.",
  ambiguous: "More than one gallery picture looked active, so none was taken. Stop on one photo and add it again, or attach a photo yourself.",
};

export type ScreenshotProblem = "covered" | "page_changing" | "unverified";

export const SCREENSHOT_PROBLEM: Record<ScreenshotProblem, string> = {
  covered: "Something large covered part of the gallery picture, so no screenshot is offered. Use the picture's own file, or close what covers it and add the product again.",
  page_changing: "The gallery picture kept moving while it was being captured (for example a slideshow), so no screenshot is offered. Stop on the photo and add it again, or use the picture's own file.",
  unverified: "The screenshot could not be confirmed to show only the gallery picture, so it is not offered. Use the picture's own file instead.",
};

// ------------------------------------------------------------ page scripts

/** Shared helpers for the page scripts (plain JavaScript, no page globals touched). */
const HELPERS = `
  const W = globalThis;
  const SEL = { root: ${JSON.stringify(GALLERY_ROOT)}, view: ${JSON.stringify(GALLERY_VIEW)}, slide: ${JSON.stringify(GALLERY_SLIDE)}, image: ${JSON.stringify(GALLERY_IMAGE)}, current: ${JSON.stringify(CURRENT_IMAGE)} };
  const frameOf = (img) => img.closest('[data-testid="main-image-media-frame"]') || img.parentElement;
  const area = (el) => { const b = el.getBoundingClientRect(); return b.width * b.height; };
  /** Visible part of a box after the viewport and every clipping ancestor. */
  const clipBox = (el, box) => {
    let l = Math.max(0, box.left), t = Math.max(0, box.top), r = Math.min(innerWidth, box.left + box.width), b = Math.min(innerHeight, box.top + box.height);
    for (let e = el.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.overflowX !== "visible" || s.overflowY !== "visible" || (s.clipPath && s.clipPath !== "none") || s.contain.includes("paint")) {
        const c = e.getBoundingClientRect();
        if (s.overflowX !== "visible" || s.clipPath !== "none") { l = Math.max(l, c.left); r = Math.min(r, c.right); }
        if (s.overflowY !== "visible" || s.clipPath !== "none") { t = Math.max(t, c.top); b = Math.min(b, c.bottom); }
      }
    }
    return { left: l, top: t, width: Math.max(0, r - l), height: Math.max(0, b - t) };
  };
  /**
   * Share of a grid of points in box where the browser paints img (or its own frame). Small controls in front are
   * allowed. For identification (strict = false) anything else inside the gallery is allowed too: it does not change
   * which slide is shown. For a screenshot (strict = true) only small controls are, since they are hidden first.
   */
  const hits = (img, box, n, strict) => {
    if (box.width <= 0 || box.height <= 0) return 0;
    const frame = frameOf(img);
    const view = img.closest(SEL.view) || img.closest(SEL.root);
    const small = 0.25 * box.width * box.height;
    let ok = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const x = box.left + (i + 0.5) * box.width / n, y = box.top + (j + 0.5) * box.height / n;
      for (const el of document.elementsFromPoint(x, y)) {
        if (el === img || (frame.contains(el) && el.contains(img))) { ok++; break; }
        if (frame.contains(el)) continue; // a control inside the picture's own frame
        if (el.contains(frame)) break; // reached what is behind the picture: it is not painted here
        if (area(el) <= small) continue; // a small control over the picture
        if (!strict && view && view.contains(el)) continue; // part of the gallery itself
        break; // something large covers the picture here (for example the title and price panel)
      }
    }
    return ok / (n * n);
  };
  /**
   * The picture file's own pixel size. For a responsive picture chosen from srcset by width, browsers report
   * naturalWidth corrected for density (a 960 px file shown for 452 CSS px reports 452); the chosen candidate's
   * descriptor gives the file's real width.
   */
  const pixelSize = (img) => {
    let w = img.naturalWidth, h = img.naturalHeight;
    const set = img.getAttribute("srcset"), cur = img.currentSrc;
    if (set && cur && w > 0 && h > 0) {
      for (const part of set.split(/,\\s+/)) {
        const bits = part.trim().split(/\\s+/);
        let abs = null;
        try { abs = new URL(bits[0], document.baseURI).href; } catch (e) { continue; }
        if (abs !== cur) continue;
        const m = /^(\\d+(?:\\.\\d+)?)([wx])$/.exec(bits[1] || "");
        if (m) { const k = m[2] === "w" ? Number(m[1]) / w : Number(m[1]); w = Math.round(w * k); h = Math.round(h * k); }
        break;
      }
    }
    return [w, h];
  };`;

/** Measures the gallery's pictures. Read-only apart from remembering the list in this isolated world. */
export const GATHER = `(() => {${HELPERS}
  if (typeof W.__vfsaRestore === "function") { try { W.__vfsaRestore(); } catch (e) {} }
  W.__vfsaPictures = [];
  const root = document.querySelector(SEL.root);
  const view = root ? (root.querySelector(SEL.view) || root) : document.querySelector(SEL.view);
  const viewport = { width: innerWidth, height: innerHeight };
  const devicePixelRatio = window.devicePixelRatio || 1;
  if (!view) return { viewport, devicePixelRatio, gallery: null, pictures: [] };
  const slides = Array.from(view.querySelectorAll(SEL.slide));
  let imgs = Array.from(view.querySelectorAll(SEL.image));
  if (imgs.length === 0) imgs = Array.from(view.querySelectorAll(SEL.current));
  W.__vfsaPictures = imgs;
  const px = (v) => parseFloat(v) || 0;
  const pos = (v, free) => { const m = /^(-?[\\d.]+)%$/.exec(v || ""); return m ? free * Number(m[1]) / 100 : /^-?[\\d.]+px$/.test(v || "") ? parseFloat(v) : free / 2; };
  const pictures = imgs.map((img, index) => {
    const r = img.getBoundingClientRect();
    const s = getComputedStyle(img);
    const cx = r.left + px(s.borderLeftWidth) + px(s.paddingLeft), cy = r.top + px(s.borderTopWidth) + px(s.paddingTop);
    const cw = Math.max(0, r.width - px(s.borderLeftWidth) - px(s.paddingLeft) - px(s.borderRightWidth) - px(s.paddingRight));
    const ch = Math.max(0, r.height - px(s.borderTopWidth) - px(s.paddingTop) - px(s.borderBottomWidth) - px(s.paddingBottom));
    const size = pixelSize(img);
    const nw = size[0], nh = size[1];
    let dw = cw, dh = ch, density = 0;
    if (nw > 0 && nh > 0 && cw > 0 && ch > 0) {
      const fit = s.objectFit;
      if (fit === "contain" || fit === "scale-down") { let k = Math.min(cw / nw, ch / nh); if (fit === "scale-down") k = Math.min(1, k); dw = nw * k; dh = nh * k; density = 1 / k; }
      else if (fit === "cover") { density = 1 / Math.max(cw / nw, ch / nh); }
      else if (fit === "none") { dw = Math.min(cw, nw); dh = Math.min(ch, nh); density = 1; }
      else density = Math.min(nw / cw, nh / ch);
    }
    const op = (s.objectPosition || "50% 50%").split(/\\s+/);
    const drawn = { left: cx + pos(op[0], cw - dw), top: cy + pos(op[1] || "50%", ch - dh), width: dw, height: dh };
    let shown = s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0;
    if (shown && typeof img.checkVisibility === "function") shown = img.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const visible = clipBox(img, drawn);
    const slide = img.closest(SEL.slide);
    const slideHidden = Boolean(slide && (slide.getAttribute("aria-hidden") === "true" || slide.hasAttribute("inert") || (slide.closest("[aria-hidden='true']") !== null)));
    return {
      index, complete: img.complete, naturalWidth: nw, naturalHeight: nh, drawn, visible, sourceDensity: density, shown,
      hitFraction: shown ? hits(img, visible, 7, false) : 0,
      slideIndex: slide ? slides.indexOf(slide) + 1 : null, slideHidden, current: img.closest(".current-main-image") !== null,
    };
  });
  return { viewport, devicePixelRatio, gallery: { selector: root ? SEL.root : SEL.view, slideCount: slides.length }, pictures };
})()`;

/** The chosen picture's own addresses and size. Nothing about any other element. */
export function describeScript(index: number): string {
  return `((index) => {${HELPERS}
  const img = W.__vfsaPictures && W.__vfsaPictures[index];
  if (!img || !img.isConnected) return null;
  const size = pixelSize(img);
  return { currentSrc: img.currentSrc, src: img.getAttribute("src") ? img.src : "", srcset: img.getAttribute("srcset") || "", naturalWidth: size[0], naturalHeight: size[1], complete: img.complete, baseURI: document.baseURI };
})(${JSON.stringify(index)})`;
}

/**
 * Hides small controls inside the gallery that are drawn over the chosen
 * picture, and squares rounded corners, for the screenshot only. Returns the
 * clip in page coordinates. Restores itself after 4 s if never told to.
 */
export function prepareScript(index: number, clip: CapturePlan["clip"]): string {
  return `((index, clip) => {${HELPERS}
  if (typeof W.__vfsaRestore === "function") { try { W.__vfsaRestore(); } catch (e) {} }
  const img = W.__vfsaPictures && W.__vfsaPictures[index];
  if (!img || !img.isConnected) return { ok: false };
  const view = img.closest(SEL.view) || img.closest(SEL.root);
  const changes = [];
  const remember = (el, prop, value) => {
    const c = { el, prop, value: el.style.getPropertyValue(prop), priority: el.style.getPropertyPriority(prop), attribute: el.getAttribute("style") };
    el.style.setProperty(prop, value, "important");
    c.ours = el.getAttribute("style");
    changes.push(c);
  };
  const restore = () => {
    for (const c of changes.splice(0).reverse()) {
      try {
        if (c.el.getAttribute("style") === c.ours) {
          if (c.attribute === null) c.el.removeAttribute("style"); else c.el.setAttribute("style", c.attribute);
        } else {
          if (c.value) c.el.style.setProperty(c.prop, c.value, c.priority); else c.el.style.removeProperty(c.prop);
        }
      } catch (e) {}
    }
    clearTimeout(W.__vfsaTimer);
    W.__vfsaRestore = null;
    W.__vfsaCheck = null;
    return true;
  };
  W.__vfsaRestore = restore;
  W.__vfsaTimer = setTimeout(restore, 4000);
  try {
    const box = { left: clip.left, top: clip.top, width: clip.width, height: clip.height };
    const small = 0.25 * box.width * box.height;
    const paints = (el) => {
      if (/^(img|svg|canvas|video|picture|button|i|span)$/i.test(el.tagName) && area(el) > 0) return true;
      const s = getComputedStyle(el);
      if (s.backgroundImage !== "none") return true;
      if (!/^(transparent|rgba\\([^)]*,\\s*0\\))$/.test(s.backgroundColor)) return true;
      if ((parseFloat(s.borderTopWidth) || 0) + (parseFloat(s.borderLeftWidth) || 0) > 0 && s.borderTopStyle !== "none") return true;
      if (s.boxShadow && s.boxShadow !== "none") return true;
      for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) return true;
      return false;
    };
    const found = new Set();
    const N = 9;
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
      const x = box.left + (i + 0.5) * box.width / N, y = box.top + (j + 0.5) * box.height / N;
      for (const el of document.elementsFromPoint(x, y)) { if (el === img) break; if (el.contains(img)) continue; found.add(el); }
    }
    const units = new Set();
    let kept = 0;
    for (const el of found) {
      if (!paints(el)) continue;
      // Only the gallery's own controls are ever touched; anything else over the picture is left alone and counted.
      if (!view || !view.contains(el)) { if (area(el) > 0) kept++; continue; }
      let u = el;
      while (u.parentElement && view.contains(u.parentElement) && !u.parentElement.contains(img) && area(u.parentElement) <= small) u = u.parentElement;
      units.add(u);
    }
    const tops = [...units].filter((u) => ![...units].some((v) => v !== u && v.contains(u)));
    let hidden = 0;
    for (const u of tops) { if (area(u) <= small) { remember(u, "visibility", "hidden"); hidden++; } else kept++; }
    // Square rounded corners from the picture up to the gallery view (which clips the carousel), no further.
    const stop = view ? view.parentElement : null;
    for (let e = img, d = 0; e && e !== stop && e !== document.body && d < 12; e = e.parentElement, d++) {
      const s = getComputedStyle(e);
      const round = [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomLeftRadius, s.borderBottomRightRadius].some((v) => v && !/^0(px)?( 0(px)?)?$/.test(v));
      if (round && (e === img || s.overflow !== "visible")) remember(e, "border-radius", "0px");
    }
    const r0 = img.getBoundingClientRect();
    W.__vfsaCheck = { img, box, src: img.currentSrc, rect: [r0.left, r0.top, r0.width, r0.height] };
    const v = W.visualViewport;
    return { ok: true, hidden, kept, page: { x: clip.left + (v ? v.pageLeft : scrollX), y: clip.top + (v ? v.pageTop : scrollY) } };
  } catch (e) { restore(); throw e; }
})(${JSON.stringify(index)}, ${JSON.stringify(clip)})`;
}

/** Two painted frames, so hidden controls are gone from the screen before the screenshot. */
export const NEXT_FRAMES = `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`;

/**
 * The chosen picture is still the same, in the same place, and is what the
 * browser paints across the whole capture area (controls hidden). Returns the
 * hit share, or -1 when the picture changed or moved.
 */
export const VERIFY = `(() => {${HELPERS}
  const c = W.__vfsaCheck;
  if (!c || !c.img.isConnected || !c.img.complete || c.img.currentSrc !== c.src) return -1;
  const r = c.img.getBoundingClientRect();
  if (Math.abs(r.left - c.rect[0]) >= 0.5 || Math.abs(r.top - c.rect[1]) >= 0.5 || Math.abs(r.width - c.rect[2]) >= 0.5 || Math.abs(r.height - c.rect[3]) >= 0.5) return -1;
  return hits(c.img, c.box, 9, true);
})()`;

export const RESTORE = `(() => {
  const W = globalThis;
  if (typeof W.__vfsaRestore === "function") W.__vfsaRestore();
  W.__vfsaPictures = null;
  W.__vfsaCheck = null;
  return true;
})()`;
