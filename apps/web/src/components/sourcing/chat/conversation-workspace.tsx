"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { ConversationView, ItemCard, JobView, ProductCard } from "@/lib/sourcing/registry/view";
import { Icon } from "../primitives";
import { Composer } from "./composer";

const POLL_MS = 2000;
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "");

/**
 * A sourcing conversation: what was sent, real progress (read from the saved job journals), and one card per piece
 * of furniture with its recommendations. It refreshes itself while work is running; there is nothing to approve.
 */
export function ConversationWorkspace({ initial }: { initial: ConversationView }) {
  const [view, setView] = useState(initial);
  const busy = view.working || view.items.some((i) => i.state === "working");

  const refresh = useCallback(async () => {
    const next = (await fetch(`/api/sourcing/conversations/${initial.conversationId}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null)) as ConversationView | null;
    if (next) setView(next);
  }, [initial.conversationId]);

  // Set up on every run of the effect and cleaned up by it (safe when React runs effects twice in development).
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [busy, refresh]);

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <Link href="/sourcing" className="inline-flex min-h-10 items-center gap-1 text-sm text-muted hover:text-ink">
            <Icon name="back" className="h-4 w-4" /> All conversations
          </Link>
          <h1 className="font-serif text-3xl text-ink sm:text-4xl">{view.title}</h1>
          <p className="text-sm text-muted">Started {day(view.createdAt)}</p>
        </div>
      </div>

      <ol className="flex flex-col gap-4" aria-label="Conversation">
        {view.messages.map((m) => (
          <li key={m.messageId} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
            <div className={`max-w-[42rem] rounded-2xl px-4 py-3 ${m.role === "user" ? "bg-ink text-paper" : "border border-line bg-paper text-ink"}`}>
              {m.documents?.length ? (
                <ul className="mb-2 flex flex-wrap gap-2" aria-label="Files sent">
                  {m.documents.map((d) => (
                    <li key={d.documentId} className={`flex items-center gap-2 rounded-xl px-2 py-1 text-sm ${m.role === "user" ? "bg-ink-soft" : "bg-sand"}`}>
                      {d.kind === "pdf" ? <span className="rounded bg-paper px-1.5 py-0.5 text-[11px] font-semibold text-ink">PDF</span> : null}
                      {d.previews.slice(0, 3).map((p) => (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img key={p} src={p} alt="" className="h-9 w-9 rounded-md object-cover" />
                      ))}
                      <span>
                        {d.name}
                        {d.pages ? ` · ${d.pages} page${d.pages === 1 ? "" : "s"}` : ""}
                        {d.rejected ? ` · not used: ${d.rejected}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {m.text ? <p className="whitespace-pre-wrap text-[15px] leading-relaxed">{m.text}</p> : null}
              <p className={`mt-1 text-[11px] ${m.role === "user" ? "text-paper/70" : "text-muted"}`}>{day(m.at)}</p>
            </div>
          </li>
        ))}
      </ol>

      {view.jobs.filter((j) => j.state !== "finished").map((j) => (
        <Progress key={j.ingestionId} job={j} />
      ))}

      {view.filter ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted">Showing:</span>
          {view.filter.category ? <Chip>{view.filter.category}s</Chip> : null}
          {view.filter.maxPrice !== null ? <Chip>price ≤ {view.filter.currency ?? ""} {view.filter.maxPrice}</Chip> : null}
          {view.filter.maxMoq !== null ? <Chip>minimum order ≤ {view.filter.maxMoq}</Chip> : null}
          {view.filter.verifiedOnly ? <Chip>design-checked only</Chip> : null}
          {view.filter.sort !== "relevance" ? <Chip>{view.filter.sort === "price" ? "cheapest first" : "smallest minimum order first"}</Chip> : null}
        </div>
      ) : null}

      {view.items.length ? (
        <section aria-labelledby="furniture" className="space-y-4">
          <h2 id="furniture" className="font-serif text-2xl text-ink">
            Your furniture
          </h2>
          <p className="flex items-start gap-2 rounded-xl border border-line bg-sand px-3 py-2 text-sm text-ink-soft">
            <Icon name="info" className="mt-0.5 h-4 w-4 shrink-0 text-muted" />
            <span>
              <strong className="font-medium text-ink">Products saved on this computer, not a live Alibaba.com search.</strong> Live search is not switched on yet; prices and minimum orders are as listed on the date shown.
            </span>
          </p>
          <div className="grid gap-4 md:grid-cols-2 [&>*]:min-w-0">
            {view.items.map((it) => (
              <Item key={it.itemId} item={it} />
            ))}
          </div>
        </section>
      ) : null}

      <div className="sticky bottom-3 z-10">
        <Composer conversationId={view.conversationId} onSent={() => void refresh()} placeholder="Add photos, or narrow results (e.g. “under 50 dollars”)" />
      </div>
    </div>
  );
}

