import { rm } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as conversationsPOST, GET as conversationsGET } from "../../../app/api/sourcing/conversations/route";
import { GET as conversationGET } from "../../../app/api/sourcing/conversations/[conversationId]/route";
import { GET as imageGET } from "../../../app/api/sourcing/registry/image/[occurrenceId]/route";
import { whenIngestionsIdle } from "@/lib/sourcing/registry/ingest";
import { listRecords, type Occurrence } from "@/lib/sourcing/registry/store";
import { CHAIR_A, CHAIR_B, buildPdf, drawChair, encode, fakeLunaQueue, RAW, writeSavedFurniture } from "@/lib/sourcing/registry/test-fixtures";
import { conversationView, type ConversationView } from "@/lib/sourcing/registry/view";
import { PythonImageSimilarityRunner } from "@/lib/sourcing/shortlisting/embedding-client";
import { fakeSiglip } from "@/lib/sourcing/ui/intake/test-fixtures";
import { localRequest, makeUiRepo } from "@/lib/sourcing/ui/test-fixtures";
import { ChatHome } from "./chat-home";
import { COMPOSER_ACCEPT } from "./composer";
import { ConversationWorkspace } from "./conversation-workspace";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

/** The conversation routes and pages over the TEST-ONLY repository, with a controlled Luna and SigLIP. */

const fetchSpy = vi.fn();
let ctx: Awaited<ReturnType<typeof makeUiRepo>>;
beforeEach(async () => {
  ctx = await makeUiRepo({ run: false });
  await writeSavedFurniture(ctx.local, "2026-10-01T00:00:00.000Z");
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubEnv("VFSA_LOCAL_SOURCING_UI", "1");
  vi.stubEnv("VFSA_REPO_ROOT", ctx.root);
  vi.stubEnv("OPENAI_API_KEY", "sk-test-never-sent");
  vi.stubEnv("VFSA_AUTONOMOUS_ANALYSIS", "1");
  const f = fakeSiglip();
  vi.spyOn(PythonImageSimilarityRunner.prototype, "embed").mockImplementation((r) => f.embed(r));
  vi.spyOn(PythonImageSimilarityRunner.prototype, "environment").mockImplementation((m) => f.environment(m));
});
afterEach(async () => {
  await whenIngestionsIdle();
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(ctx.root, { recursive: true, force: true });
});

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, " ");

async function post(files: { name: string; bytes: Buffer; type: string }[], extra: Record<string, string> = {}, init: { origin?: string } = {}) {
  const form = new FormData();
  for (const f of files) form.append("files", new File([new Uint8Array(f.bytes)], f.name, { type: f.type }));
  form.append("requestId", extra.requestId ?? crypto.randomUUID());
  for (const [k, v] of Object.entries(extra)) if (k !== "requestId") form.append(k, v);
  return conversationsPOST(localRequest("/api/sourcing/conversations", { method: "POST", body: form, ...init }));
}

describe("conversation routes", () => {
  it("accept photos and catalogues locally, idempotently, and serve the result to the page", async () => {
    fakeLunaQueue([RAW.chairA, RAW.chairB]);
    expect((await post([], { text: "hi" }, { origin: "http://evil.example" })).status).toBe(403);
    const pdf = buildPdf([{ kind: "rgb", picture: drawChair(CHAIR_A) }], [{ draw: [{ image: 0, x: 40, y: 300, w: 300, h: 300 }] }]);
    const requestId = crypto.randomUUID();
    const first = await post([{ name: "catalogue.pdf", bytes: pdf, type: "application/pdf" }, { name: "chair.jpg", bytes: await encode(drawChair(CHAIR_B), "jpeg"), type: "image/jpeg" }], { requestId });
    expect(first.status).toBe(201);
    const body = (await first.json()) as { conversationId: string; ingestionId: string };
    // A refresh or double submit with the same request id changes nothing.
    expect((await post([{ name: "catalogue.pdf", bytes: pdf, type: "application/pdf" }], { requestId })).status).toBe(200);
    await whenIngestionsIdle();
    const view = (await (await conversationGET(localRequest(`/api/sourcing/conversations/${body.conversationId}`), { params: Promise.resolve({ conversationId: body.conversationId }) })).json()) as ConversationView;
    expect(view.items.map((i) => i.state)).toEqual(["ready", "ready"]);
    expect(view.messages[0].documents?.map((d) => [d.name, d.kind, d.pages])).toEqual([["catalogue.pdf", "pdf", 1], ["chair.jpg", "photo", null]]);
    const list = (await (await conversationsGET(localRequest("/api/sourcing/conversations"))).json()) as { conversations: { conversationId: string; furniture: number }[] };
    expect(list.conversations).toMatchObject([{ conversationId: body.conversationId, furniture: 2 }]);
    // Pictures are served for this owner only.
    const occ = (await listRecords<Occurrence>(ctx.paths, "local", "occurrence")).find((o) => o.conversationId === body.conversationId)!;
    const img = await imageGET(localRequest(`/api/sourcing/registry/image/${occ.occurrenceId}`), { params: Promise.resolve({ occurrenceId: occ.occurrenceId }) });
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe(occ.image.format === "jpeg" ? "image/jpeg" : "image/png");
    vi.stubEnv("VFSA_OWNER_ID", "acme");
    expect((await imageGET(localRequest(`/api/sourcing/registry/image/${occ.occurrenceId}`), { params: Promise.resolve({ occurrenceId: occ.occurrenceId }) })).status).toBe(404);
    expect((await conversationGET(localRequest(`/api/sourcing/conversations/${body.conversationId}`), { params: Promise.resolve({ conversationId: body.conversationId }) })).status).toBe(404);
  });
});

describe("conversation pages", () => {
  it("show progress, furniture and results with no approval, confirmation or manual-entry control", async () => {
    fakeLunaQueue([RAW.chairA]);
    const res = await post([{ name: "a.png", bytes: await encode(drawChair(CHAIR_A)), type: "image/png" }]);
    const { conversationId } = (await res.json()) as { conversationId: string };
    // While it runs: the persisted journal drives the progress shown.
    const running = (await conversationView(ctx.paths, "local", conversationId))!;
    const during = renderToStaticMarkup(<ConversationWorkspace initial={running} />);
    expect(text(during)).toMatch(/a\.png/);
    await whenIngestionsIdle();
    const view = (await conversationView(ctx.paths, "local", conversationId))!;
    const html = renderToStaticMarkup(<ConversationWorkspace initial={view} />);
    const t = text(html);
    expect(t).toContain("Your furniture");
    expect(t).toContain("Dining chair");
    expect(t).toMatch(/Visual similarity rank 1/);
    expect(t).toMatch(/USD 42 per piece \(as of/);
    expect(t).toContain("Products saved on this computer, not a live Alibaba.com search.");
    expect(t).not.toMatch(/approve|confirm|paid request|enter the product|add products? by hand|supervised/i);
    // The composer takes photos, several photos or catalogues.
    expect(COMPOSER_ACCEPT).toContain("application/pdf");
    expect(html).toMatch(/<input[^>]*type="file"[^>]*multiple/);
    const home = renderToStaticMarkup(<ChatHome conversations={[{ conversationId, title: "a.png", updatedAt: view.updatedAt, documents: 1, furniture: 1, previews: [], working: false }]} example={null} />);
    expect(text(home)).toContain("Send a photo, several photos or a PDF catalogue");
    expect(text(home)).toContain("a.png");
    expect(text(home)).not.toMatch(/approve|confirm/i);
  });
});
