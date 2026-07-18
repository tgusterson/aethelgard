"use client";

import { useState } from "react";
import type { AuditFlag, ExtractionLogEntry, Retraction, RollEntry, SceneMeta, SceneState } from "@/lib/schema";

export interface LogData {
  scenes: SceneMeta[];
  rolls: RollEntry[];
  extractionLog: ExtractionLogEntry[];
  auditFlags: AuditFlag[];
  retractions: Retraction[];
  activeSceneIndex: number;
  /** Non-null once the GM has called end_scene — the chat view reads this to render the scene
   *  boundary in the transcript instead of the composer. */
  pendingSceneDraft: SceneState | null;
}

interface SessionLogPanelProps {
  campaignId: string;
  open: boolean;
  onClose: () => void;
  data: LogData | null;
  onDataChange: (data: LogData) => void;
}

/**
 * Secondary, out-of-the-way surface for the mechanical trail (rolls, extraction activity,
 * flagged canon issues) — never part of the main chat view, only reachable via the corner
 * glyph. Mirrors the approved mockup's slide-over panel treatment.
 */
export function SessionLogPanel({ campaignId, open, onClose, data, onDataChange }: SessionLogPanelProps) {
  const [pendingFlagId, setPendingFlagId] = useState<string | null>(null);
  const [switchingScene, setSwitchingScene] = useState(false);
  const [confirmingResetIndex, setConfirmingResetIndex] = useState<number | null>(null);
  const [resettingScene, setResettingScene] = useState(false);
  const [draftBusy, setDraftBusy] = useState<"accepting" | "discarding" | "regenerating" | null>(null);

  // Derived from the same `data` the parent already fetches (via chat-view's fetchLog), rather
  // than a second independent request — this is the surface the player reaches by clicking
  // "Review first" on the chat view's chapter-break block, so it must never disagree with what
  // that block is showing.
  const pendingDraft = data?.pendingSceneDraft ?? null;

  // Same refetch-and-propagate pattern as handleFlagAction below: a local-only state update here
  // would leave the chat view's copy of `pendingSceneDraft` stale, which previously meant the
  // composer could stay hidden behind a draft the player had already discarded.
  async function refreshLog() {
    const res = await fetch(`/api/campaigns/${campaignId}/log`);
    if (res.ok) onDataChange(await res.json());
  }

  async function acceptSceneDraft() {
    setDraftBusy("accepting");
    try {
      const res = await fetch(`/api/campaigns/${campaignId}/scene-draft/accept`, { method: "POST" });
      if (res.ok) window.location.reload();
    } finally {
      setDraftBusy(null);
    }
  }

  async function discardSceneDraft() {
    setDraftBusy("discarding");
    try {
      const res = await fetch(`/api/campaigns/${campaignId}/scene-draft`, { method: "DELETE" });
      if (res.ok) await refreshLog();
    } finally {
      setDraftBusy(null);
    }
  }

  async function regenerateSceneDraft() {
    setDraftBusy("regenerating");
    try {
      const res = await fetch(`/api/campaigns/${campaignId}/scene-draft`, { method: "POST" });
      if (res.ok) await refreshLog();
    } finally {
      setDraftBusy(null);
    }
  }

  async function handleFlagAction(flagId: string, action: "confirm" | "dismiss") {
    setPendingFlagId(flagId);
    try {
      const res = await fetch(`/api/campaigns/${campaignId}/audit-flags/${flagId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (res.ok && data) {
        const logRes = await fetch(`/api/campaigns/${campaignId}/log`);
        if (logRes.ok) onDataChange(await logRes.json());
      }
    } finally {
      setPendingFlagId(null);
    }
  }

  // The chat view's transcript is loaded server-side from the active scene, so switching scenes
  // needs a full reload rather than client-side state surgery — a rare, deliberate action, not
  // worth the complexity of teaching ChatView to re-fetch its own turns.
  async function switchToScene(index: number) {
    setSwitchingScene(true);
    try {
      const res = await fetch(`/api/campaigns/${campaignId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activeSceneIndex: index }),
      });
      if (res.ok) window.location.reload();
    } finally {
      setSwitchingScene(false);
    }
  }

  function startNewScene() {
    const nextIndex = (data?.scenes.reduce((max, s) => Math.max(max, s.index), -1) ?? -1) + 1;
    void switchToScene(nextIndex);
  }

  // Two-click confirm (arm, then confirm) rather than a native browser dialog — irreversibly
  // deletes this scene and every scene after it, then reloads on the last surviving one.
  async function resetToScene(index: number) {
    if (confirmingResetIndex !== index) {
      setConfirmingResetIndex(index);
      return;
    }
    setResettingScene(true);
    try {
      const res = await fetch(`/api/campaigns/${campaignId}/scenes/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fromIndex: index }),
      });
      if (res.ok) window.location.reload();
    } finally {
      setResettingScene(false);
      setConfirmingResetIndex(null);
    }
  }

  const openFlags = data?.auditFlags.filter((f) => f.status === "open") ?? [];

  return (
    <>
      <div
        className={`fixed inset-0 z-10 bg-black/25 transition-opacity duration-300 ${
          open ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className={`fixed inset-y-0 right-0 z-20 w-[min(360px,88vw)] overflow-y-auto border-l border-line bg-paper-raised p-6 transition-transform duration-300 ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
        aria-label="Session log"
      >
        <div className="flex items-center justify-between">
          <h2 className="font-serif text-lg [font-variant:small-caps] text-ink">Session Log</h2>
          <button type="button" onClick={onClose} className="glyph-btn" title="Close">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        {!data ? (
          <p className="mt-6 font-sans text-sm text-ink-faint">Loading…</p>
        ) : (
          <div className="mt-6 flex flex-col gap-8">
            {pendingDraft && (
              <Section title="Next scene ready for review">
                <div className="border-t border-line py-2.5 font-sans text-sm first:border-t-0">
                  {pendingDraft.purpose && <p className="text-ink-soft">{pendingDraft.purpose}</p>}
                  {pendingDraft.actors.length > 0 && (
                    <p className="mt-1.5 text-xs text-ink-faint">
                      Who&rsquo;s there:{" "}
                      {pendingDraft.actors.map((a) => `${a.name} (${a.status})`).join(", ")}
                    </p>
                  )}
                  {pendingDraft.props.length > 0 && (
                    <p className="mt-1 text-xs text-ink-faint">
                      Where things are: {pendingDraft.props.map((p) => `${p.name} — ${p.where}`).join("; ")}
                    </p>
                  )}
                  {pendingDraft.openThreads.length > 0 && (
                    <p className="mt-1 text-xs text-ink-faint">
                      Open threads: {pendingDraft.openThreads.map((t) => t.question).join("; ")}
                    </p>
                  )}
                  <div className="mt-1.5 flex flex-wrap gap-3">
                    <button
                      type="button"
                      disabled={draftBusy !== null}
                      onClick={acceptSceneDraft}
                      className="font-sans text-xs uppercase tracking-wide text-brass hover:underline disabled:opacity-50"
                    >
                      Open this scene
                    </button>
                    <button
                      type="button"
                      disabled={draftBusy !== null}
                      onClick={regenerateSceneDraft}
                      className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:underline disabled:opacity-50"
                    >
                      Try again
                    </button>
                    <button
                      type="button"
                      disabled={draftBusy !== null}
                      onClick={discardSceneDraft}
                      className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:underline disabled:opacity-50"
                    >
                      Discard, start blank instead
                    </button>
                  </div>
                </div>
              </Section>
            )}

            {openFlags.length > 0 && (
              <Section title="Flagged for review">
                {openFlags.map((flag) => (
                  <div key={flag.id} className="border-t border-line py-2.5 font-sans text-sm first:border-t-0">
                    <span className="mb-0.5 block font-sans text-[0.65rem] uppercase tracking-wide text-accent">
                      {flag.kind === "pronoun-mismatch"
                        ? "Possible pronoun slip"
                        : flag.kind === "canon-contradiction"
                          ? "Possible canon contradiction"
                          : flag.kind === "coherence-violation"
                            ? "Coherence check failed twice"
                            : "New character proposed"}
                    </span>
                    {flag.kind === "pronoun-mismatch" ? (
                      <>
                        <p className="text-ink-soft">
                          &ldquo;{flag.foundWord}&rdquo; near {flag.entityName} (expected {flag.expected}) — &ldquo;…
                          {flag.snippet}…&rdquo;
                        </p>
                        <p className="mt-1 text-xs text-ink-faint">
                          Best-effort proximity guess, not certain — check the scene before confirming.
                        </p>
                      </>
                    ) : flag.kind === "canon-contradiction" ? (
                      <>
                        <p className="text-ink-soft">{flag.description}</p>
                        <p className="mt-1 text-xs text-ink-faint">
                          Void: &ldquo;{flag.voidedText}&rdquo;
                          <br />
                          Canon: &ldquo;{flag.canonicalText}&rdquo;
                        </p>
                      </>
                    ) : flag.kind === "coherence-violation" ? (
                      <>
                        {flag.violations.map((v, i) => (
                          <p key={i} className="text-ink-soft">
                            {v.detail}
                          </p>
                        ))}
                        <p className="mt-1 text-xs text-ink-faint">
                          The gate asked for a rewrite once; this reply still didn&rsquo;t clear it — &ldquo;…
                          {flag.snippet}…&rdquo;
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="text-ink-soft">
                          {flag.name} ({flag.entityType}) — {flag.summary}
                        </p>
                        <p className="mt-1 text-xs text-ink-faint">
                          Extraction thinks this is someone genuinely new. Confirm to add them to the cast, or
                          dismiss to leave them as prose only.
                        </p>
                      </>
                    )}
                    <div className="mt-1.5 flex gap-3">
                      <button
                        type="button"
                        disabled={pendingFlagId === flag.id}
                        onClick={() => handleFlagAction(flag.id, "confirm")}
                        className="font-sans text-xs uppercase tracking-wide text-brass hover:underline disabled:opacity-50"
                      >
                        {flag.kind === "new-entity-proposal" ? "Confirm — add to cast" : "Confirm — add retraction"}
                      </button>
                      <button
                        type="button"
                        disabled={pendingFlagId === flag.id}
                        onClick={() => handleFlagAction(flag.id, "dismiss")}
                        className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:underline disabled:opacity-50"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                ))}
              </Section>
            )}

            <Section
              title="Scenes"
              action={
                <div className="flex items-center gap-3">
                  <a
                    href={`/api/campaigns/${campaignId}/transcript`}
                    download
                    className="font-sans text-[0.65rem] uppercase tracking-wide text-ink-faint hover:underline"
                    title="Download the full campaign transcript as plain text"
                  >
                    Download all
                  </a>
                  <a
                    href={`/api/campaigns/${campaignId}/turn-log`}
                    download
                    className="font-sans text-[0.65rem] uppercase tracking-wide text-ink-faint hover:underline"
                    title="Download the raw generation/review log (every GM turn's first draft, any retry, and why) as JSONL — for auditing a scene, e.g. by pasting into another LLM"
                  >
                    Turn log
                  </a>
                  <button
                    type="button"
                    disabled={switchingScene}
                    onClick={startNewScene}
                    className="font-sans text-[0.65rem] uppercase tracking-wide text-brass hover:underline disabled:opacity-50"
                  >
                    + New scene
                  </button>
                </div>
              }
            >
              {data.scenes.length === 0 && <Empty>No scenes yet.</Empty>}
              {data.scenes.map((scene) => {
                const isActive = scene.index === data.activeSceneIndex;
                return (
                  <div key={scene.id} className="border-t border-line py-2.5 font-sans text-sm first:border-t-0">
                    <span className="mb-0.5 flex items-center gap-1.5 font-sans text-[0.65rem] uppercase tracking-wide text-brass">
                      Scene {scene.index + 1}
                      {isActive && <span className="rounded-full bg-brass/20 px-1.5 py-0.5 text-ink">resuming here</span>}
                    </span>
                    <p className="text-ink-soft">
                      {scene.title} — {scene.extraction}
                      {!scene.committedAt && " (in progress)"}
                    </p>
                    <div className="mt-1 flex items-center gap-3">
                      {!isActive && (
                        <button
                          type="button"
                          disabled={switchingScene}
                          onClick={() => switchToScene(scene.index)}
                          className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:underline disabled:opacity-50"
                        >
                          Resume here
                        </button>
                      )}
                      <a
                        href={`/api/campaigns/${campaignId}/scenes/${scene.id}/transcript`}
                        download
                        className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:underline"
                      >
                        Transcript
                      </a>
                      <button
                        type="button"
                        disabled={resettingScene}
                        onClick={() => resetToScene(scene.index)}
                        className="font-sans text-xs uppercase tracking-wide text-accent hover:underline disabled:opacity-50"
                      >
                        {confirmingResetIndex === scene.index
                          ? "Click again to permanently delete this & later"
                          : "Delete this & later scenes"}
                      </button>
                      {confirmingResetIndex === scene.index && (
                        <button
                          type="button"
                          onClick={() => setConfirmingResetIndex(null)}
                          className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:underline"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                    {confirmingResetIndex === scene.index && (
                      <p className="mt-1.5 font-sans text-[0.7rem] text-ink-faint">
                        This only removes the transcript — any entity details these scenes established
                        stay in the campaign&rsquo;s memory. If the world feels inconsistent afterward,
                        flag it and it can be fixed by hand.
                      </p>
                    )}
                  </div>
                );
              })}
            </Section>

            <Section title="Rolls">
              {data.rolls.length === 0 && <Empty>No rolls yet.</Empty>}
              {[...data.rolls].reverse().map((roll) => (
                <Entry key={roll.id} tag={roll.outcome.replace(/-/g, " ")}>
                  {roll.action} — Hope {roll.hopeDie} / Fear {roll.fearDie} (+{roll.modifier}) vs {roll.difficulty}
                </Entry>
              ))}
            </Section>

            <Section title="Retractions">
              {data.retractions.length === 0 && <Empty>Nothing voided yet.</Empty>}
              {[...data.retractions].reverse().map((r) => (
                <Entry key={r.id} tag="void">
                  {r.canonicalText}
                </Entry>
              ))}
            </Section>

            <Section title="Extraction activity">
              {data.extractionLog.length === 0 && <Empty>Nothing extracted yet.</Empty>}
              {[...data.extractionLog].reverse().map((entry, i) => (
                <Entry key={i} tag={entry.status}>
                  {entry.appliedCounts
                    ? `${entry.appliedCounts.entityUpdates} update(s), ` +
                      `${entry.appliedCounts.relationshipEntries} relationship note(s)`
                    : entry.error}
                  {entry.newEntityProposals.length > 0 && (
                    <span className="mt-1 block text-accent">
                      ⚠ new cast proposed: {entry.newEntityProposals.map((p) => p.name).join(", ")}
                    </span>
                  )}
                  {entry.contradictions.length > 0 && (
                    <span className="mt-1 block text-accent">
                      ⚠ {entry.contradictions.map((c) => c.description).join("; ")}
                    </span>
                  )}
                </Entry>
              ))}
            </Section>
          </div>
        )}
      </aside>
    </>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="flex items-center justify-between">
        <h3 className="font-sans text-xs uppercase tracking-wide text-ink-faint">{title}</h3>
        {action}
      </div>
      <div className="mt-2 flex flex-col">{children}</div>
    </div>
  );
}

function Entry({ tag, children }: { tag: string; children: React.ReactNode }) {
  return (
    <div className="border-t border-line py-2.5 font-sans text-sm text-ink-soft first:border-t-0">
      <span className="mb-0.5 block font-sans text-[0.65rem] uppercase tracking-wide text-brass">{tag}</span>
      {children}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="font-sans text-sm text-ink-faint">{children}</p>;
}
