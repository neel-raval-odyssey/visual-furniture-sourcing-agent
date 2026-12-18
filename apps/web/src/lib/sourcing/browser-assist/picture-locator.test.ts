import { describe, expect, it } from "vitest";
import {
  captureWarnings,
  chooseMainPicture,
  describeCapture,
  describePageImage,
  describeScript,
  GATHER,
  linkableImageUrl,
  normalizeImageUrl,
  parseSrcset,
  planCapture,
  prepareScript,
  type CaptureDetails,
  type PageFacts,
  type PictureFacts,
} from "./picture-locator";

/** Measurements as GATHER reports them for the observed Alibaba.com gallery (four slides, 452 CSS px wide). */
const slide = (n: number, over: Partial<PictureFacts> = {}): PictureFacts => {
  const left = 40 + (n - 1) * 452; // slides side by side: only slide 1 is inside the gallery's clip
  const shownHere = n === 1;
  return {
    index: n - 1,
    complete: true,
    naturalWidth: 960,
    naturalHeight: 960,
    drawn: { left, top: 120, width: 452, height: 452 },
    visible: shownHere ? { left, top: 120, width: 452, height: 452 } : { left: 492, top: 120, width: 0, height: 452 },
    sourceDensity: 960 / 452,
    shown: true,
    hitFraction: shownHere ? 1 : 0,
    slideIndex: n,
    slideHidden: !shownHere,
    current: true,
    ...over,
  };
};
const gallery = { selector: "#productImageMain", slideCount: 4 };
const page = (pictures: PictureFacts[], devicePixelRatio = 2): PageFacts => ({ viewport: { width: 1280, height: 813 }, devicePixelRatio, gallery, pictures });

