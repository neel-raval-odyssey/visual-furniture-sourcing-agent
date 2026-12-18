import { ChatHome } from "@/components/sourcing/chat/chat-home";
import { currentOwner } from "@/lib/sourcing/registry/store";
import { listConversations } from "@/lib/sourcing/registry/view";
import { localPaths } from "@/lib/sourcing/ui/local-access";
import { localPageAllowed } from "@/lib/sourcing/ui/page-gate";
import { getFeaturedExample, resultsHref } from "@/lib/sourcing/ui/simple";

/** The sourcing workspace: one input for photos and catalogues, and the conversations kept from before. Reads files only. */
export default async function SourcingStart() {
  if (!(await localPageAllowed())) return null;
  const paths = localPaths();
  const [conversations, example] = await Promise.all([listConversations(paths, currentOwner()), getFeaturedExample(paths)]);
  return <ChatHome conversations={conversations} example={example ? { href: resultsHref(example.caseId, example.runId), label: "explore an example result" } : null} />;
}
