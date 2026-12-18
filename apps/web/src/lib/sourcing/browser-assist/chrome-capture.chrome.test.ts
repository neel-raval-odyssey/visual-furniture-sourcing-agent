import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pipeConnection, type CdpConnection } from "./cdp";
import { ChromeDriver, findChrome, type CapturedPicture, type CaptureOutcome } from "./chrome-driver";
import { PAGES, pageFile, PICTURES, SIDE, SLIDE_TINTS } from "./chrome-fixtures";
import { decodePng } from "./test-png";

/**
 * Real Chrome, local pages only. Opt in with VFSA_REAL_CHROME=1
 * (`pnpm --filter web test:chrome`): the default test run never starts a
 * browser. Chrome runs headless with a throwaway profile, over the same
 * private pipe as the supervised window, on file:// pages; it is given no
 * network address.
 */
const chrome = findChrome();
const enabled = process.env.VFSA_REAL_CHROME === "1" && chrome !== null;

interface Browser {
  cdp: CdpConnection;
  child: ChildProcess;
  profile: string;
  /** Lets a test make one command fail or answer differently. */
  intercept: ((method: string, params: Record<string, unknown>) => unknown) | null;
  driver: ChromeDriver;
}

let dir = "";

function launch(dpr: number): Promise<Browser> {
  const profile = mkdtempSync(join(tmpdir(), "vfsa-chrome-test-"));
  const child = spawn(chrome!, ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--window-size=1280,900", `--force-device-scale-factor=${dpr}`, "about:blank"], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  const toChrome = child.stdio[3] as Writable;
  const fromChrome = child.stdio[4] as Readable;
  const real = pipeConnection({ write: (c) => toChrome.write(c), onData: (l) => fromChrome.on("data", l), onClose: (l) => child.once("exit", l), end: () => toChrome.end() });
  const browser = { cdp: real, child, profile, intercept: null } as Browser;
  const wrapped: CdpConnection = {
    get closed() {
      return real.closed;
    },
    close: () => real.close(),
    async send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs?: number) {
      if (browser.intercept) {
        const answer = browser.intercept(method, params);
        if (answer instanceof Error) throw answer;
        if (answer !== undefined) return answer as T;
      }
      return real.send<T>(method, params, sessionId, timeoutMs);
    },
  };
  browser.driver = new ChromeDriver(wrapped, () => child.kill());
  return real.send("Browser.getVersion", {}, undefined, 20_000).then(() => browser);
}

