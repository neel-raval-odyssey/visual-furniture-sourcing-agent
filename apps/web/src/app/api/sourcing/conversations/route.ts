import { INGEST_LIMITS, launchIngestion, REQUEST_ID, submit } from "@/lib/sourcing/registry/ingest";
import { currentOwner, REGISTRY_ID } from "@/lib/sourcing/registry/store";
import { listConversations } from "@/lib/sourcing/registry/view";
import { denyUnlessLocal, localPaths } from "@/lib/sourcing/ui/local-access";

export const runtime = "nodejs";

const noStore = { "Cache-Control": "no-store" };

/** The owner's conversations, newest first. Reads files only. */
export async function GET(request: Request) {
  const denied = denyUnlessLocal(request);
  if (denied) return denied;
  return Response.json({ conversations: await listConversations(localPaths(), currentOwner()) }, { headers: noStore });
}

/**
 * Multipart: `files` (photos and/or PDF catalogues, any number up to the limit), optional `text`, a client-made
 * `requestId` (the same id never creates a second job), and `conversationId` to continue a conversation. Files start
 * one durable ingestion job, recorded before this answers and then run in the background; text alone refines the
 * results shown. Nothing here asks the person to approve anything; paid steps stay within the owner's budget.
 */
export async function POST(request: Request) {
  const denied = denyUnlessLocal(request, { mutation: true });
  if (denied) return denied;
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > INGEST_LIMITS.maxTotalBytes + 1024 * 1024) return Response.json({ error: "too_large", message: `At most ${INGEST_LIMITS.maxTotalBytes / 1024 / 1024} MB at a time.` }, { status: 413, headers: noStore });
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: "invalid_request", message: "Send multipart form data." }, { status: 400, headers: noStore });
  }
  const requestId = String(form.get("requestId") ?? "");
  const conversationId = form.get("conversationId") ? String(form.get("conversationId")) : null;
  if (!REQUEST_ID.test(requestId)) return Response.json({ error: "invalid_request", message: "A request id is required." }, { status: 400, headers: noStore });
  if (conversationId && !REGISTRY_ID.test(conversationId)) return Response.json({ error: "invalid_request", message: "Unknown conversation." }, { status: 400, headers: noStore });
  const files = [];
  for (const f of form.getAll("files")) if (f instanceof File) files.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
  const text = form.get("text") ? String(form.get("text")) : null;
  const paths = localPaths();
  const owner = currentOwner();
  const out = await submit(paths, owner, { conversationId, requestId, files, text });
  if (!out.ok) return Response.json({ error: out.code, message: out.message }, { status: out.status, headers: noStore });
  if (out.ingestionId) void launchIngestion(paths, owner, out.ingestionId);
  return Response.json(out, { status: out.reused ? 200 : 201, headers: noStore });
}
