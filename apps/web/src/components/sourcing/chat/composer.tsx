"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "../primitives";

export const COMPOSER_ACCEPT = "image/png,image/jpeg,image/webp,application/pdf,.pdf";

/**
 * The conversation's single input: a photo, several photos or PDF catalogues (drop them or choose them), with an
 * optional message. Sending uploads them; everything after that happens by itself. Text alone narrows the results
 * already shown (no model is needed for that).
 */
export function Composer({ conversationId, onSent, placeholder }: { conversationId: string | null; onSent?: () => void; placeholder?: string }) {
  const router = useRouter();
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [previews, setPreviews] = useState<(string | null)[]>([]);
  const [text, setText] = useState("");
  const [drag, setDrag] = useState(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => () => previews.forEach((p) => p && URL.revokeObjectURL(p)), [previews]);

  function add(list: FileList | null) {
    if (!list?.length) return;
    const next = [...files, ...Array.from(list)].slice(0, 50);
    setFiles(next);
    setPreviews(next.map((f) => (f.type.startsWith("image/") ? URL.createObjectURL(f) : null)));
    setProblem(null);
  }
  function remove(i: number) {
    const next = files.filter((_, k) => k !== i);
    setFiles(next);
    setPreviews(next.map((f) => (f.type.startsWith("image/") ? URL.createObjectURL(f) : null)));
    if (input.current) input.current.value = "";
  }

  async function send() {
    if (sending || (!files.length && !text.trim())) return;
    setSending(true);
    setProblem(null);
    const form = new FormData();
    for (const f of files) form.append("files", f);
    if (text.trim()) form.append("text", text.trim());
    form.append("requestId", crypto.randomUUID());
    if (conversationId) form.append("conversationId", conversationId);
    try {
      const res = await fetch("/api/sourcing/conversations", { method: "POST", body: form });
      const body = (await res.json().catch(() => ({}))) as { conversationId?: string; message?: string };
      if (!res.ok || !body.conversationId) {
        setProblem(body.message ?? `That didn't go through (${res.status}).`);
        return;
      }
      setFiles([]);
      setPreviews([]);
      setText("");
      if (input.current) input.current.value = "";
      if (!conversationId) router.push(`/sourcing/chat/${body.conversationId}`);
      else onSent?.();
    } catch {
      setProblem("The local server could not be reached.");
    } finally {
      setSending(false);
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      onDragOver={(e) => {
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        add(e.dataTransfer.files);
      }}
      className={`rounded-2xl border bg-paper p-3 shadow-sm transition-colors ${drag ? "border-accent bg-accent-soft" : "border-line-strong"}`}
    >
      {files.length ? (
        <ul className="mb-3 flex flex-wrap gap-2" aria-label="Files to send">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className="flex items-center gap-2 rounded-xl border border-line bg-ivory py-1 pl-1 pr-2 text-sm">
              {previews[i] ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={previews[i]!} alt="" className="h-10 w-10 rounded-lg object-cover" />
              ) : (
                <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-sand text-xs font-medium text-ink-soft">PDF</span>
              )}
              <span className="max-w-[12rem] truncate text-ink">{f.name}</span>
              <button type="button" onClick={() => remove(i)} className="rounded-full p-1 text-muted hover:text-ink" aria-label={`Remove ${f.name}`}>
                <Icon name="close" className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-end gap-2">
        <label htmlFor={inputId} className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-full border border-line text-ink-soft hover:border-ink hover:text-ink" title="Add photos or a PDF catalogue">
          <Icon name="upload" className="h-5 w-5" />
          <span className="sr-only">Add photos or a PDF catalogue</span>
        </label>
        <input ref={input} id={inputId} type="file" multiple accept={COMPOSER_ACCEPT} className="sr-only" onChange={(e) => add(e.target.files)} />
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          rows={1}
          placeholder={placeholder ?? "Add photos or a PDF catalogue"}
          aria-label="Message"
          className="min-h-11 flex-1 resize-none rounded-xl bg-transparent px-2 py-2.5 text-base text-ink placeholder:text-muted focus:outline-none"
        />
        <button
          type="submit"
          disabled={sending || (!files.length && !text.trim())}
          className="inline-flex min-h-11 items-center gap-2 rounded-full bg-ink px-5 text-sm font-medium text-paper hover:bg-ink-soft disabled:cursor-not-allowed disabled:opacity-40"
        >
          {sending ? "Sending…" : files.length ? "Send" : "Ask"}
        </button>
      </div>
      {problem ? (
        <p role="alert" className="mt-2 px-2 text-sm text-bad">
          {problem}
        </p>
      ) : (
        <p className="mt-2 px-2 text-xs text-muted">PNG, JPEG or WebP photos up to 10 MB each, PDF catalogues up to 60 MB · kept privately on this computer</p>
      )}
    </form>
  );
}
