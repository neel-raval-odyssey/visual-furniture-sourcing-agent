import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { CdpError, pipeConnection, type CdpConnection } from "./cdp";
import { chooseMainPicture, describePageImage, describeScript, GATHER, MIN_HIT_FRACTION_AT_CAPTURE, NEXT_FRAMES, planCapture, prepareScript, RESTORE, VERIFY, type CaptureDetails, type NotIdentified, type PageFacts, type PageImage, type ScreenshotProblem } from "./picture-locator";

/**
 * The dedicated, visible Chrome window used by the supervised browser
 * assistant, and the only things the application ever does with it:
 *
 * - open it on Alibaba.com's home page when the person asks;
 * - list the addresses and titles of its open tabs (browser metadata, no
 *   page content and no network request);
 * - on the person's explicit "Add this product" for one tab, identify the
 *   product gallery's shown picture (see picture-locator.ts), read that one
 *   picture's own address and size, and, when its area is confirmed to show
 *   nothing else, take a screenshot of it at up to its own resolution with
 *   the gallery's small controls hidden for that moment (rendered pixels;
 *   nothing is downloaded);
 * - close it.
 *
 * It never clicks, types, scrolls, navigates, uploads or reads cookies on
 * Alibaba.com. The person does all searching, signing in and browsing.
 * Chrome is started without automation flags and nothing tries to hide that
 * a debugging connection exists; if Alibaba.com asks for a check, the person
 * answers it.
 *
 * The browser profile (and therefore any sign-in) lives outside the project,
 * in a folder only this window uses; its location and contents are never
 * written to project records.
 */

export interface BrowserPage {
  targetId: string;
  url: string;
  title: string;
}

export interface CapturedPicture {
  bytes: Uint8Array;
  /** Actual output size in pixels (read from the PNG). */
  width: number;
  height: number;
  details: CaptureDetails;
}

/** The outcome of "Add this product" for one tab. */
export type CaptureOutcome =
  /** The gallery's shown picture could not be identified reliably: nothing is offered. */
  | { found: false; reason: NotIdentified }
  /** The picture was identified; a screenshot is offered only when its area was confirmed to show nothing else. */
  | { found: true; image: PageImage; picture: CapturedPicture | null; screenshotProblem: ScreenshotProblem | null };

export interface BrowserDriver {
  readonly open: boolean;
  listPages(): Promise<BrowserPage[]>;
  /** The product gallery's shown picture in that tab: what the page says about it, and a verified screenshot when possible. */
  captureMainPicture(targetId: string): Promise<CaptureOutcome>;
  close(): Promise<void>;
}

export type Availability = { ok: true } | { ok: false; reason: string };

export interface BrowserLauncher {
  availability(): Availability;
  launch(startUrl: string): Promise<BrowserDriver>;
}

export const ALIBABA_HOME = "https://www.alibaba.com/";

const CHROME_PATHS: Record<string, string[]> = {
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
  linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"],
  win32: ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"],
};

export function findChrome(env: Record<string, string | undefined> = process.env, platform: string = process.platform): string | null {
  if (env.VFSA_CHROME_PATH) return existsSync(env.VFSA_CHROME_PATH) ? env.VFSA_CHROME_PATH : null;
  return (CHROME_PATHS[platform] ?? []).find((p) => existsSync(p)) ?? null;
}

/** The dedicated profile folder: outside the project, so cookies can never end up in project files. */
export function profileDir(repoRoot: string, env: Record<string, string | undefined> = process.env): { ok: true; dir: string } | { ok: false; reason: string } {
  const dir = env.VFSA_BROWSER_PROFILE_DIR ? resolve(env.VFSA_BROWSER_PROFILE_DIR) : join(homedir(), ".vfsa", "alibaba-browser-profile");
  const rel = relative(resolve(repoRoot), dir);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return { ok: false, reason: "The browser profile folder must be outside the project, so sign-in data never enters project files." };
  }
  return { ok: true, dir };
}

/** Matches the product-photo limit of the product list (10 MB), with a margin. */
const MAX_PICTURE_BYTES = 9_500_000;
const round = (n: number) => Math.round(n * 100) / 100;

