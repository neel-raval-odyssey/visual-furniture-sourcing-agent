import { currentOwner, REGISTRY_ID } from "@/lib/sourcing/registry/store";
import { conversationView } from "@/lib/sourcing/registry/view";
import { denyUnlessLocal, localPaths } from "@/lib/sourcing/ui/local-access";

export const runtime = "nodejs";

type Params = { params: Promise<{ conversationId: string }> };

/** One conversation as the page shows it: messages, documents, real job progress and furniture cards. Reads files only. */
export async function GET(request: Request, { params }: Params) {
  const denied = denyUnlessLocal(request);
  if (denied) return denied;
  const { conversationId } = await params;
  if (!REGISTRY_ID.test(conversationId)) return Response.json({ error: "invalid_request" }, { status: 400 });
  const view = await conversationView(localPaths(), currentOwner(), conversationId);
  if (!view) return Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  return Response.json(view, { headers: { "Cache-Control": "no-store" } });
}
