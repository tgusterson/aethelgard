"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

interface SettingsViewProps {
  campaignId: string;
  name: string;
  description: string;
  styleNotes: string;
  immersiveModeDefault: boolean;
}

type SaveStatus = "idle" | "saving" | "saved" | "error";
type DeleteStatus = "idle" | "confirming" | "deleting" | "error";

export function SettingsView({
  campaignId,
  name: initialName,
  description: initialDescription,
  styleNotes: initialStyleNotes,
  immersiveModeDefault: initialImmersive,
}: SettingsViewProps) {
  const router = useRouter();
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState(initialDescription);
  const [styleNotes, setStyleNotes] = useState(initialStyleNotes);
  const [immersiveModeDefault, setImmersiveModeDefault] = useState(initialImmersive);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleteStatus, setDeleteStatus] = useState<DeleteStatus>("idle");
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setSaveStatus("saving");
    setSaveError(null);
    const res = await fetch(`/api/campaigns/${campaignId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, description, styleNotes, immersiveModeDefault }),
    });
    if (res.ok) {
      setSaveStatus("saved");
    } else {
      const data = await res.json().catch(() => ({}));
      setSaveStatus("error");
      setSaveError(data.error ?? "Could not save changes.");
    }
  }

  async function handleDelete() {
    if (deleteStatus !== "confirming") {
      setDeleteStatus("confirming");
      return;
    }
    setDeleteStatus("deleting");
    setDeleteError(null);
    const res = await fetch(`/api/campaigns/${campaignId}`, { method: "DELETE" });
    if (res.ok) {
      router.push("/");
    } else {
      const data = await res.json().catch(() => ({}));
      setDeleteStatus("error");
      setDeleteError(data.error ?? "Could not delete the campaign.");
    }
  }

  return (
    <main className="mx-auto w-full max-w-[64ch] px-6 py-16">
      <Link
        href={`/campaign/${campaignId}`}
        className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass"
      >
        ← {initialName}
      </Link>
      <h1 className="mt-3 font-serif text-2xl [font-variant:small-caps] text-ink">Campaign Settings</h1>

      <form onSubmit={handleSave} className="mt-10 flex flex-col gap-6">
        <Field label="Name">
          <input
            type="text"
            required
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setSaveStatus("idle");
            }}
            className={inputClass}
          />
        </Field>

        <Field label="Premise" hint="A sentence or two of flavor text the GM sees every turn.">
          <textarea
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              setSaveStatus("idle");
            }}
            rows={3}
            className={`${inputClass} resize-none`}
          />
        </Field>

        <Field
          label="Style notes"
          hint="Tone, content boundaries, pacing, death policy, vocabulary to avoid — layered on top of the app's own narration rules."
        >
          <textarea
            value={styleNotes}
            onChange={(e) => {
              setStyleNotes(e.target.value);
              setSaveStatus("idle");
            }}
            rows={8}
            className={`${inputClass} resize-none`}
          />
        </Field>

        <label className="flex items-center gap-2 font-sans text-sm text-ink-soft">
          <input
            type="checkbox"
            checked={immersiveModeDefault}
            onChange={(e) => {
              setImmersiveModeDefault(e.target.checked);
              setSaveStatus("idle");
            }}
            className="h-4 w-4 accent-accent"
          />
          Start in immersive mode by default
        </label>

        <div className="mt-2 flex items-center gap-4">
          <button
            type="submit"
            disabled={saveStatus === "saving" || !name.trim()}
            className="border border-brass px-5 py-2 font-sans text-xs uppercase tracking-wide text-brass hover:bg-brass hover:text-paper transition-colors disabled:opacity-50"
          >
            {saveStatus === "saving" ? "Saving…" : "Save changes"}
          </button>
          {saveStatus === "saved" && <span className="font-sans text-xs text-ink-faint">Saved.</span>}
          {saveStatus === "error" && <span className="font-sans text-xs text-accent">{saveError}</span>}
        </div>
      </form>

      <div className="mt-16 border-t border-line pt-8">
        <h2 className="font-serif text-lg [font-variant:small-caps] text-ink">Danger zone</h2>
        <p className="mt-2 text-sm text-ink-soft leading-relaxed">
          Permanently deletes this campaign — every entity, scene, roll, and setting. There is no undo.
        </p>
        <div className="mt-4 flex items-center gap-4">
          <button
            type="button"
            onClick={handleDelete}
            disabled={deleteStatus === "deleting"}
            className="border border-accent px-5 py-2 font-sans text-xs uppercase tracking-wide text-accent hover:bg-accent hover:text-paper transition-colors disabled:opacity-50"
          >
            {deleteStatus === "confirming"
              ? "Click again to permanently delete"
              : deleteStatus === "deleting"
                ? "Deleting…"
                : "Delete this campaign"}
          </button>
          {deleteStatus === "confirming" && (
            <button
              type="button"
              onClick={() => setDeleteStatus("idle")}
              className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass"
            >
              Cancel
            </button>
          )}
          {deleteStatus === "error" && <span className="font-sans text-xs text-accent">{deleteError}</span>}
        </div>
      </div>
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
