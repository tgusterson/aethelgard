"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { RollEntry, Turn } from "@/lib/schema";
// Direct submodule path, never the "@/lib/engine" barrel — that barrel also re-exports
// server-only modules (retrieval.ts, extraction.ts) that pull in Node's fs and would break
// the client bundle. narration-filter.ts, ooc.ts, and stream-protocol.ts have zero dependencies,
// safe to share as-is.
import { cleanNarration } from "@/lib/engine/narration-filter";
import { parseOocPrefix } from "@/lib/engine/ooc";
import { parseTurnStream, type TurnStatus } from "@/lib/engine/stream-protocol";
import { renderEmphasis } from "./render-emphasis";
import { SessionLogPanel, type LogData } from "./session-log-panel";
import {
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  speak,
  startDictation,
  stopSpeaking,
} from "./speech";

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

// Injected by the turns route when the upstream call dies mid-stream (see
// api/campaigns/[id]/turns/route.ts) — the stream itself has no separate error channel, so this
// notice arrives as ordinary GM text. Matched here only to offer a retry button; never used to
// alter what's shown or persisted.
const MID_STREAM_FAILURE_MARKER = "The connection to the GM faltered here";

// The working indicator's label for each phase of a buffered turn (see stream-protocol.ts) — no
// status yet means generation itself is still running; "reviewing"/"revising" mean the raw prose
// already finished and the player is waiting on the coherence gate, not the model's typing speed.
const STREAM_STATUS_LABEL: Record<TurnStatus, string> = {
  reviewing: "Checking continuity…",
  revising: "Revising…",
};

