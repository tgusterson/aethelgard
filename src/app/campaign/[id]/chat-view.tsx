"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { Turn } from "@/lib/schema";

interface ChatViewProps {
  campaignId: string;
  campaignName: string;
  sceneTitle: string;
  initialTurns: Turn[];
}

export function ChatView({ campaignId, campaignName, sceneTitle, initialTurns }: ChatViewProps) {
  const [turns, setTurns] = useState<Turn[]>(initialTurns);
  const [streamingText, setStreamingText] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Scroll the true document bottom, not a marker element into view — the fixed input bar
    // sits outside normal flow, so scrollIntoView on a zero-height marker doesn't account for
    // the bottom padding reserved to clear it, leaving the last line of text hidden underneath.
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
  }, [turns, streamingText]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const message = input.trim();
    if (!message || isStreaming) return;

    setError(null);
    setTurns((prev) => [...prev, { role: "player", text: message }]);
    setInput("");
    setIsStreaming(true);
    setStreamingText("");

    try {
      const res = await fetch(`/api/campaigns/${campaignId}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      });

      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "Something went wrong.");
        setIsStreaming(false);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let full = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        full += decoder.decode(value, { stream: true });
        setStreamingText(full);
      }

      if (full.trim()) {
        setTurns((prev) => [...prev, { role: "gm", text: full.trim() }]);
      }
    } catch {
      setError("Lost connection mid-scene. Your last action was saved — try sending again.");
    } finally {
      setStreamingText("");
      setIsStreaming(false);
    }
  }

  const showPlaceholder = turns.length === 0 && !isStreaming;

  return (
    <div className="flex min-h-screen flex-col">
      <header className="mx-auto w-full max-w-[72ch] px-6 pt-6">
        <Link
          href="/"
          className="font-serif text-base [font-variant:small-caps] tracking-wide text-ink hover:text-brass"
        >
          Æthelgard
        </Link>
        <p className="mt-1 font-sans text-xs text-ink-soft">
          {campaignName} — {sceneTitle}
        </p>
      </header>

      <main className="mx-auto w-full max-w-[72ch] flex-1 px-6 pb-40 pt-10">
        {showPlaceholder && (
          <p className="text-ink-faint italic">The story hasn&rsquo;t begun. Type your first action below.</p>
        )}

        {turns.map((turn, i) =>
          turn.role === "gm" ? (
            <div key={i} className="gm-prose">
              {turn.text.split(/\n{2,}/).map((para, j) => (
                <p key={j}>{para}</p>
              ))}
            </div>
          ) : (
            <div key={i} className="player-turn">
              <span className="mb-1 block font-sans text-xs uppercase tracking-wide text-ink-faint">You</span>
              <p className="font-serif text-base italic leading-relaxed text-ink-soft">{turn.text}</p>
            </div>
          )
        )}

        {isStreaming && (
          <div className="gm-prose">
            {streamingText.length === 0
              ? (
                <p className="text-ink-faint">
                  <span className="cursor-blink" />
                </p>
              )
              : streamingText.split(/\n{2,}/).map((para, j, arr) => (
                <p key={j}>
                  {para}
                  {j === arr.length - 1 && <span className="cursor-blink" />}
                </p>
              ))}
          </div>
        )}

        {error && <p className="font-sans text-sm text-accent">{error}</p>}
      </main>

      <form
        onSubmit={handleSubmit}
        className="fixed inset-x-0 bottom-0 bg-gradient-to-t from-paper via-paper/90 to-transparent pb-5 pt-9"
      >
        <div className="mx-auto flex w-full max-w-[72ch] items-center gap-3 border-t border-line px-6 pt-3">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="What do you do?"
            disabled={isStreaming}
            autoFocus
            className="flex-1 bg-transparent py-1.5 font-serif text-base italic text-ink placeholder:text-ink-faint focus:outline-none disabled:opacity-50"
          />
          <span className="whitespace-nowrap font-sans text-xs text-ink-faint">↵ send</span>
        </div>
      </form>
    </div>
  );
}
