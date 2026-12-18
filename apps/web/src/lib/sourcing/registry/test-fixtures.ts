/**
 * TEST-ONLY fixtures for the registry tests: the drawings and PDF writer of test-pdf.ts, saved products to replay,
 * and controlled stand-ins for GPT-6 Luna and SigLIP 2.
 */
export * from "./test-pdf";

// ---------------------------------------------------------------- saved products and controlled models (TEST-ONLY)

import { mkdir as mkdirFs, writeFile as writeFileFs } from "node:fs/promises";
import { CHAIR_A, CHAIR_B, CHAIR_C, drawChair, drawTable, encode } from "./test-pdf";
import { join as joinPath } from "node:path";
import { vi } from "vitest";
import { liveShapedManifest } from "../discovery/curated/test-fixtures";
import { COMMIT, fakeResponse } from "../shortlisting/test-fixtures";
import type { EmbedRequest, EnvironmentResponse } from "../shortlisting/protocol";
import type { ImageSimilarityRunner } from "../shortlisting/embedding-client";
import { OpenAIVisionClient, type ResponsesParseFn } from "../understanding/openai/vision-client";

/** Saved (replayed) chair and table products with photos, prices and minimum orders, as observed on `capturedAt`. */
export async function writeSavedFurniture(local: string, capturedAt: string) {
  const dir = joinPath(local, "candidates");
  await mkdirFs(joinPath(dir, "saved-furniture"), { recursive: true });
  const products = [
    { id: "1000000000001", title: "[TEST] Oak Dining Chair, slatted back", pic: drawChair({ ...CHAIR_A, seed: 7, seat: [170, 116, 70] }), price: 42, moq: 50 },
    { id: "1000000000002", title: "[TEST] Walnut Dining Chair", pic: drawChair({ ...CHAIR_B, seed: 8 }), price: 55, moq: 100 },
    { id: "1000000000003", title: "[TEST] Dining Chair with arms", pic: drawChair({ ...CHAIR_C, seed: 9 }), price: 61, moq: 20 },
    { id: "1000000000004", title: "[TEST] Solid Wood Coffee Table", pic: drawTable([180, 140, 96], [70, 50, 36], 360, 360, 5), price: 120, moq: 10 },
  ];
  for (const p of products) await writeFileFs(joinPath(dir, "saved-furniture", `${p.id}.png`), await encode(p.pic));
  const manifest = liveShapedManifest({
    caseId: "saved-furniture",
    suppliers: [{ ref: "s1", name: "[TEST] Example Furniture Co., Ltd.", profileUrl: "https://testshop.en.alibaba.com/" }],
    candidates: products.map((p) => ({
      listingUrl: `https://www.alibaba.com/product-detail/TEST-Furniture_${p.id}.html`,
      marketplaceProductId: p.id,
      title: p.title,
      images: [{ localPath: `saved-furniture/${p.id}.png`, role: "primary" as const }],
      supplierRef: "s1",
      price: { min: p.price, max: p.price, currency: "USD", unit: "piece" },
      minimumOrder: { quantity: p.moq, unit: "piece" },
      capturedAt,
    })),
  });
  manifest.capture = { ...manifest.capture, capturedAt };
  await writeFileFs(joinPath(dir, "saved-furniture.json"), JSON.stringify(manifest, null, 2));
  return products;
}

/** A controlled GPT-6 Luna (the real client class over a fake `responses.parse`) answering in call order. */
export function fakeLunaQueue(answers: unknown[]) {
  const queue = [...answers];
  const parse = vi.fn(async () => {
    const r = queue.shift();
    if (!r) throw new Error("[TEST] unexpected extra analysis request");
    return { id: `resp_test_${parse.mock.calls.length}`, model: "gpt-6-luna", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "{}", parsed: r }] }], output_parsed: r, usage: { input_tokens: 1000, output_tokens: 300, total_tokens: 1300, output_tokens_details: { reasoning_tokens: 50 } } };
  });
  vi.spyOn(OpenAIVisionClient, "fromApiKey").mockImplementation((_k: string, model?: string) => new OpenAIVisionClient({ parse: parse as unknown as ResponsesParseFn, model: model ?? "gpt-6-luna" }));
  return parse;
}

/** A controlled local SigLIP 2 for identity checks: `score` gives the cosine for (reference picture, other picture). */
export function fakeIdentitySiglip(score: (reference: { sha256: string; path: string }, other: { sha256: string; path: string }) => number | Promise<number>, revision = COMMIT): ImageSimilarityRunner & { embeds: EmbedRequest[] } {
  const embeds: EmbedRequest[] = [];
  return {
    embeds,
    async embed(request) {
      embeds.push(request);
      const scores: Record<string, number> = {};
      for (const g of request.groups) scores[g.id] = await score(request.reference, g.images[0]);
      const res = fakeResponse(request, scores);
      return { ...res, model: { ...res.model, revision } };
    },
    async environment(model): Promise<EnvironmentResponse> {
      return { status: "ok", runtime: {}, imageFormats: {}, device: { auto: "cpu", reason: "test" }, model: { id: model.id, cached: true, revision } };
    },
  };
}
