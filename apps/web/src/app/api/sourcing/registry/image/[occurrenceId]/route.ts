import { readFile } from "node:fs/promises";
import { imageFile } from "@/lib/sourcing/registry/identity";
import { currentOwner, readRecord, REGISTRY_ID, type Occurrence } from "@/lib/sourcing/registry/store";
import { denyUnlessLocal, localPaths } from "@/lib/sourcing/ui/local-access";

export const runtime = "nodejs";

type Params = { params: Promise<{ occurrenceId: string }> };
const TYPES: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };

/** The picture of one occurrence (an uploaded photo or a photo taken from a catalogue page), for this owner only. */
export async function GET(request: Request, { params }: Params) {
  const denied = denyUnlessLocal(request);
  if (denied) return denied;
  const { occurrenceId } = await params;
  if (!REGISTRY_ID.test(occurrenceId) || !occurrenceId.startsWith("occ-")) return new Response("Not found", { status: 404 });
  const paths = localPaths();
  const owner = currentOwner();
  const occ = await readRecord<Occurrence>(paths, owner, "occurrence", occurrenceId).catch(() => null);
  if (!occ) return new Response("Not found", { status: 404 });
  const bytes = await readFile(imageFile(paths, owner, occ)).catch(() => null);
  if (!bytes) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": TYPES[occ.image.format] ?? "application/octet-stream", "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" } });
}
