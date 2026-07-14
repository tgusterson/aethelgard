"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { RollEntry, Turn } from "@/lib/schema";
// Direct submodule path, never the "@/lib/engine" barrel — that barrel also re-exports
// server-only modules (retrieval.ts, extraction.ts) that pull in Node's fs and would break
// the client bundle. narration-filter.ts has zero dependencies, safe to share as-is.
import { stripMetaLeaks } from "@/lib/engine/narration-filter";
import { SessionLogPanel, type LogData } from "./session-log-panel";

interface ChatViewProps {
  campaignId: string;
  campaignName: string;
  sceneId: string;
  sceneTitle: string;
  initialTurns: Turn[];
  immersiveModeDefault: boolean;
}

function describeRoll(roll: RollEntry): string {
  const outcomeLabel = roll.outcome.replace(/-/g, " ");
  return `Duality — Hope ${roll.hopeDie} · Fear ${roll.fearDie} (+${roll.modifier}) vs ${roll.difficulty} → ${outcomeLabel}`;
}

export function ChatView({ campaignId, campaignName, sceneId, sceneTitle, initialTurns, immersiveModeDefault }: ChatViewProps) {
  const [turns, setTurns] = useState<Turn[]>(initialTurns);
  const [turnRolls, setTurnRolls] = useState<Record<number, RollEntry[]>>({});
  const [streamingText, setStreamingText] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [verbose, setVerbose] = useState(!immersiveModeDefault);
  const [logOpen, setLogOpen] = useState(false);
  const [logData, setLogData] = useState<LogData | null>(null);
  const rollBaselineRef = useRef(0);

  useEffect(() => {
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
  }, [turns, streamingText]);

  useEffect(() => {
    fetchLog().then((data) => {
      if (!data) return;
      rollBaselineRef.current = data.rolls.filter((r) => r.sceneId === sceneId).length;
    });
    // Only ever needs the initial baseline — subsequent fetches happen per-turn or on panel open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function fetchLog(): Promise<LogData | null> {
    const res = await fetch(`/api/campaigns/${campaignId}/log`);
    if (!res.ok) return null;
    const data = (await res.json()) as LogData;
    setLogData(data);
    return data;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const message = input.trim();
    if (!message || isStreaming) return;

    const playerTurnIndex = turns.length;
    const gmTurnIndex = playerTurnIndex + 1;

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
        // Same cleanup the server applies before persisting — see narration-filter.ts. The live
        // typing animation above already showed the raw text; this only affects what gets
        // committed to the visible transcript once the turn is done.
        setTurns((prev) => [...prev, { role: "gm", text: stripMetaLeaks(full.trim()) }]);

        // Correlate rolls to this turn by comparing counts before/after, rather than hacking
        // the plain-text streaming protocol to carry structured data inline.
        const data = await fetchLog();
        if (data) {
          const sceneRolls = data.rolls.filter((r) => r.sceneId === sceneId);
          const newRolls = sceneRolls.slice(rollBaselineRef.current);
          rollBaselineRef.current = sceneRolls.length;
          if (newRolls.length > 0) {
            setTurnRolls((prev) => ({ ...prev, [gmTurnIndex]: newRolls }));
          }
        }
      }
    } catch {
      setError("Lost connection mid-scene. Your last action was saved — try sending again.");
    } finally {
      setStreamingText("");
      setIsStreaming(false);
    }
  }

  const showPlaceholder = turns.length === 0 && !isStreaming;
  const openFlagCount = logData?.auditFlags.filter((f) => f.status === "open").length ?? 0;

  return (
    <div className="flex min-h-screen flex-col">
      <header className="mx-auto flex w-full max-w-[72ch] items-start justify-between px-6 pt-6">
        <div>
          <Link
            href="/"
            className="font-serif text-base [font-variant:small-caps] tracking-wide text-ink hover:text-brass"
          >
            Æthelgard
          </Link>
          <p className="mt-1 font-sans text-xs text-ink-soft">
            {campaignName} — {sceneTitle}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            className={`glyph-btn ${verbose ? "active" : ""}`}
            title={verbose ? "Switch to immersive mode" : "Switch to verbose mode"}
            aria-pressed={verbose}
            onClick={() => setVerbose((v) => !v)}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M12 2c2 3 4 4.5 4 8a4 4 0 0 1-8 0c0-1.3.5-2.2 1.2-3.2C10 8 9.7 9.4 10.2 10.4 9 8.6 9.8 5 12 2Z" />
              <path d="M9.5 17.5c0 1.9 1.1 3.5 2.5 3.5s2.5-1.6 2.5-3.5" />
            </svg>
          </button>
          <button
            type="button"
            className="glyph-btn relative"
            title="Session log"
            aria-expanded={logOpen}
            onClick={() => {
              setLogOpen(true);
              fetchLog();
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M4 6h16M4 12h11M4 18h16" />
            </svg>
            {openFlagCount > 0 && (
              <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-accent" />
            )}
          </button>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[72ch] flex-1 px-6 pb-40 pt-10">
        {showPlaceholder && (
          <p className="text-ink-faint italic">The story hasn&rsquo;t begun. Type your first action below.</p>
        )}

        {turns.map((turn, i) =>
          turn.role === "gm" ? (
            <div key={i}>
              {verbose &&
                turnRolls[i]?.map((roll) => (
                  <div key={roll.id} className="roll-tag">
                    {describeRoll(roll)}
                  </div>
                ))}
              <div className="gm-prose">
                {turn.text.split(/\n{2,}/).map((para, j) => (
                  <p key={j}>{para}</p>
                ))}
              </div>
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

      <SessionLogPanel
        campaignId={campaignId}
        open={logOpen}
        onClose={() => setLogOpen(false)}
        data={logData}
        onDataChange={setLogData}
      />
    </div>
  );
}
