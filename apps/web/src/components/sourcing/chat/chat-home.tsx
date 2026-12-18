import Link from "next/link";
import type { ConversationSummary } from "@/lib/sourcing/registry/view";
import { Icon } from "../primitives";
import { Composer } from "./composer";

/**
 * The start of the sourcing workspace: one input for a photo, several photos or a whole PDF catalogue, and the
 * conversations kept from before. Sending is the only thing to do; recognising furniture seen before, finding,
 * comparing and recommending products happen by themselves.
 */
export function ChatHome({ conversations, example }: { conversations: ConversationSummary[]; example: { href: string; label: string } | null }) {
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-10">
      <section className="space-y-5 pt-4 sm:pt-10">
        <h1 className="font-serif text-4xl leading-tight text-ink sm:text-5xl">Find furniture that looks like yours.</h1>
        <p className="max-w-2xl text-lg text-ink-soft">
          Send a photo, several photos or a PDF catalogue. Each piece of furniture is recognised, compared with products and ranked for you. Furniture you&apos;ve sent before is recognised, and its earlier results are reused.
        </p>
        <Composer conversationId={null} />
        {example ? (
          <p className="text-sm text-muted">
            Or{" "}
            <Link href={example.href} className="text-accent underline-offset-4 hover:underline">
              {example.label}
            </Link>
            .
          </p>
        ) : null}
      </section>
      <section aria-labelledby="conversations" className="space-y-4">
        <h2 id="conversations" className="font-serif text-2xl text-ink">
          Your conversations
        </h2>
        {conversations.length ? (
          <ul className="grid gap-3 sm:grid-cols-2">
            {conversations.map((c) => (
              <li key={c.conversationId}>
                <Link href={`/sourcing/chat/${c.conversationId}`} className="flex gap-3 rounded-2xl border border-line bg-paper p-4 hover:border-ink">
                  <span className="flex shrink-0 -space-x-3">
                    {c.previews.length ? (
                      c.previews.slice(0, 3).map((p) => (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img key={p} src={p} alt="" className="h-12 w-12 rounded-xl border-2 border-paper bg-sand object-cover" />
                      ))
                    ) : (
                      <span className="flex h-12 w-12 items-center justify-center rounded-xl bg-sand">
                        <Icon name="image" className="h-5 w-5 text-muted" />
                      </span>
                    )}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-ink">{c.title}</span>
                    <span className="block text-sm text-muted">
                      {c.furniture} piece{c.furniture === 1 ? "" : "s"} of furniture · {new Date(c.updatedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
                      {c.working ? " · working…" : ""}
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-ink-soft">Nothing yet. Your conversations stay here, so you can come back to earlier catalogues and their results.</p>
        )}
      </section>
    </div>
  );
}