export function ChatView({ campaignId, campaignName, sceneId, sceneTitle, initialTurns, immersiveModeDefault }: ChatViewProps) {
  const [turns, setTurns] = useState<Turn[]>(initialTurns);
  const [turnRolls, setTurnRolls] = useState<Record<number, RollEntry[]>>({});
  const [streamingText, setStreamingText] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Only for the network-throw case — there's no persisted turn to derive that failure from (see
  // retryMessage below), so the message has to be held onto explicitly, in state that resets the
  // moment any new turn starts.
  const [catchRetryMessage, setCatchRetryMessage] = useState<string | null>(null);
  const [verbose, setVerbose] = useState(!immersiveModeDefault);
  const [logOpen, setLogOpen] = useState(false);
  const [logData, setLogData] = useState<LogData | null>(null);
  const [beginningNextScene, setBeginningNextScene] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [playingTurnIndex, setPlayingTurnIndex] = useState<number | null>(null);
  // Feature-detected client-side only, after mount — checking at render time would render "false"
  // on the server and mismatch whatever the browser actually supports on hydration.
  const [micSupported, setMicSupported] = useState(false);
  const [voiceSupported, setVoiceSupported] = useState(false);

  useEffect(() => {
    setMicSupported(isSpeechRecognitionSupported());
    setVoiceSupported(isSpeechSynthesisSupported());
  }, []);
  const rollBaselineRef = useRef(0);
  const latestPlayerTurnRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const stopDictationRef = useRef<(() => void) | null>(null);
  // Starts at the number of turns already on screen so enabling voice never reads out the whole
  // back-catalogue of a resumed scene — only turns that arrive from here on.
  const spokenTurnCountRef = useRef(initialTurns.length);

  function toggleDictation() {
    if (listening) {
      stopDictationRef.current?.();
      stopDictationRef.current = null;
      setListening(false);
      return;
    }
    setListening(true);
    setError(null);
    stopDictationRef.current = startDictation(setInput, (dictationError) => {
      setListening(false);
      stopDictationRef.current = null;
      if (dictationError) setError(dictationError);
    });
  }

  // Every GM turn gets its own replay control (see the turn rendering below) — this just handles
  // starting/stopping playback and keeping track of which one, if any, is currently reading.
  function playTurn(index: number) {
    stopSpeaking();
    if (playingTurnIndex === index) {
      setPlayingTurnIndex(null);
      return;
    }
    setPlayingTurnIndex(index);
    speak(turns[index].text, () => setPlayingTurnIndex((current) => (current === index ? null : current)));
  }

  // Auto-reads any GM turn that lands while voice is on — covers both a freshly-streamed reply
  // and (if the toggle was off during streaming) turning it on right after, but never anything
  // from before this scene was opened. Manual replay via playTurn() works regardless of this
  // toggle's state.
  useEffect(() => {
    if (!voiceEnabled) return;
    for (let i = spokenTurnCountRef.current; i < turns.length; i++) {
      if (turns[i].role === "gm") playTurn(i);
    }
    spokenTurnCountRef.current = turns.length;
    // playTurn is stable in behavior across renders (only reads current turns/playingTurnIndex),
    // re-declaring it every render isn't a dependency that should re-trigger this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turns, voiceEnabled]);

  useEffect(() => {
    if (!voiceEnabled) stopSpeaking();
  }, [voiceEnabled]);

  useEffect(() => {
    return () => {
      stopDictationRef.current?.();
      stopSpeaking();
    };
  }, []);

  // Anchor scroll to the top of the player's own turn the moment a reply starts streaming, so the
  // reader sees the GM's response fill in from its start — not the tail end, which is what
  // chasing scrollHeight on every chunk produced (the reader had to scroll back up once done).
  useEffect(() => {
    if (isStreaming) {
      latestPlayerTurnRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [isStreaming]);

  // Auto-grow the textarea with content, capped so it doesn't take over the screen on mobile.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [input]);

  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  // Offer a way back down once the reader has scrolled up to reread something — the anchor-to-top
  // behavior above means they're no longer pinned to the bottom by default.
  useEffect(() => {
    function checkScrollPosition() {
      const distanceFromBottom =
        document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
      setShowScrollToBottom(distanceFromBottom > 300);
    }
    checkScrollPosition();
    window.addEventListener("scroll", checkScrollPosition, { passive: true });
    return () => window.removeEventListener("scroll", checkScrollPosition);
  }, [turns, streamingText]);

  function scrollToBottom() {
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
  }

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

  // A pending draft exists only once the GM has called end_scene, so it doubles as the signal that
  // this scene is over — the streaming protocol is plain text and can't carry that itself, and
  // fetchLog already runs on mount and after every turn, so this costs no extra request.
  const pendingDraft = logData?.pendingSceneDraft ?? null;
  const sceneEnded = pendingDraft !== null;
  const presentDraftActors = pendingDraft?.actors.filter((a) => a.presence === "present") ?? [];

  // Same reasoning as pendingDraft above: fetchLog already runs on mount and after every turn, so
  // this is free. Without a badge here, an open flag (a name the critic caught, a still-wrong
  // retry) only surfaces if the player thinks to open a side panel they have no reason to expect
  // has changed — the whole point of confirm/dismiss is that the player decides, but they can't
  // decide about something they don't know is waiting.
  const openFlagCount = logData?.auditFlags.filter((f) => f.status === "open").length ?? 0;

  async function beginNextScene() {
    setBeginningNextScene(true);
    try {
      const res = await fetch(`/api/campaigns/${campaignId}/scene-draft/accept`, { method: "POST" });
      // Full reload rather than client-side state surgery: the transcript is loaded server-side
      // from the active scene, and accepting the draft changes which scene that is — the same
      // reason switchToScene reloads (see session-log-panel.tsx).
      if (res.ok) window.location.reload();
      else {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "Couldn't begin the next scene.");
        setBeginningNextScene(false);
      }
    } catch {
      setError("Couldn't begin the next scene.");
      setBeginningNextScene(false);
    }
  }

  async function runTurn(requestBody: { message: string } | { beginScene: true }) {
    const playerTurnIndex = turns.length;
    const gmTurnIndex = "message" in requestBody ? playerTurnIndex + 1 : playerTurnIndex;

    setError(null);
    setCatchRetryMessage(null);
    if ("message" in requestBody) {
      // Mirrors the server's own parsing (see turns/route.ts) so the optimistic echo here matches
      // what actually gets persisted — same stripped text, same flag — rather than showing the
      // raw "// ..." marker until the next reload.
      const { ooc, text } = parseOocPrefix(requestBody.message);
      setTurns((prev) => [...prev, { role: "player", text, ooc }]);
    }
    setIsStreaming(true);
    setStreamingText("");

    try {
      const res = await fetch(`/api/campaigns/${campaignId}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });

      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "Something went wrong.");
        // Not offered here: a rejection like this (bad request, scene already ended) won't be
        // fixed by resending the identical message, unlike the transient failures below.
        setCatchRetryMessage(null);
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

      // The server-authoritative final payload (see stream-protocol.ts) — present exactly when
      // the server actually persisted a GM turn. Committed VERBATIM, never re-run through
      // cleanNarration: it's already clean, and this is the one guarantee this whole redesign
      // exists for — the text the player is about to read is the text that's actually on disk,
      // not whatever happened to be streaming when the connection closed.
      const parsed = parseTurnStream(full);
      let committed: string;
      if (parsed.finalText !== undefined) {
        committed = parsed.finalText;
      } else {
        // No final payload arrived — nothing was persisted server-side (the mid-stream-failure,
        // notice-only case; see turns/route.ts). Fall back to the raw draft accumulation, run
        // through the same cleanup the server would have applied had it actually persisted.
        const draftCommitted = cleanNarration(parsed.draftText.trim());

        // Mirror the server's persistence rule exactly: on a beginScene the failure notice is
        // never written to the scene, because there's no player turn it would orphan. The notice
        // still streamed to the player either way — but committing it to the client's transcript
        // would both diverge from the record and, worse, strand them: it hides the placeholder's
        // "let the GM set the scene" button (which needs turns.length === 0) while offering no
        // Retry, since retry resends the player's message and a beginScene has none. That
        // combination left a fresh campaign with no way forward at all.
        const failureAt = draftCommitted.indexOf(MID_STREAM_FAILURE_MARKER);
        const openingFailed = failureAt !== -1 && !("message" in requestBody);
        committed = openingFailed ? draftCommitted.slice(0, failureAt) : draftCommitted;

        if (openingFailed && !committed.trim()) {
          setError("The GM couldn't open the scene — nothing was saved. Try again.");
        }
      }

      if (committed.trim()) {
        setTurns((prev) => [...prev, { role: "gm", text: committed, ooc: false }]);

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
      setCatchRetryMessage("message" in requestBody ? requestBody.message : null);
    } finally {
      setStreamingText("");
      setIsStreaming(false);
    }
  }

  function submitTyped() {
    const message = input.trim();
    if (!message || isStreaming) return;
    stopDictationRef.current?.();
    stopDictationRef.current = null;
    setListening(false);
    setInput("");
    void runTurn({ message });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    submitTyped();
  }

  function beginScene() {
    if (isStreaming) return;
    void runTurn({ beginScene: true });
  }

  const showPlaceholder = turns.length === 0 && !isStreaming;

  // Drives the working indicator below — parsed fresh from the raw accumulation on every render
  // rather than tracked as its own state, since parseTurnStream is a cheap whole-string parse and
  // this is the only place that ever needs the result (see stream-protocol.ts).
  const streamStatus = parseTurnStream(streamingText).status;

  // Derived from the actual transcript, not tracked as separate state — this is what makes it
  // work for a failure that's just sitting in the loaded history (from before this page was even
  // opened, e.g. after a reload) and not only one that happened moments ago in this browser tab.
  // The mid-stream notice is server-injected straight into the GM's text (no separate error
  // channel once the response has started streaming — see turns/route.ts), so the failure and the
  // fix live in the same place: whatever the transcript actually says happened last.
  const lastTurn = turns.at(-1);
  const midStreamRetryMessage =
    !isStreaming && lastTurn?.role === "gm" && lastTurn.text.includes(MID_STREAM_FAILURE_MARKER) && turns.length >= 2
      ? turns[turns.length - 2]
      : undefined;
  const retryMessage = catchRetryMessage ?? (midStreamRetryMessage?.role === "player" ? midStreamRetryMessage.text : null);

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-10 border-b border-transparent bg-paper/95 backdrop-blur-sm">
        <div className="mx-auto flex w-full max-w-[72ch] items-start justify-between px-6 py-4">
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
            <Link href={`/campaign/${campaignId}/entities`} className="glyph-btn" title="Cast & world">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
                <circle cx="12" cy="7.5" r="3.2" />
                <path d="M5.5 20c0-3.6 2.9-6.2 6.5-6.2s6.5 2.6 6.5 6.2" />
              </svg>
            </Link>
            <Link href={`/campaign/${campaignId}/settings`} className="glyph-btn" title="Campaign settings">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 13.5a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V19.5a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H4.5a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 6.14 8.5a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H10.6a1.7 1.7 0 0 0 1-1.55V2.5a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V8.6a1.7 1.7 0 0 0 1.55 1H19.5a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1Z" />
              </svg>
            </Link>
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
            {voiceSupported && (
              <button
                type="button"
                className={`glyph-btn ${voiceEnabled ? "active" : ""}`}
                title={voiceEnabled ? "Stop reading replies aloud" : "Read GM replies aloud"}
                aria-pressed={voiceEnabled}
                onClick={() => setVoiceEnabled((v) => !v)}
              >
                {voiceEnabled ? (
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
                    <path d="M4 9v6h4l5 4V5L8 9H4Z" strokeLinejoin="round" />
                    <path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
                    <path d="M4 9v6h4l5 4V5L8 9H4Z" strokeLinejoin="round" />
                    <path d="M15.5 9.5l5 5m0-5l-5 5" strokeLinecap="round" />
                  </svg>
                )}
              </button>
            )}
            <button
              type="button"
              className="glyph-btn relative"
              title={openFlagCount > 0 ? `Session log — ${openFlagCount} flagged for review` : "Session log"}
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
                <span
                  className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 font-sans text-[0.6rem] leading-none text-paper"
                  aria-hidden="true"
                >
                  {openFlagCount}
                </span>
              )}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[72ch] flex-1 px-6 pb-40 pt-10">
        {showPlaceholder && (
          <div className="flex flex-col items-start gap-3">
            <p className="text-ink-faint italic">
              The story hasn&rsquo;t begun. Write your own opening line below, or let the GM set the scene.
            </p>
            <button
              type="button"
              onClick={beginScene}
              className="border border-line px-4 py-2 font-sans text-xs uppercase tracking-wide text-ink hover:border-brass hover:text-brass transition-colors"
            >
              Let the GM begin
            </button>
          </div>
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
                  <p key={j}>{renderEmphasis(para)}</p>
                ))}
              </div>
              {voiceSupported && (
                <button
                  type="button"
                  onClick={() => playTurn(i)}
                  title={playingTurnIndex === i ? "Stop reading" : "Read this reply aloud"}
                  aria-pressed={playingTurnIndex === i}
                  className={`glyph-btn mt-1 ${playingTurnIndex === i ? "active" : ""}`}
                >
                  {playingTurnIndex === i ? (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
                      <rect x="6" y="6" width="12" height="12" rx="1.5" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
                      <path d="M4 9v6h4l5 4V5L8 9H4Z" strokeLinejoin="round" />
                      <path d="M16.5 8.5a5 5 0 0 1 0 7" strokeLinecap="round" />
                    </svg>
                  )}
                </button>
              )}
            </div>
          ) : (
            <div
              key={i}
              ref={i === turns.length - 1 ? latestPlayerTurnRef : undefined}
              className="player-turn scroll-mt-24"
            >
              <span className="mb-1 block font-sans text-xs uppercase tracking-wide text-ink-faint">
                {turn.ooc ? "You — out of character" : "You"}
              </span>
              {/* OOC turns render as plain (non-italic) text, matching how they're treated
                  everywhere else — the player talking to the GM, not their character speaking. */}
              <p
                className={
                  turn.ooc
                    ? "font-sans text-sm leading-relaxed text-ink-faint"
                    : "font-serif text-base italic leading-relaxed text-ink-soft"
                }
              >
                {turn.text}
              </p>
            </div>
          )
        )}

        {/* Partial prose is never rendered — see stream-protocol.ts. Once the continuity critic
            could regenerate a reply the player had already watched stream in, showing tokens
            live stopped being safe: text the player has read can never change after the fact.
            This working indicator is the only thing shown while a turn is in flight; the
            finished, reviewed reply appears whole once it's actually settled. */}
        {isStreaming && (
          <div className="gm-prose">
            <p className="text-ink-faint">
              {streamStatus ? STREAM_STATUS_LABEL[streamStatus] : "The GM is writing…"}
              <span className="cursor-blink" />
            </p>
          </div>
        )}

        {sceneEnded && !isStreaming && (
          // The scene boundary, rendered in the transcript rather than announced as a notification.
          // The GM called end_scene; this is the chapter break that follows its closing narration,
          // and it's the one moment where an out-of-fiction choice belongs on screen — the player
          // isn't mid-scene, they're between scenes. See docs/scene-state-brief.md.
          <div className="mt-10 border-t border-line pt-6">
            <p className="font-sans text-[0.65rem] uppercase tracking-wide text-brass">Scene ends</p>
            {pendingDraft?.purpose && (
              <p className="mt-2 font-serif text-lg text-ink">{pendingDraft.purpose}</p>
            )}
            {presentDraftActors.length > 0 && (
              <p className="mt-1.5 font-sans text-sm text-ink-soft">
                {presentDraftActors.map((a) => a.name).join(", ")}
              </p>
            )}
            <div className="mt-3 flex items-center gap-4">
              <button
                type="button"
                disabled={beginningNextScene}
                onClick={beginNextScene}
                className="font-sans text-xs uppercase tracking-wide text-brass hover:underline disabled:opacity-50"
              >
                {beginningNextScene ? "Beginning…" : "Begin the next scene"}
              </button>
              <button
                type="button"
                disabled={beginningNextScene}
                onClick={() => {
                  setLogOpen(true);
                  void fetchLog();
                }}
                className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:underline disabled:opacity-50"
              >
                Review first
              </button>
            </div>
          </div>
        )}

        {error && (
          <p className="font-sans text-sm text-accent">
            {error}
            {retryMessage && (
              <>
                {" "}
                <button
                  type="button"
                  disabled={isStreaming}
                  onClick={() => runTurn({ message: retryMessage })}
                  className="underline hover:no-underline disabled:opacity-50"
                >
                  Retry
                </button>
              </>
            )}
          </p>
        )}
        {!error && retryMessage && (
          // The mid-stream failure notice already appears in the transcript above as GM text —
          // this only adds the button, not a second copy of the message.
          <p className="font-sans text-sm text-ink-faint">
            <button
              type="button"
              disabled={isStreaming}
              onClick={() => runTurn({ message: retryMessage })}
              className="underline hover:no-underline disabled:opacity-50"
            >
              Retry &ldquo;{retryMessage.length > 60 ? `${retryMessage.slice(0, 60)}…` : retryMessage}&rdquo;
            </button>
          </p>
        )}
      </main>

      {showScrollToBottom && (
        <button
          type="button"
          className="glyph-btn fixed bottom-24 right-6 z-10 bg-paper-raised shadow-md"
          title="Scroll to latest"
          onClick={scrollToBottom}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M12 4v15M6 13l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}

      {/* Hidden entirely once the scene has ended, rather than disabled — there's nothing to type
          into a finished scene, and the turn route would reject it anyway (409). The boundary block
          above carries the only action left: begin the next one. */}
      {!sceneEnded && (
        <form
          onSubmit={handleSubmit}
          className="fixed inset-x-0 bottom-0 bg-gradient-to-t from-paper via-paper/90 to-transparent pb-5 pt-9"
        >
          <div className="mx-auto flex w-full max-w-[72ch] items-end gap-3 border-t border-line px-6 pt-3">
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  submitTyped();
                }
              }}
              placeholder={listening ? "Listening…" : "What do you do?"}
              disabled={isStreaming}
              autoFocus
              rows={1}
              className="flex-1 resize-none bg-transparent py-1.5 font-serif text-base italic text-ink placeholder:text-ink-faint focus:outline-none disabled:opacity-50"
            />
            {micSupported && (
              <button
                type="button"
                disabled={isStreaming}
                onClick={toggleDictation}
                title={listening ? "Stop dictation" : "Speak your action"}
                aria-pressed={listening}
                className={`glyph-btn mb-0.5 shrink-0 disabled:opacity-30 ${listening ? "active" : ""}`}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
                  <rect x="9" y="3" width="6" height="11" rx="3" />
                  <path d="M5 11a7 7 0 0 0 14 0M12 18v3" strokeLinecap="round" />
                </svg>
              </button>
            )}
            <button
              type="submit"
              disabled={isStreaming || !input.trim()}
              title="Send (⌘+Enter)"
              className="glyph-btn mb-0.5 shrink-0 disabled:opacity-30"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                <path d="M12 20V5M6 11l6-6 6 6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
          <p className="mx-auto w-full max-w-[72ch] px-6 pt-1.5 font-sans text-[10px] text-ink-faint">
            Enter for a new line · ⌘+Enter or the arrow to send
          </p>
        </form>
      )}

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