describe("identifying the gallery's shown picture", () => {
  it("chooses the shown slide, not the neighbouring slides clipped beside it", () => {
    expect(chooseMainPicture(page([1, 2, 3, 4].map((n) => slide(n))))).toMatchObject({ ok: true, picture: { slideIndex: 1 } });
  });

  it("rejects the live failure: a neighbouring slide inside the viewport but covered by the price panel", () => {
    // What went wrong on product 11000004200656: slide 2 measured fully inside the viewport, but the gallery clips
    // it and the title and price panel is what is painted there. Clipping and the hit test now both rule it out.
    const neighbour = slide(2, { slideHidden: false, visible: { left: 492, top: 120, width: 452, height: 452 }, hitFraction: 0 });
    const shown = slide(1);
    expect(chooseMainPicture(page([shown, neighbour]))).toMatchObject({ ok: true, picture: { slideIndex: 1 } });
    // Even unclipped and unmarked, a picture the browser does not paint is never chosen.
    expect(chooseMainPicture(page([neighbour]))).toEqual({ ok: false, reason: "no_active_image" });
  });

  it("fails closed when the gallery is not on the page, instead of looking elsewhere", () => {
    expect(chooseMainPicture({ ...page([]), gallery: null })).toEqual({ ok: false, reason: "gallery_not_found" });
  });

  it("fails closed when two pictures look active", () => {
    const a = slide(1);
    const b = slide(1, { index: 9, slideIndex: 2 });
    expect(chooseMainPicture(page([a, b]))).toEqual({ ok: false, reason: "ambiguous" });
    // Unless exactly one of them is the gallery's current main image.
    expect(chooseMainPicture(page([a, { ...b, current: false }]))).toMatchObject({ ok: true, picture: { index: 0 } });
  });

  it("waits for an unloaded or placeholder picture, and ignores hidden or partly covered ones", () => {
    expect(chooseMainPicture(page([slide(1, { complete: false, naturalWidth: 0, naturalHeight: 0, sourceDensity: 0 })]))).toEqual({ ok: false, reason: "not_loaded" });
    expect(chooseMainPicture(page([slide(1, { naturalWidth: 1, naturalHeight: 1, sourceDensity: 1 / 452 })]))).toEqual({ ok: false, reason: "not_loaded" });
    expect(chooseMainPicture(page([slide(1, { shown: false })]))).toEqual({ ok: false, reason: "no_active_image" });
    expect(chooseMainPicture(page([slide(1, { hitFraction: 0.85 })]))).toEqual({ ok: false, reason: "no_active_image" });
    expect(chooseMainPicture(page([slide(1, { visible: { left: 40, top: 700, width: 452, height: 113 } })]))).toEqual({ ok: false, reason: "no_active_image" });
  });

  it("measures only inside the observed gallery containers", () => {
    for (const selector of ["#productImageMain", '[data-testid="product-image-view"]', '[role="group"][aria-roledescription="slide"]', '[data-testid="main-image-media-frame"] [data-testid="media-image"] img', ".current-main-image img"]) expect(GATHER).toContain(JSON.stringify(selector));
    expect(GATHER).not.toMatch(/document\.images|textContent|innerText|cookie|localStorage/);
  });

  it("keeps regular-expression escapes intact in the page scripts", () => {
    // Inside a template literal, a lone backslash is dropped: "\s" would silently become "s".
    for (const script of [GATHER, describeScript(0), prepareScript(0, { left: 0, top: 0, width: 10, height: 10 })]) {
      expect(() => new Function(script)).not.toThrow();
      expect(script).not.toMatch(/split\(\/,s\+\/\)|\(d\+\(\?:|\[\^s,\]/);
    }
    expect(GATHER).toContain("split(/,\\s+/)");
    expect(GATHER).toContain("/^(\\d+(?:\\.\\d+)?)([wx])$/");
  });
});

describe("what the page says about the picture", () => {
  it("records the displayed address, made absolute, and its responsive variants", () => {
    const raw = {
      currentSrc: "//s.alicdn.com/@sc04/kf/A086e588d142142518636babf17141cccq.png_960x960q80.jpg",
      src: "https://s.alicdn.com/@sc04/kf/A086e588d142142518636babf17141cccq.png_480x480q80.jpg",
      srcset: "//s.alicdn.com/@sc04/kf/A086e588d142142518636babf17141cccq.png_480x480q80.jpg 480w, //s.alicdn.com/@sc04/kf/A086e588d142142518636babf17141cccq.png_960x960q80.jpg 960w",
      naturalWidth: 960,
      naturalHeight: 960,
      complete: true,
      baseURI: "https://www.alibaba.com/product-detail/Wooden-Coffee-Table_11000004200656.html",
    };
    expect(describePageImage(raw, slide(1), gallery)).toEqual({
      url: "https://s.alicdn.com/@sc04/kf/A086e588d142142518636babf17141cccq.png_960x960q80.jpg",
      src: "https://s.alicdn.com/@sc04/kf/A086e588d142142518636babf17141cccq.png_480x480q80.jpg",
      srcset: [
        { url: "https://s.alicdn.com/@sc04/kf/A086e588d142142518636babf17141cccq.png_480x480q80.jpg", descriptor: "480w" },
        { url: "https://s.alicdn.com/@sc04/kf/A086e588d142142518636babf17141cccq.png_960x960q80.jpg", descriptor: "960w" },
      ],
      naturalWidth: 960,
      naturalHeight: 960,
      loaded: true,
      slideIndex: 1,
      slideCount: 4,
      gallerySelector: "#productImageMain",
      identification: "active_gallery_slide",
    });
  });

  it("offers a link only for https addresses on Alibaba's picture hosts", () => {
    expect(linkableImageUrl("https://s.alicdn.com/@sc04/kf/x.jpg")).toBe("https://s.alicdn.com/@sc04/kf/x.jpg");
    expect(linkableImageUrl("http://s.alicdn.com/x.jpg")).toBeNull();
    expect(linkableImageUrl("https://alicdn.com.example.net/x.jpg")).toBeNull();
    expect(linkableImageUrl("file:///tmp/x.png")).toBeNull();
    expect(normalizeImageUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeImageUrl("data:image/png;base64,AAAA")).toBeNull();
    expect(normalizeImageUrl("blob:https://www.alibaba.com/1")).toBeNull();
    expect(normalizeImageUrl("x".repeat(3000))).toBeNull();
    expect(normalizeImageUrl("/kf/a.jpg", "https://www.alibaba.com/product-detail/a_1.html")).toBe("https://www.alibaba.com/kf/a.jpg");
    expect(parseSrcset("a.jpg 1x, b.jpg 2x", "https://s.alicdn.com/kf/")).toEqual([
      { url: "https://s.alicdn.com/kf/a.jpg", descriptor: "1x" },
      { url: "https://s.alicdn.com/kf/b.jpg", descriptor: "2x" },
    ]);
  });
});

describe("screenshot resolution", () => {
  it("follows the picture's own pixels on any display, never enlarging", () => {
    expect(planCapture(slide(1), 2)).toMatchObject({ clip: { left: 40, top: 120, width: 452, height: 452 }, outputDensity: 960 / 452, clipScale: 960 / 452 / 2, lowSourceResolution: false });
    expect(planCapture(slide(1), 1).clipScale).toBeCloseTo(960 / 452);
    const small = slide(1, { naturalWidth: 300, naturalHeight: 300, sourceDensity: 300 / 452 });
    const plan = planCapture(small, 2);
    expect(Math.round(plan.clip.width * plan.outputDensity)).toBe(300);
    expect(plan.lowSourceResolution).toBe(true);
  });

  it("crops to whole pixels of the visible picture and caps very large output", () => {
    const p = slide(1, { visible: { left: 40.4, top: 120.6, width: 452, height: 452 }, sourceDensity: 12, naturalWidth: 5400, naturalHeight: 5400 });
    const plan = planCapture(p, 1);
    expect(plan.clip).toEqual({ left: 41, top: 121, width: 451, height: 451 });
    expect(plan.outputDensity).toBe(4);
    expect(planCapture(slide(1, { visible: { left: 40, top: 120, width: 452, height: 200 } }), 1).partlyOffScreen).toBe(true);
  });
});

describe("what the person is told about a screenshot", () => {
  const details = (over: Partial<CaptureDetails> = {}): CaptureDetails => ({
    method: "gallery_element",
    selection: "active_slide",
    cssWidth: 452,
    cssHeight: 452,
    devicePixelRatio: 2,
    outputDensity: 2.12,
    naturalWidth: 960,
    naturalHeight: 960,
    overlaysHidden: 2,
    overlaysKept: 0,
    partlyOffScreen: false,
    lowSourceResolution: false,
    ...over,
  });

  it("describes a verified screenshot without warnings", () => {
    expect(captureWarnings(details())).toEqual([]);
    expect(describeCapture(details(), 960, 960)).toBe("the product gallery's shown picture, 960×960 px from a 960×960 source; 2 page controls hidden only while capturing");
  });

  it("flags captures from earlier methods, partial and small pictures", () => {
    expect(captureWarnings(details({ selection: "gallery_ambiguous" }))[0]).toMatch(/earlier method/);
    expect(captureWarnings(details({ partlyOffScreen: true, lowSourceResolution: true, naturalWidth: 300, naturalHeight: 300 })).join(" ")).toMatch(/Only part.*\(300×300\); it was kept at that size, not enlarged/);
  });
});
