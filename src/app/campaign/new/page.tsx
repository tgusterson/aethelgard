"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { CampaignDraft, SceneState } from "@/lib/schema";

type Stage = "input" | "review";
type Busy = "idle" | "generating" | "revising" | "creating";

export default function NewCampaignPage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [premise, setPremise] = useState("");
  const [brainDump, setBrainDump] = useState("");
  const [immersiveModeDefault, setImmersiveModeDefault] = useState(true);
  const [feedback, setFeedback] = useState("");
  const [stage, setStage] = useState<Stage>("input");
  const [draft, setDraft] = useState<CampaignDraft | null>(null);
  const [openingScene, setOpeningScene] = useState<SceneState | null>(null);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [busy, setBusy] = useState<Busy>("idle");
  const [error, setError] = useState<string | null>(null);

  async function generateDraft(revision?: { priorDraft: CampaignDraft; feedback: string }) {
    if (!name.trim()) return;
    setBusy(revision ? "revising" : "generating");
    setError(null);
    const res = await fetch("/api/campaigns/draft", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        premise,
        brainDump,
        priorDraft: revision?.priorDraft,
        feedback: revision?.feedback,
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy("idle");
    if (res.ok) {
      setDraft(data.draft);
      setOpeningScene(data.openingScene ?? null);
      setSkipped(data.skipped ?? []);
      setStage("review");
      setFeedback("");
    } else {
      setError(data.error ?? "Could not generate a draft.");
    }
  }

  async function createCampaign(
    entities?: CampaignDraft["entities"],
    draftMeta?: { description: string; styleNotes: string },
    scene?: SceneState
  ) {
    setBusy("creating");
    setError(null);
    const res = await fetch("/api/campaigns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        description: draftMeta?.description ?? premise,
        styleNotes: draftMeta?.styleNotes ?? "",
        immersiveModeDefault,
        entities,
        openingScene: scene,
      }),
    });
    if (res.ok) {
      const data = await res.json();
      router.push(`/campaign/${data.campaign.id}`);
    } else {
      const data = await res.json().catch(() => ({}));
      setBusy("idle");
      setError(data.error ?? "Could not create the campaign.");
    }
  }

  return (
    <main className="mx-auto w-full max-w-[64ch] px-6 py-16">
      <Link href="/" className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass">
        ← Æthelgard
      </Link>
      <h1 className="mt-3 font-serif text-2xl [font-variant:small-caps] text-ink">New Campaign</h1>

      {error && <p className="mt-6 border border-accent/40 px-4 py-3 font-sans text-sm text-accent">{error}</p>}

      {stage === "input" ? (
        <>
          <p className="mt-3 text-ink-soft leading-relaxed">
            Give the world a name and whatever you already know about it — as much or as little as you like.
            The GM can invent the rest, or you can skip that and build everything by hand once you&rsquo;re inside.
          </p>

          <div className="mt-10 flex flex-col gap-6">
            <Field label="Name" hint="Shown at the top of every scene.">
              <input
                type="text"
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="The Hollow Wick"
                className={inputClass}
              />
            </Field>

            <Field label="Premise" hint="A sentence or two of flavor text the GM sees every turn.">
              <textarea
                value={premise}
                onChange={(e) => setPremise(e.target.value)}
                placeholder="A tower that remembers everyone who's ever climbed it, and forgets no one who fell."
                rows={3}
                className={`${inputClass} resize-none`}
              />
            </Field>

            <Field
              label="Tell the GM everything you've got (optional)"
              hint="Characters, places, tone, key items, world rules — the GM will propose starter entities from this. Leave it blank to invent a small cast from the premise alone."
            >
              <textarea
                value={brainDump}
                onChange={(e) => setBrainDump(e.target.value)}
                placeholder="My character is a retired lighthouse keeper named Mara. She's haunted by..."
                rows={8}
                className={`${inputClass} resize-none`}
              />
            </Field>

            <label className="flex items-center gap-2 font-sans text-sm text-ink-soft">
              <input
                type="checkbox"
                checked={immersiveModeDefault}
                onChange={(e) => setImmersiveModeDefault(e.target.checked)}
                className="h-4 w-4 accent-accent"
              />
              Start in immersive mode (hides dice-roll detail by default; toggle anytime in-scene)
            </label>

            <div className="mt-4 flex flex-wrap items-center gap-4">
              <button
                type="button"
                onClick={() => generateDraft()}
                disabled={busy !== "idle" || !name.trim()}
                className="border border-brass px-5 py-2 font-sans text-xs uppercase tracking-wide text-brass hover:bg-brass hover:text-paper transition-colors disabled:opacity-50"
              >
                {busy === "generating" ? "Drafting…" : "Draft with the GM"}
              </button>
              <button
                type="button"
                onClick={() => createCampaign()}
                disabled={busy !== "idle" || !name.trim()}
                className="border border-line px-5 py-2 font-sans text-xs uppercase tracking-wide text-ink hover:border-brass hover:text-brass transition-colors disabled:opacity-50"
              >
                {busy === "creating" ? "Creating…" : "Skip — begin empty"}
              </button>
            </div>
          </div>
        </>
      ) : (
        draft && (
          <DraftReview
            draft={draft}
            openingScene={openingScene}
            skipped={skipped}
            busy={busy !== "idle"}
            feedback={feedback}
            onFeedbackChange={setFeedback}
            onRequestChanges={(d) => generateDraft({ priorDraft: d, feedback })}
            onAccept={(d) =>
              createCampaign(d.entities, { description: d.description, styleNotes: d.styleNotes }, openingScene ?? undefined)
            }
            onStartOver={() => {
              setStage("input");
              setDraft(null);
              setOpeningScene(null);
              setError(null);
            }}
          />
        )
      )}
    </main>
  );
}

