"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { CampaignDraft, SceneState } from "@/lib/schema";
import { DraftReview } from "./draft-review";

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
            campaignName={name}
            draft={draft}
            setDraft={setDraft}
            openingScene={openingScene}
            setOpeningScene={setOpeningScene}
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