/** Where the furniture was seen, each place once (with how many times it was sent there). */
function seenInText(seen: ItemCard["seenIn"]): string {
  const counts = new Map<string, number>();
  for (const s of seen) {
    const k = `${s.documentName}${s.page ? ` p${s.page}` : ""}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => (n > 1 ? `${k} (×${n})` : k)).join(" · ");
}

function Chip({ children }: { children: React.ReactNode }) {
  return <span className="rounded-full border border-line bg-paper px-3 py-1 text-ink-soft">{children}</span>;
}

function Progress({ job }: { job: JobView }) {
  return (
    <section aria-label="Progress" className="rounded-2xl border border-line bg-paper p-4">
      <p className="flex items-center gap-2 font-medium text-ink">
        <span className="h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent motion-reduce:animate-none" aria-hidden />
        {job.pictures ? `Working on ${job.pictures} furniture picture${job.pictures === 1 ? "" : "s"}: ${job.done} done` : "Reading your files…"}
      </p>
      {job.steps.length ? (
        <ul className="mt-3 grid gap-1.5 text-sm sm:grid-cols-2">
          {job.steps.map((s) => (
            <li key={s.key} className="flex items-start gap-2 text-ink-soft">
              <Icon name={s.state === "done" ? "check" : s.state === "failed" ? "alert" : "clock"} className={`mt-0.5 h-4 w-4 shrink-0 ${s.state === "done" ? "text-ok" : s.state === "failed" ? "text-bad" : "text-muted"}`} />
              <span>
                {s.label}
                {s.detail ? <span className="block text-xs text-muted">{s.detail}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function Item({ item }: { item: ItemCard }) {
  return (
    <article className="flex min-w-0 flex-col gap-3 overflow-hidden rounded-2xl border border-line bg-paper p-4">
      <div className="flex gap-3">
        {item.thumbnailUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={item.thumbnailUrl} alt={`Your furniture: ${item.title}`} className="h-20 w-20 shrink-0 rounded-xl bg-sand object-cover" />
        ) : null}
        <div className="min-w-0">
          <h3 className="font-serif text-xl text-ink">{item.title}</h3>
          <p className={`text-sm ${item.state === "failed" ? "text-bad" : item.state === "ready" ? "text-ink-soft" : "text-muted"}`}>
            {item.state === "working" ? <span className="mr-1.5 inline-block h-2.5 w-2.5 animate-pulse rounded-full bg-accent motion-reduce:animate-none" aria-hidden /> : null}
            {item.stateText}
          </p>
          <p className="mt-1 text-xs text-muted">{seenInText(item.seenIn)}</p>
          {item.seenBefore ? <p className="mt-1 text-xs text-ok">{item.seenBefore}</p> : null}
          {item.possibleDuplicateOf.length ? <p className="mt-1 text-xs text-muted">Looks like other furniture you have; kept separate because a similar look doesn&apos;t prove it&apos;s the same product.</p> : null}
        </div>
      </div>
      {item.products.length ? (
        <ul className="grid min-w-0 gap-2">
          {item.products.map((p) => (
            <Product key={p.listingId} p={p} />
          ))}
        </ul>
      ) : null}
      {item.hiddenByFilter ? <p className="text-xs text-muted">{item.hiddenByFilter} more hidden by your filter.</p> : null}
      {item.resultsHref ? (
        <Link href={item.resultsHref} className="inline-flex min-h-10 items-center gap-1 self-start text-sm font-medium text-accent underline-offset-4 hover:underline">
          See all {item.totalProducts} compared products <Icon name="forward" className="h-4 w-4" />
        </Link>
      ) : null}
    </article>
  );
}

function Product({ p }: { p: ProductCard }) {
  return (
    <li className="flex min-w-0 gap-3 rounded-xl border border-line p-2">
      {p.imageUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={p.imageUrl} alt="" className="h-16 w-16 shrink-0 rounded-lg bg-sand object-cover" />
      ) : (
        <span className="flex h-16 w-16 shrink-0 items-center justify-center rounded-lg bg-sand text-[11px] text-muted">No photo</span>
      )}
      <div className="min-w-0 text-sm">
        <p className="truncate font-medium text-ink" title={p.title}>
          {p.title}
        </p>
        <p className="text-xs text-muted">
          {p.verdict.kind === "verified" ? `Detailed design check: ${p.verdict.index ?? "—"}/100` : p.verdict.kind === "visual" ? `Visual similarity rank ${p.verdict.rank ?? "—"} (not design-checked yet)` : "No photo to compare"}
        </p>
        <p className="text-xs text-ink-soft">
          {p.price ? (
            <>
              {p.price.text}
              <Stamp asOf={p.price.asOf} fresh={p.price.fresh} />
            </>
          ) : (
            "Price not listed"
          )}
          {" · "}
          {p.moq ? (
            <>
              MOQ {p.moq.text}
              <Stamp asOf={p.moq.asOf} fresh={p.moq.fresh} />
            </>
          ) : (
            "MOQ not listed"
          )}
        </p>
        <p className="text-xs text-ink-soft">
          {p.supplier ? p.supplier.name : "Supplier not listed"} ·{" "}
          <a href={p.listingUrl} target="_blank" rel="noopener noreferrer" className="text-accent underline-offset-4 hover:underline">
            Alibaba listing
          </a>
        </p>
      </div>
    </li>
  );
}

function Stamp({ asOf, fresh }: { asOf: string | null; fresh: boolean }) {
  if (!asOf) return null;
  return <span className={`ml-1 ${fresh ? "text-muted" : "text-warn"}`}>{fresh ? `(as of ${day(asOf)})` : `(as of ${day(asOf)}, may have changed)`}</span>;
}
