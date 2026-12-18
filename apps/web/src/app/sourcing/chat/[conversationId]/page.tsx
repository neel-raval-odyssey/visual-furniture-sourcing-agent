import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ConversationWorkspace } from "@/components/sourcing/chat/conversation-workspace";
import { currentOwner, REGISTRY_ID } from "@/lib/sourcing/registry/store";
import { conversationView } from "@/lib/sourcing/registry/view";
import { localPaths } from "@/lib/sourcing/ui/local-access";
import { localPageAllowed } from "@/lib/sourcing/ui/page-gate";

export const metadata: Metadata = { title: "Sourcing conversation" };

/** One sourcing conversation. Rendering reads files only; the page refreshes itself while work runs. */
export default async function ConversationPage({ params }: { params: Promise<{ conversationId: string }> }) {
  if (!(await localPageAllowed())) return null;
  const { conversationId } = await params;
  if (!REGISTRY_ID.test(conversationId)) notFound();
  const view = await conversationView(localPaths(), currentOwner(), conversationId);
  if (!view) notFound();
  return <ConversationWorkspace initial={view} />;
}
