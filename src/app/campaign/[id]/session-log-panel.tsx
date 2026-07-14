"use client";

import { useState } from "react";
import type { AuditFlag, ExtractionLogEntry, Retraction, RollEntry, SceneMeta } from "@/lib/schema";

export interface LogData {
  scenes: SceneMeta[];
  rolls: RollEntry[];
  extractionLog: ExtractionLogEntry[];
  auditFlags: AuditFlag[];
  retractions: Retraction[];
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
            {openFlags.length > 0 && (
              <Section title="Flagged for review">
                {openFlags.map((flag) => (
                  <div key={flag.id} className="border-t border-line py-2.5 font-sans text-sm first:border-t-0">
                    <span className="mb-0.5 block font-sans text-[0.65rem] uppercase tracking-wide text-accent">
                      Possible pronoun slip
                    </span>
                    <p className="text-ink-soft">
                      &ldquo;{flag.foundWord}&rdquo; near {flag.entityName} (expected {flag.expected}) — &ldquo;…
                      {flag.snippet}…&rdquo;
                    </p>
                    <p className="mt-1 text-xs text-ink-faint">
                      Best-effort proximity guess, not certain — check the scene before confirming.
                    </p>
                    <div className="mt-1.5 flex gap-3">
                      <button
                        type="button"
                        disabled={pendingFlagId === flag.id}
                        onClick={() => handleFlagAction(flag.id, "confirm")}
                        className="font-sans text-xs uppercase tracking-wide text-brass hover:underline disabled:opacity-50"
                      >
                        Confirm — add retraction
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

            <Section title="Scenes">
              {data.scenes.length === 0 && <Empty>No scenes yet.</Empty>}
              {data.scenes.map((scene) => (
                <Entry key={scene.id} tag={`Scene ${scene.index + 1}`}>
                  {scene.title} — {scene.extraction}
                  {!scene.committedAt && " (in progress)"}
                </Entry>
              ))}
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
                    ? `${entry.appliedCounts.entityUpdates} update(s), ${entry.appliedCounts.newEntities} new, ` +
                      `${entry.appliedCounts.relationshipEntries} relationship note(s)`
                    : entry.error}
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

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="font-sans text-xs uppercase tracking-wide text-ink-faint">{title}</h3>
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