function pngSize(bytes: Uint8Array) {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) throw new CdpError("The browser returned an unexpected screenshot");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export class ChromeDriver implements BrowserDriver {
  constructor(
    private readonly cdp: CdpConnection,
    private readonly kill: () => void,
  ) {}

  get open() {
    return !this.cdp.closed;
  }

  async listPages(): Promise<BrowserPage[]> {
    const { targetInfos } = await this.cdp.send<{ targetInfos: { targetId: string; type: string; url: string; title: string }[] }>("Target.getTargets");
    return targetInfos.filter((t) => t.type === "page").map((t) => ({ targetId: t.targetId, url: t.url, title: t.title }));
  }

  async captureMainPicture(targetId: string): Promise<CaptureOutcome> {
    // Show the chosen tab in the dedicated window: a hidden tab is not painted, so it cannot be measured or captured.
    await this.cdp.send("Target.activateTarget", { targetId });
    const { sessionId } = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    try {
      const { frameTree } = await this.cdp.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree", {}, sessionId);
      const { executionContextId } = await this.cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "vfsa-picture-locator", grantUniveralAccess: false }, sessionId);
      const evaluate = async <T>(expression: string, awaitPromise = false): Promise<T> => {
        const r = await this.cdp.send<{ result: { value?: T }; exceptionDetails?: unknown }>("Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true, awaitPromise }, sessionId);
        if (r.exceptionDetails) throw new CdpError("The page script could not run");
        return r.result.value as T;
      };
      const screenshot = async (clip: { x: number; y: number; width: number; height: number; scale: number }) => {
        const shot = await this.cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip }, sessionId, 20_000);
        const bytes = new Uint8Array(Buffer.from(shot.data, "base64"));
        return { bytes, ...pngSize(bytes) };
      };

      let image: PageImage | null = null;
      let problem: ScreenshotProblem = "unverified";
      for (let attempt = 0; attempt < 2; attempt++) {
        const facts = await evaluate<PageFacts>(GATHER);
        if (!facts || !Array.isArray(facts.pictures)) throw new CdpError("The gallery could not be measured");
        const choice = chooseMainPicture(facts);
        if (!choice.ok) {
          // Identified on a first attempt but not on the second: the gallery moved.
          if (image) return { found: true, image, picture: null, screenshotProblem: "page_changing" };
          return { found: false, reason: choice.reason };
        }
        const described = await evaluate<Record<string, unknown> | null>(describeScript(choice.picture.index));
        if (!described) continue;
        const current = describePageImage(described, choice.picture, choice.gallery);
        if (image && image.url !== current.url) {
          problem = "page_changing";
          image = current;
          continue;
        }
        image = current;
        let plan = planCapture(choice.picture, facts.devicePixelRatio);
        try {
          const prepared = await evaluate<{ ok: boolean; hidden?: number; kept?: number; page?: { x: number; y: number } }>(prepareScript(choice.picture.index, plan.clip));
          if (!prepared.ok || !prepared.page) {
            problem = "page_changing";
            continue;
          }
          if ((prepared.kept ?? 0) > 0) return { found: true, image, picture: null, screenshotProblem: "covered" };
          await evaluate(NEXT_FRAMES, true);
          const before = await evaluate<number>(VERIFY);
          if (before < 0) {
            problem = "page_changing";
            continue;
          }
          if (before < MIN_HIT_FRACTION_AT_CAPTURE) return { found: true, image, picture: null, screenshotProblem: "covered" };
          let shot = await screenshot({ x: prepared.page.x, y: prepared.page.y, width: plan.clip.width, height: plan.clip.height, scale: plan.clipScale });
          if (shot.bytes.length > MAX_PICTURE_BYTES) {
            // Very detailed photographs: a smaller, still un-enlarged capture.
            plan = { ...plan, outputDensity: plan.outputDensity * 0.7, clipScale: plan.clipScale * 0.7 };
            shot = await screenshot({ x: prepared.page.x, y: prepared.page.y, width: plan.clip.width, height: plan.clip.height, scale: plan.clipScale });
          }
          const after = await evaluate<number>(VERIFY);
          if (after < 0) {
            problem = "page_changing";
            continue;
          }
          if (after < MIN_HIT_FRACTION_AT_CAPTURE) return { found: true, image, picture: null, screenshotProblem: "covered" };
          const p = choice.picture;
          return {
            found: true,
            image,
            screenshotProblem: null,
            picture: {
              bytes: shot.bytes,
              width: shot.width,
              height: shot.height,
              details: {
                method: "gallery_element",
                selection: "active_slide",
                cssWidth: plan.clip.width,
                cssHeight: plan.clip.height,
                devicePixelRatio: facts.devicePixelRatio,
                outputDensity: round(shot.width / plan.clip.width),
                naturalWidth: p.naturalWidth,
                naturalHeight: p.naturalHeight,
                overlaysHidden: prepared.hidden ?? 0,
                overlaysKept: 0,
                partlyOffScreen: plan.partlyOffScreen,
                lowSourceResolution: plan.lowSourceResolution,
              },
            },
          };
        } finally {
          // Always put the page back, including after a failed screenshot.
          await evaluate(RESTORE).catch(() => undefined);
        }
      }
      return image ? { found: true, image, picture: null, screenshotProblem: problem } : { found: false, reason: "no_active_image" };
    } finally {
      await this.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (!this.open) return;
    await this.cdp.send("Browser.close", {}, undefined, 5_000).catch(() => undefined);
    this.cdp.close();
    this.kill();
  }
}

export function chromeLauncher(repoRoot: string, env: Record<string, string | undefined> = process.env): BrowserLauncher {
  return {
    availability() {
      if (!findChrome(env)) return { ok: false, reason: "Google Chrome was not found on this computer (set VFSA_CHROME_PATH to its location)." };
      const profile = profileDir(repoRoot, env);
      return profile.ok ? { ok: true } : profile;
    },
    async launch(startUrl: string) {
      const chrome = findChrome(env);
      const profile = profileDir(repoRoot, env);
      if (!chrome) throw new CdpError("Google Chrome was not found on this computer.");
      if (!profile.ok) throw new CdpError(profile.reason);
      await mkdir(/* turbopackIgnore: true */ profile.dir, { recursive: true, mode: 0o700 }); // outside the project by design
      const child = spawn(/* turbopackIgnore: true */ chrome, ["--remote-debugging-pipe", `--user-data-dir=${profile.dir}`, "--no-first-run", "--no-default-browser-check", "--new-window", startUrl], {
        stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
        detached: false,
      });
      const toChrome = child.stdio[3] as Writable;
      const fromChrome = child.stdio[4] as Readable;
      const cdp = pipeConnection({
        write: (chunk) => toChrome.write(chunk),
        onData: (listener) => fromChrome.on("data", listener),
        onClose: (listener) => {
          child.once("exit", listener);
          fromChrome.once("close", listener);
        },
        end: () => toChrome.end(),
      });
      child.once("error", () => cdp.close());
      const driver = new ChromeDriver(cdp, () => {
        if (child.exitCode === null) child.kill();
      });
      try {
        await cdp.send("Browser.getVersion", {}, undefined, 20_000);
      } catch (error) {
        await driver.close();
        throw error;
      }
      return driver;
    },
  };
}