/** Opens a fixture in a new tab and waits until its pictures have loaded. Test-harness commands, not the driver's. */
async function open(b: Browser, name: string) {
  const { targetId } = await b.cdp.send<{ targetId: string }>("Target.createTarget", { url: `file://${join(dir, pageFile(name))}` });
  const { sessionId } = await b.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const evaluate = async <T>(expression: string) => (await b.cdp.send<{ result: { value: T } }>("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result.value;
  for (let i = 0; i < 100; i++) {
    // A new tab first shows about:blank, which is "complete" with no pictures: wait for the fixture itself.
    if (await evaluate<boolean>(`location.protocol === "file:" && document.readyState === "complete" && document.images.length > 0 && [...document.images].every((i) => i.complete)`)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  /** Inline styles of the gallery, its picture and the controls over it, to prove they are restored exactly. */
  const styles = () => evaluate<(string | null)[]>(`[...document.querySelectorAll("#productImageMain, #productImageMain *, [data-overlay]")].map((e) => e.getAttribute("style"))`);
  return { targetId, evaluate, styles };
}

/**
 * Share of sampled pixels that are a mix of white and the slide's tint, the only colours in that slide's picture.
 * The gallery shows 960 px files at 452 CSS px, a non-integer ratio at which Chrome resamples (a 1-pixel
 * checkerboard blurs to an even mix), so this checks content rather than exact pixels: any price-panel text,
 * other slide, gallery button or rounded corner shows up as a pixel off that line.
 */
function slideColourShare(pic: CapturedPicture, tint: [number, number, number]) {
  const img = decodePng(pic.bytes);
  let ok = 0;
  let n = 0;
  for (let y = 0; y < img.height; y += 5)
    for (let x = 0; x < img.width; x += 5) {
      const px = img.at(x, y);
      n++;
      // Fraction of tint in the mix, from the channel where white and tint differ most.
      const c = [0, 1, 2].reduce((best, i) => (255 - tint[i] > 255 - tint[best] ? i : best), 0);
      const a = (255 - px[c]) / (255 - tint[c]);
      if (a >= -0.05 && a <= 1.05 && [0, 1, 2].every((i) => Math.abs(px[i] - (255 - a * (255 - tint[i]))) <= 14)) ok++;
    }
  return ok / n;
}

const shot = (r: CaptureOutcome): CapturedPicture | null => (r.found ? r.picture : null);
const fileName = (url: string | null | undefined) => (url ? url.slice(url.lastIndexOf("/") + 1) : null);

describe.skipIf(!enabled)("identifying and capturing the gallery picture in real Chrome (local fixtures of the observed Alibaba.com gallery)", () => {
  let retina: Browser;
  let standard: Browser;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "vfsa-capture-fixtures-"));
    for (const [file, bytes] of Object.entries(PICTURES)) writeFileSync(join(dir, file), bytes);
    for (const [name, html] of Object.entries(PAGES)) writeFileSync(join(dir, pageFile(name)), html);
    [retina, standard] = await Promise.all([launch(2), launch(1)]);
  }, 30_000);

  afterAll(async () => {
    for (const b of [retina, standard]) {
      if (!b) continue;
      const exited = b.child.exitCode !== null ? Promise.resolve() : new Promise((r) => b.child.once("exit", r));
      await b.driver.close();
      await exited;
      rmSync(b.profile, { recursive: true, force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("chooses the shown slide, not the neighbouring slides clipped under the price panel, and records its address", async () => {
    const page = await open(retina, "gallery");
    const before = await page.styles();
    const result = await retina.driver.captureMainPicture(page.targetId);
    expect(result).toMatchObject({ found: true, screenshotProblem: null, image: { naturalWidth: 960, naturalHeight: 960, loaded: true, slideIndex: 1, slideCount: 4, gallerySelector: "#productImageMain", identification: "active_gallery_slide" } });
    if (!result.found) return;
    // The responsive variant the browser chose for a 2× display, and both variants on offer.
    expect(fileName(result.image.url)).toBe("slide-1-960.png");
    expect(result.image.srcset.map((c) => [fileName(c.url), c.descriptor])).toEqual([["slide-1-480.png", "480w"], ["slide-1-960.png", "960w"]]);
    const pic = shot(result)!;
    expect(pic.details).toMatchObject({ method: "gallery_element", selection: "active_slide", cssWidth: SIDE, cssHeight: SIDE, devicePixelRatio: 2, naturalWidth: 960, overlaysHidden: 3, overlaysKept: 0 });
    expect(pic.width).toBe(960);
    // Pixel for pixel slide 1: no price panel, no other slide, no gallery buttons, no rounded corners.
    expect(slideColourShare(pic, SLIDE_TINTS[0])).toBeGreaterThan(0.99);
    const img = decodePng(pic.bytes);
    // Corners (squared for the capture) and where the heart button sat show the picture, not white or grey.
    for (const [x, y] of [[1, 1], [958, 958], [900, 70]]) expect(img.at(x, y)[1]).toBeLessThan(200);
    expect(await page.styles()).toEqual(before);
  });

  it("follows the carousel to the slide shown now", async () => {
    for (const [name, slideIndex] of [["third", 3], ["ariaHidden", 2]] as const) {
      const page = await open(retina, name);
      const result = await retina.driver.captureMainPicture(page.targetId);
      expect(result).toMatchObject({ found: true, image: { slideIndex } });
      expect(fileName(result.found ? result.image.url : null)).toBe(`slide-${slideIndex}-960.png`);
      expect(slideColourShare(shot(result)!, SLIDE_TINTS[slideIndex - 1])).toBeGreaterThan(0.99);
    }
  });

  it("records the smaller responsive variant on a standard display, at that variant's own size", async () => {
    const page = await open(standard, "gallery");
    const result = await standard.driver.captureMainPicture(page.targetId);
    expect(fileName(result.found ? result.image.url : null)).toBe("slide-1-480.png");
    expect(result).toMatchObject({ found: true, image: { naturalWidth: 480 }, picture: { width: 480, details: { devicePixelRatio: 1, naturalWidth: 480 } } });
    expect(slideColourShare(shot(result)!, SLIDE_TINTS[0])).toBeGreaterThan(0.99);
  });

  it("captures the right area when the page is scrolled", async () => {
    const page = await open(retina, "gallery");
    await page.evaluate(`(scrollTo(0, 100), true)`);
    const result = await retina.driver.captureMainPicture(page.targetId);
    expect(result).toMatchObject({ found: true, picture: { width: 960 } });
    expect(slideColourShare(shot(result)!, SLIDE_TINTS[0])).toBeGreaterThan(0.99);
    // Mostly scrolled away: what is visible is captured and flagged as partial, still only this slide.
    await page.evaluate(`(scrollTo(0, 420), true)`);
    const partial = await retina.driver.captureMainPicture(page.targetId);
    expect(partial).toMatchObject({ found: true, picture: { details: { partlyOffScreen: true } } });
    expect(slideColourShare(shot(partial)!, SLIDE_TINTS[0])).toBeGreaterThan(0.99);
    // Gone from view: refused, rather than a sliver or a different picture.
    await page.evaluate(`(scrollTo(0, 600), true)`);
    expect(await retina.driver.captureMainPicture(page.targetId)).toEqual({ found: false, reason: "no_active_image" });
  });

  it("keeps a small picture at its own size, not enlarged", async () => {
    const page = await open(retina, "small");
    const result = await retina.driver.captureMainPicture(page.targetId);
    expect(result).toMatchObject({ found: true, image: { naturalWidth: 300 }, picture: { width: 300, details: { lowSourceResolution: true } } });
    expect(slideColourShare(shot(result)!, SLIDE_TINTS[0])).toBeGreaterThan(0.99);
  });

  it("waits for an unloaded picture instead of taking a placeholder or another picture", async () => {
    const page = await open(retina, "lazy");
    expect(await retina.driver.captureMainPicture(page.targetId)).toEqual({ found: false, reason: "not_loaded" });
  });

  it("offers no screenshot of a picture largely covered, but still shows what the page says about it", async () => {
    const page = await open(retina, "covered");
    const before = await page.styles();
    expect(await retina.driver.captureMainPicture(page.targetId)).toMatchObject({ found: true, picture: null, screenshotProblem: "covered", image: { slideIndex: 1, naturalWidth: 960 } });
    expect(await page.styles()).toEqual(before);
  });

  it("does not capture a moving carousel, and leaves the page as it was", async () => {
    const page = await open(retina, "moving");
    const overlays = () => page.evaluate<(string | null)[]>(`[...document.querySelectorAll("[data-overlay]")].map((e) => e.getAttribute("style"))`);
    const before = await overlays();
    const result = await retina.driver.captureMainPicture(page.targetId);
    expect(shot(result)).toBeNull();
    expect(result.found ? result.screenshotProblem : result.reason).toMatch(/page_changing|covered|no_active_image|ambiguous/);
    expect(await overlays()).toEqual(before);
  });

  it("fails closed on a page without the observed gallery: nothing else on the page is taken instead", async () => {
    const page = await open(retina, "unrecognised");
    expect(await retina.driver.captureMainPicture(page.targetId)).toEqual({ found: false, reason: "gallery_not_found" });
  });

  it("restores the page when the screenshot fails", async () => {
    const page = await open(retina, "gallery");
    const before = await page.styles();
    retina.intercept = (method) => (method === "Page.captureScreenshot" ? new Error("injected screenshot failure") : undefined);
    try {
      await expect(retina.driver.captureMainPicture(page.targetId)).rejects.toThrow(/injected/);
    } finally {
      retina.intercept = null;
    }
    expect(await page.styles()).toEqual(before);
    expect(await page.evaluate<boolean>(`[...document.querySelectorAll("[data-overlay]")].every((e) => getComputedStyle(e).visibility === "visible")`)).toBe(true);
  });
});