function DraftReview({
  draft,
  openingScene,
  skipped,
  busy,
  feedback,
  onFeedbackChange,
  onRequestChanges,
  onAccept,
  onStartOver,
}: {
  draft: CampaignDraft;
  openingScene: SceneState | null;
  skipped: string[];
  busy: boolean;
  feedback: string;
  onFeedbackChange: (v: string) => void;
  onRequestChanges: (draft: CampaignDraft) => void;
  onAccept: (draft: CampaignDraft) => void;
  onStartOver: () => void;
}) {
  return (
    <div className="mt-10 flex flex-col gap-8">
      {draft.description && (
        <div>
          <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">Premise</span>
          <p className="mt-1 text-ink-soft leading-relaxed">{draft.description}</p>
        </div>
      )}
      {draft.styleNotes && (
        <div>
          <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">Style notes</span>
          <p className="mt-1 text-ink-soft leading-relaxed">{draft.styleNotes}</p>
        </div>
      )}

      <div>
        <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">
          Proposed entities ({draft.entities.length})
        </span>
        <div className="mt-3 flex flex-col gap-4">
          {draft.entities.map((entity) => (
            <div key={entity.id} className="border border-line px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-serif text-base text-ink">{entity.name}</span>
                <span className="font-sans text-[10px] uppercase tracking-wide text-ink-faint">{entity.type}</span>
                {entity.isPlayer && <Badge>player character</Badge>}
                {entity.pinned && <Badge>always in context</Badge>}
              </div>
              <p className="mt-1 text-sm text-ink-soft leading-relaxed">{entity.summary}</p>
              {Object.keys(entity.fields).length > 0 && (
                <dl className="mt-2 flex flex-col gap-0.5 font-sans text-xs text-ink-soft">
                  {Object.entries(entity.fields).map(([key, value]) => (
                    <div key={key}>
                      <span className="text-ink-faint">{key}:</span> {String(value)}
                      {entity.locked.includes(key) && <Badge>locked</Badge>}
                    </div>
                  ))}
                </dl>
              )}
            </div>
          ))}
        </div>
      </div>

      {openingScene && (openingScene.purpose || openingScene.actors.length > 0) && (
        <div>
          <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">Opening scene</span>
          <div className="mt-3 border border-line px-4 py-3">
            {openingScene.purpose && <p className="text-sm text-ink-soft leading-relaxed">{openingScene.purpose}</p>}
            {openingScene.actors.length > 0 && (
              <p className="mt-2 font-sans text-xs text-ink-faint">
                Who&rsquo;s there: {openingScene.actors.map((a) => a.name).join(", ")}
              </p>
            )}
            {openingScene.props.length > 0 && (
              <p className="mt-1 font-sans text-xs text-ink-faint">
                Where things are: {openingScene.props.map((p) => `${p.name} — ${p.where}`).join("; ")}
              </p>
            )}
          </div>
          <p className="mt-2 font-sans text-xs text-ink-faint">
            This grounds the GM&rsquo;s opening beat instead of leaving it to invent one from nothing —
            it&rsquo;s accepted along with everything else above, not a separate step.
          </p>
        </div>
      )}

      {skipped.length > 0 && (
        <p className="font-sans text-xs text-ink-faint">
          {skipped.length} proposed item{skipped.length === 1 ? "" : "s"} didn&rsquo;t parse and were dropped.
        </p>
      )}

      <div className="flex flex-col gap-2">
        <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">Request changes</span>
        <textarea
          value={feedback}
          onChange={(e) => onFeedbackChange(e.target.value)}
          placeholder="Make Mara older. Drop the second NPC. Lock the lighthouse's history — it should never change."
          rows={3}
          disabled={busy}
          className={`${inputClass} resize-none`}
        />
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <button
          type="button"
          onClick={() => onAccept(draft)}
          disabled={busy}
          className="border border-brass px-5 py-2 font-sans text-xs uppercase tracking-wide text-brass hover:bg-brass hover:text-paper transition-colors disabled:opacity-50"
        >
          {busy ? "Working…" : "Accept & begin the story"}
        </button>
        <button
          type="button"
          onClick={() => onRequestChanges(draft)}
          disabled={busy || !feedback.trim()}
          className="border border-line px-5 py-2 font-sans text-xs uppercase tracking-wide text-ink hover:border-brass hover:text-brass transition-colors disabled:opacity-50"
        >
          Request changes
        </button>
        <button
          type="button"
          onClick={onStartOver}
          disabled={busy}
          className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
        >
          Start over
        </button>
      </div>
    </div>
  );
}

function Badge({ children }: { children: React.ReactNode }) {
  return (
    <span className="border border-line px-1.5 py-0.5 font-sans text-[10px] uppercase tracking-wide text-ink-faint">
      {children}
    </span>
  );
}

const inputClass =
  "w-full border-b border-line bg-transparent py-1.5 font-sans text-sm text-ink focus:outline-none focus:border-brass";

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">{label}</span>
      {children}
      {hint && <span className="font-sans text-xs text-ink-faint">{hint}</span>}
    </label>
  );
}
