"use client";

import { useState } from "react";
import type {
  CompetenceLane,
  DraftEntityProposal,
  CampaignDraft,
  EntityType,
  ScenePresence,
  SceneState,
} from "@/lib/schema";
import { slugify } from "@/lib/schema";
import type { RefineTarget } from "@/lib/engine";

const ENTITY_TYPES: EntityType[] = ["character", "item", "location", "faction", "concept"];
const LANES: CompetenceLane[] = ["in-lane", "adjacent", "out-of-lane"];
const PRESENCES: ScenePresence[] = ["present", "departed", "dead"];

const EMPTY_SCENE: SceneState = {
  purpose: "",
  location: "",
  time: "",
  tone: "",
  actors: [],
  props: [],
  openThreads: [],
  events: [],
  previously: "",
};

interface FieldRow {
  key: string;
  value: string;
  locked: boolean;
}

function rowsFromEntity(entity: DraftEntityProposal): FieldRow[] {
  const lockedSet = new Set(entity.locked);
  return Object.entries(entity.fields).map(([key, value]) => ({
    key,
    value: typeof value === "string" ? value : JSON.stringify(value),
    locked: lockedSet.has(key),
  }));
}

function rowsToEntity(entity: DraftEntityProposal, rows: FieldRow[]): DraftEntityProposal {
  const fields: Record<string, unknown> = {};
  const locked: string[] = [];
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    fields[key] = row.value;
    if (row.locked) locked.push(key);
  }
  return { ...entity, fields, locked };
}

async function callRefine(campaignName: string, draft: CampaignDraft, target: RefineTarget, instruction: string) {
  const res = await fetch("/api/campaigns/draft/refine", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: campaignName, draft, target, instruction: instruction.trim() || undefined }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "That didn't work.");
  return data.result as
    | { kind: "field"; value: string }
    | { kind: "entity" | "new-entity"; entity: DraftEntityProposal };
}

export function DraftReview({
  campaignName,
  draft,
  setDraft,
  openingScene,
  setOpeningScene,
  skipped,
  busy,
  feedback,
  onFeedbackChange,
  onRequestChanges,
  onAccept,
  onStartOver,
}: {
  campaignName: string;
  draft: CampaignDraft;
  setDraft: (d: CampaignDraft) => void;
  openingScene: SceneState | null;
  setOpeningScene: (s: SceneState | null) => void;
  skipped: string[];
  busy: boolean;
  feedback: string;
  onFeedbackChange: (v: string) => void;
  onRequestChanges: (draft: CampaignDraft) => void;
  onAccept: (draft: CampaignDraft) => void;
  onStartOver: () => void;
}) {
  // Identifies which single scoped control is mid-request (e.g. "field:description",
  // "entity:kaeled", "new-entity") — everything else stays interactive, but only one AI call
  // runs at a time so two scoped edits can never race each other into the same draft.
  const [refining, setRefining] = useState<string | null>(null);
  // Bumped per-entity whenever an AI call replaces that entity wholesale, forcing its card to
  // remount (see DraftEntityCard's key below) so its in-progress local field rows reset to match —
  // manual keystrokes never touch this, only a scoped AI response does.
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [refineError, setRefineError] = useState<string | null>(null);

  const locked = busy || refining !== null;

  async function refineField(field: "description" | "styleNotes", instruction: string) {
    setRefining(`field:${field}`);
    setRefineError(null);
    try {
      const result = await callRefine(campaignName, draft, { kind: "field", field }, instruction);
      if (result.kind === "field") setDraft({ ...draft, [field]: result.value });
    } catch (err) {
      setRefineError(err instanceof Error ? err.message : "That didn't work.");
    } finally {
      setRefining(null);
    }
  }

  async function refineEntity(entityId: string, instruction: string) {
    setRefining(`entity:${entityId}`);
    setRefineError(null);
    try {
      const result = await callRefine(campaignName, draft, { kind: "entity", entityId }, instruction);
      if (result.kind === "entity") {
        setDraft({ ...draft, entities: draft.entities.map((e) => (e.id === entityId ? result.entity : e)) });
        setRevisions((r) => ({ ...r, [entityId]: (r[entityId] ?? 0) + 1 }));
      }
    } catch (err) {
      setRefineError(err instanceof Error ? err.message : "That didn't work.");
    } finally {
      setRefining(null);
    }
  }

  async function suggestNewEntity(instruction: string) {
    setRefining("new-entity");
    setRefineError(null);
    try {
      const result = await callRefine(campaignName, draft, { kind: "new-entity" }, instruction);
      if (result.kind === "new-entity") setDraft({ ...draft, entities: [...draft.entities, result.entity] });
    } catch (err) {
      setRefineError(err instanceof Error ? err.message : "That didn't work.");
    } finally {
      setRefining(null);
    }
  }

  async function regenerateOpeningScene(instruction: string) {
    setRefining("opening-scene");
    setRefineError(null);
    try {
      const res = await fetch("/api/campaigns/draft/scene", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: campaignName, draft, instruction: instruction.trim() || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "That didn't work.");
      setOpeningScene(data.result.draft as SceneState);
    } catch (err) {
      setRefineError(err instanceof Error ? err.message : "That didn't work.");
    } finally {
      setRefining(null);
    }
  }

  function addBlankEntity() {
    const id = uniqueId("new-entity", draft.entities);
    const blank: DraftEntityProposal = {
      id,
      type: "character",
      name: "",
      summary: "",
      surface: "",
      tags: [],
      fields: {},
      locked: [],
      competences: [],
      body: "",
      pinned: false,
      isPlayer: false,
    };
    setDraft({ ...draft, entities: [...draft.entities, blank] });
  }

  function updateEntity(entityId: string, next: DraftEntityProposal) {
    setDraft({ ...draft, entities: draft.entities.map((e) => (e.id === entityId ? next : e)) });
  }

  function removeEntity(entityId: string) {
    setDraft({ ...draft, entities: draft.entities.filter((e) => e.id !== entityId) });
  }

  const knownFieldKeys = Array.from(new Set(draft.entities.flatMap((e) => Object.keys(e.fields)))).sort();

  const idCounts = new Map<string, number>();
  for (const e of draft.entities) idCounts.set(e.id, (idCounts.get(e.id) ?? 0) + 1);
  const duplicateIds = Array.from(idCounts.entries()).filter(([, count]) => count > 1).map(([id]) => id);

  return (
    <div className="mt-10 flex flex-col gap-8">
      <ScopedTextField
        label="Premise"
        hint="A sentence or two of flavor text the GM sees every turn."
        value={draft.description}
        onChange={(value) => setDraft({ ...draft, description: value })}
        disabled={locked}
        busy={refining === "field:description"}
        onFleshOut={(instruction) => refineField("description", instruction)}
      />

      <ScopedTextField
        label="Style notes"
        hint="Tone, content boundaries, pacing."
        value={draft.styleNotes}
        onChange={(value) => setDraft({ ...draft, styleNotes: value })}
        disabled={locked}
        busy={refining === "field:styleNotes"}
        onFleshOut={(instruction) => refineField("styleNotes", instruction)}
      />

      {refineError && <p className="font-sans text-xs text-accent">{refineError}</p>}

      <div>
        <div className="flex items-baseline justify-between">
          <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">
            Proposed entities ({draft.entities.length})
          </span>
        </div>
        <div className="mt-3 flex flex-col gap-4">
          {draft.entities.map((entity) => (
            <DraftEntityCard
              key={`${entity.id}:${revisions[entity.id] ?? 0}`}
              entity={entity}
              onChange={(next) => updateEntity(entity.id, next)}
              onRemove={() => removeEntity(entity.id)}
              onFleshOut={(instruction) => refineEntity(entity.id, instruction)}
              disabled={locked}
              busy={refining === `entity:${entity.id}`}
              knownFieldKeys={knownFieldKeys}
              duplicateId={duplicateIds.includes(entity.id)}
            />
          ))}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-4">
          <button
            type="button"
            onClick={addBlankEntity}
            disabled={locked}
            className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
          >
            + Add entity by hand
          </button>
          <AiFleshOutButton label="Suggest another entity" disabled={locked} busy={refining === "new-entity"} onRun={suggestNewEntity} />
        </div>
        {duplicateIds.length > 0 && (
          <p className="mt-2 font-sans text-xs text-accent">
            Two or more entities share the id &ldquo;{duplicateIds.join(", ")}&rdquo; — give each a distinct id
            before accepting, or the later one will silently overwrite the earlier one on save.
          </p>
        )}
      </div>

      <OpeningSceneEditor
        scene={openingScene}
        onChange={setOpeningScene}
        onAddBlank={() => setOpeningScene(EMPTY_SCENE)}
        onRegenerate={regenerateOpeningScene}
        disabled={locked}
        busy={refining === "opening-scene"}
      />

      {skipped.length > 0 && (
        <p className="font-sans text-xs text-ink-faint">
          {skipped.length} proposed item{skipped.length === 1 ? "" : "s"} didn&rsquo;t parse and were dropped.
        </p>
      )}

      <div className="flex flex-col gap-2">
        <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">Request changes to everything</span>
        <p className="-mt-1 font-sans text-xs text-ink-faint">
          For broad asks that touch the whole draft at once. For a single field or entity, use the &ldquo;Flesh
          out&rdquo;/&ldquo;Suggest&rdquo; controls above instead — they leave everything else untouched.
        </p>
        <textarea
          value={feedback}
          onChange={(e) => onFeedbackChange(e.target.value)}
          placeholder="Make the tone darker overall. Add one more antagonist faction."
          rows={3}
          disabled={locked}
          className={`${inputClass} resize-none`}
        />
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <button
          type="button"
          onClick={() => onAccept(draft)}
          disabled={locked || duplicateIds.length > 0}
          className="border border-brass px-5 py-2 font-sans text-xs uppercase tracking-wide text-brass hover:bg-brass hover:text-paper transition-colors disabled:opacity-50"
        >
          {busy ? "Working…" : "Accept & begin the story"}
        </button>
        <button
          type="button"
          onClick={() => onRequestChanges(draft)}
          disabled={locked || !feedback.trim()}
          className="border border-line px-5 py-2 font-sans text-xs uppercase tracking-wide text-ink hover:border-brass hover:text-brass transition-colors disabled:opacity-50"
        >
          Request changes
        </button>
        <button
          type="button"
          onClick={onStartOver}
          disabled={locked}
          className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
        >
          Start over
        </button>
      </div>
    </div>
  );
}

function uniqueId(base: string, existing: DraftEntityProposal[]): string {
  const ids = new Set(existing.map((e) => e.id));
  if (!ids.has(base)) return base;
  let i = 2;
  while (ids.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

/** A short, inline instruction input paired with an AI button — collapsed to just the button
 *  until clicked, so a user who wants the default "use your judgment" behavior never has to type
 *  anything, while one who wants to steer it can. */
function AiFleshOutButton({
  label,
  disabled,
  busy,
  onRun,
}: {
  label: string;
  disabled: boolean;
  busy: boolean;
  onRun: (instruction: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [instruction, setInstruction] = useState("");

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        disabled={disabled}
        className="font-sans text-xs uppercase tracking-wide text-brass hover:underline disabled:opacity-50"
      >
        {label}
      </button>
    );
  }

  return (
    <div className="flex flex-1 flex-wrap items-center gap-2">
      <input
        type="text"
        value={instruction}
        onChange={(e) => setInstruction(e.target.value)}
        placeholder={`Optional — e.g. "make her older", or leave blank`}
        disabled={disabled}
        className={`${inputBase} min-w-[16rem] flex-1`}
      />
      <button
        type="button"
        onClick={() => {
          onRun(instruction);
          setOpen(false);
          setInstruction("");
        }}
        disabled={disabled}
        className="flex-none font-sans text-xs uppercase tracking-wide text-brass hover:underline disabled:opacity-50"
      >
        {busy ? "Working…" : `Go`}
      </button>
      <button
        type="button"
        onClick={() => {
          setOpen(false);
          setInstruction("");
        }}
        disabled={disabled}
        className="flex-none font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
      >
        Cancel
      </button>
    </div>
  );
}

function ScopedTextField({
  label,
  hint,
  value,
  onChange,
  disabled,
  busy,
  onFleshOut,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
  busy: boolean;
  onFleshOut: (instruction: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-4">
        <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">{label}</span>
        <AiFleshOutButton label="Flesh out" disabled={disabled} busy={busy} onRun={onFleshOut} />
      </div>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        rows={3}
        className={`${inputClass} resize-none`}
      />
      <span className="font-sans text-xs text-ink-faint">{hint}</span>
    </div>
  );
}

function OpeningSceneEditor({
  scene,
  onChange,
  onAddBlank,
  onRegenerate,
  disabled,
  busy,
}: {
  scene: SceneState | null;
  onChange: (next: SceneState) => void;
  onAddBlank: () => void;
  onRegenerate: (instruction: string) => void;
  disabled: boolean;
  busy: boolean;
}) {
  if (!scene) {
    return (
      <div className="flex flex-wrap items-center gap-4">
        <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">Opening scene</span>
        <button
          type="button"
          onClick={onAddBlank}
          disabled={disabled}
          className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
        >
          + Add by hand
        </button>
        <AiFleshOutButton label="Generate one" disabled={disabled} busy={busy} onRun={onRegenerate} />
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-baseline justify-between gap-4">
        <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">Opening scene</span>
        <AiFleshOutButton label="Regenerate" disabled={disabled} busy={busy} onRun={onRegenerate} />
      </div>
      <p className="mt-1 font-sans text-xs text-ink-faint">
        This grounds the GM&rsquo;s opening beat instead of leaving it to invent one from nothing — it&rsquo;s
        accepted along with everything else above, not a separate step.
      </p>

      <div className="mt-3 border border-line px-4 py-3">
        <Field label="Purpose" hint="What this scene is for — the GM checks this to decide when the scene should end.">
          <textarea
            value={scene.purpose}
            onChange={(e) => onChange({ ...scene, purpose: e.target.value })}
            disabled={disabled}
            rows={2}
            className={`${inputClass} resize-none`}
          />
        </Field>

        <fieldset className="mt-3 flex min-w-0 flex-col gap-2">
          <legend className="font-sans text-[10px] uppercase tracking-wide text-ink-faint">Who&rsquo;s there</legend>
          {scene.actors.map((actor, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                placeholder="name"
                value={actor.name}
                onChange={(e) =>
                  onChange({
                    ...scene,
                    actors: scene.actors.map((a, j) => (j === i ? { ...a, name: e.target.value } : a)),
                  })
                }
                disabled={disabled}
                className={`${inputBase} w-36 flex-none text-xs`}
              />
              <select
                value={actor.presence}
                onChange={(e) =>
                  onChange({
                    ...scene,
                    actors: scene.actors.map((a, j) =>
                      j === i ? { ...a, presence: e.target.value as ScenePresence } : a
                    ),
                  })
                }
                disabled={disabled}
                className={`${inputBase} w-28 flex-none text-xs`}
              >
                {PRESENCES.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
              <input
                type="text"
                placeholder="status — what they're doing"
                value={actor.status}
                onChange={(e) =>
                  onChange({
                    ...scene,
                    actors: scene.actors.map((a, j) => (j === i ? { ...a, status: e.target.value } : a)),
                  })
                }
                disabled={disabled}
                className={`${inputBase} flex-1 text-xs`}
              />
              <input
                type="text"
                placeholder="where"
                value={actor.where}
                onChange={(e) =>
                  onChange({
                    ...scene,
                    actors: scene.actors.map((a, j) => (j === i ? { ...a, where: e.target.value } : a)),
                  })
                }
                disabled={disabled}
                className={`${inputBase} w-40 flex-none text-xs`}
              />
              <button
                type="button"
                onClick={() => onChange({ ...scene, actors: scene.actors.filter((_, j) => j !== i) })}
                disabled={disabled}
                className="flex-none font-sans text-xs text-ink-faint hover:text-accent disabled:opacity-50"
              >
                ✕
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() =>
              onChange({
                ...scene,
                actors: [...scene.actors, { name: "", presence: "present", status: "", where: "" }],
              })
            }
            disabled={disabled}
            className="self-start font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
          >
            + Add actor
          </button>
        </fieldset>

        <fieldset className="mt-3 flex min-w-0 flex-col gap-2">
          <legend className="font-sans text-[10px] uppercase tracking-wide text-ink-faint">Where things are</legend>
          {scene.props.map((prop, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                placeholder="object"
                value={prop.name}
                onChange={(e) =>
                  onChange({ ...scene, props: scene.props.map((p, j) => (j === i ? { ...p, name: e.target.value } : p)) })
                }
                disabled={disabled}
                className={`${inputBase} w-40 flex-none text-xs`}
              />
              <input
                type="text"
                placeholder="where"
                value={prop.where}
                onChange={(e) =>
                  onChange({ ...scene, props: scene.props.map((p, j) => (j === i ? { ...p, where: e.target.value } : p)) })
                }
                disabled={disabled}
                className={`${inputBase} flex-1 text-xs`}
              />
              <button
                type="button"
                onClick={() => onChange({ ...scene, props: scene.props.filter((_, j) => j !== i) })}
                disabled={disabled}
                className="flex-none font-sans text-xs text-ink-faint hover:text-accent disabled:opacity-50"
              >
                ✕
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => onChange({ ...scene, props: [...scene.props, { name: "", where: "" }] })}
            disabled={disabled}
            className="self-start font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
          >
            + Add prop
          </button>
        </fieldset>

        <fieldset className="mt-3 flex min-w-0 flex-col gap-2">
          <legend className="font-sans text-[10px] uppercase tracking-wide text-ink-faint">Open threads</legend>
          {scene.openThreads.map((thread, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                placeholder="question the fiction has raised"
                value={thread.question}
                onChange={(e) =>
                  onChange({
                    ...scene,
                    openThreads: scene.openThreads.map((t, j) => (j === i ? { ...t, question: e.target.value } : t)),
                  })
                }
                disabled={disabled}
                className={`${inputBase} flex-1 text-xs`}
              />
              <label className="flex flex-none items-center gap-1 font-sans text-[10px] text-ink-faint">
                <input
                  type="checkbox"
                  checked={thread.resolved}
                  onChange={(e) =>
                    onChange({
                      ...scene,
                      openThreads: scene.openThreads.map((t, j) => (j === i ? { ...t, resolved: e.target.checked } : t)),
                    })
                  }
                  disabled={disabled}
                  className="h-3.5 w-3.5 accent-accent"
                />
                resolved
              </label>
              <button
                type="button"
                onClick={() => onChange({ ...scene, openThreads: scene.openThreads.filter((_, j) => j !== i) })}
                disabled={disabled}
                className="flex-none font-sans text-xs text-ink-faint hover:text-accent disabled:opacity-50"
              >
                ✕
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() =>
              onChange({
                ...scene,
                openThreads: [...scene.openThreads, { id: slugify(`thread-${Date.now()}`), question: "", resolved: false }],
              })
            }
            disabled={disabled}
            className="self-start font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
          >
            + Add thread
          </button>
        </fieldset>

        <Field label="Recap so far" hint="Only relevant if this isn't the very first scene.">
          <textarea
            value={scene.previously}
            onChange={(e) => onChange({ ...scene, previously: e.target.value })}
            disabled={disabled}
            rows={2}
            className={`${inputClass} mt-1.5 resize-none text-sm`}
          />
        </Field>
      </div>
    </div>
  );
}

function DraftEntityCard({
  entity,
  onChange,
  onRemove,
  onFleshOut,
  disabled,
  busy,
  knownFieldKeys,
  duplicateId,
}: {
  entity: DraftEntityProposal;
  onChange: (next: DraftEntityProposal) => void;
  onRemove: () => void;
  onFleshOut: (instruction: string) => void;
  disabled: boolean;
  busy: boolean;
  knownFieldKeys: string[];
  duplicateId: boolean;
}) {
  const [rows, setRows] = useState<FieldRow[]>(() => rowsFromEntity(entity));

  function setRowsAndPropagate(next: FieldRow[]) {
    setRows(next);
    onChange(rowsToEntity(entity, next));
  }

  return (
    <div className={`border px-4 py-3 ${duplicateId ? "border-accent" : "border-line"}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <input
            type="text"
            placeholder="Name"
            value={entity.name}
            onChange={(e) => onChange({ ...entity, name: e.target.value })}
            disabled={disabled}
            className={`${inputBase} min-w-[12rem] flex-1 font-serif text-base`}
          />
          <select
            value={entity.type}
            onChange={(e) => onChange({ ...entity, type: e.target.value as EntityType })}
            disabled={disabled}
            className={`${inputBase} w-32 flex-none`}
          >
            {ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          onClick={onRemove}
          disabled={disabled}
          className="flex-none font-sans text-xs text-ink-faint hover:text-accent disabled:opacity-50"
          title="Remove this entity from the draft"
        >
          ✕ Remove
        </button>
      </div>

      <div className="mt-2 flex items-center gap-2">
        <span className="font-sans text-[10px] uppercase tracking-wide text-ink-faint">id</span>
        <input
          type="text"
          value={entity.id}
          onChange={(e) => onChange({ ...entity, id: slugify(e.target.value) })}
          disabled={disabled}
          className={`${inputBase} w-48 flex-none font-mono text-xs`}
        />
        {duplicateId && <span className="font-sans text-xs text-accent">shared with another entity below</span>}
      </div>

      <textarea
        value={entity.summary}
        onChange={(e) => onChange({ ...entity, summary: e.target.value })}
        disabled={disabled}
        placeholder="One-line summary, evergreen — shown when this entity isn't in the active scene."
        rows={2}
        className={`${inputClass} mt-2 resize-none text-sm`}
      />

      {entity.type === "character" && (
        <input
          type="text"
          value={entity.surface}
          onChange={(e) => onChange({ ...entity, surface: e.target.value })}
          disabled={disabled}
          placeholder={
            entity.isPlayer
              ? "Surface impression — what a stranger could notice at a glance (the only part of this " +
                "sheet strangers get to react to on sight)"
              : "Surface impression — optional, a physically-observable detail"
          }
          className={`${inputClass} mt-2 text-sm`}
        />
      )}

      <input
        type="text"
        value={entity.tags.join(", ")}
        onChange={(e) =>
          onChange({ ...entity, tags: e.target.value.split(",").map((t) => t.trim()).filter(Boolean) })
        }
        disabled={disabled}
        placeholder="Tags, comma-separated"
        className={`${inputClass} mt-2 text-xs`}
      />

      <div className="mt-2 flex flex-wrap gap-4">
        <label className="flex items-center gap-2 font-sans text-xs text-ink-soft">
          <input
            type="checkbox"
            checked={entity.pinned}
            onChange={(e) => onChange({ ...entity, pinned: e.target.checked })}
            disabled={disabled}
            className="h-4 w-4 accent-accent"
          />
          Always describe in full
        </label>
        {entity.type === "character" && (
          <label className="flex items-center gap-2 font-sans text-xs text-ink-soft">
            <input
              type="checkbox"
              checked={entity.isPlayer}
              onChange={(e) => onChange({ ...entity, isPlayer: e.target.checked })}
              disabled={disabled}
              className="h-4 w-4 accent-accent"
            />
            Player character
          </label>
        )}
      </div>

      <textarea
        value={entity.body}
        onChange={(e) => onChange({ ...entity, body: e.target.value })}
        disabled={disabled}
        placeholder="Freeform backstory, personality, secrets."
        rows={3}
        className={`${inputClass} mt-2 resize-y text-sm`}
      />

      <fieldset className="mt-3 flex min-w-0 flex-col gap-2">
        <legend className="font-sans text-[10px] uppercase tracking-wide text-ink-faint">Fields</legend>
        <datalist id="draft-known-field-keys">
          {knownFieldKeys.map((key) => (
            <option key={key} value={key} />
          ))}
        </datalist>
        {rows.map((row, i) => (
          <div key={i} className="flex items-center gap-2">
            <input
              type="text"
              placeholder="key"
              list="draft-known-field-keys"
              value={row.key}
              onChange={(e) => setRowsAndPropagate(rows.map((r, j) => (j === i ? { ...r, key: e.target.value } : r)))}
              disabled={disabled}
              className={`${inputBase} w-32 flex-none text-xs`}
            />
            <input
              type="text"
              placeholder="value"
              value={row.value}
              onChange={(e) => setRowsAndPropagate(rows.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)))}
              disabled={disabled}
              className={`${inputBase} flex-1 text-xs`}
            />
            <label className="flex flex-none items-center gap-1 font-sans text-[10px] text-ink-faint" title="Suggested only — you confirm the actual lock once play begins">
              <input
                type="checkbox"
                checked={row.locked}
                onChange={(e) => setRowsAndPropagate(rows.map((r, j) => (j === i ? { ...r, locked: e.target.checked } : r)))}
                disabled={disabled}
                className="h-3.5 w-3.5 accent-accent"
              />
              locked
            </label>
            <button
              type="button"
              onClick={() => setRowsAndPropagate(rows.filter((_, j) => j !== i))}
              disabled={disabled}
              className="flex-none font-sans text-xs text-ink-faint hover:text-accent disabled:opacity-50"
            >
              ✕
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => setRowsAndPropagate([...rows, { key: "", value: "", locked: false }])}
          disabled={disabled}
          className="self-start font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
        >
          + Add field
        </button>
      </fieldset>

      {entity.type === "character" && (
      <fieldset className="mt-3 flex min-w-0 flex-col gap-2">
        <legend className="font-sans text-[10px] uppercase tracking-wide text-ink-faint">Competences</legend>
        {entity.competences.map((c, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              placeholder="domain"
              value={c.domain}
              onChange={(e) =>
                onChange({
                  ...entity,
                  competences: entity.competences.map((r, j) => (j === i ? { ...r, domain: e.target.value } : r)),
                })
              }
              disabled={disabled}
              className={`${inputBase} w-40 flex-none text-xs`}
            />
            <select
              value={c.lane}
              onChange={(e) =>
                onChange({
                  ...entity,
                  competences: entity.competences.map((r, j) =>
                    j === i ? { ...r, lane: e.target.value as CompetenceLane } : r
                  ),
                })
              }
              disabled={disabled}
              className={`${inputBase} w-28 flex-none text-xs`}
            >
              {LANES.map((lane) => (
                <option key={lane} value={lane}>
                  {lane}
                </option>
              ))}
            </select>
            <input
              type="text"
              placeholder="why"
              value={c.grounding}
              onChange={(e) =>
                onChange({
                  ...entity,
                  competences: entity.competences.map((r, j) => (j === i ? { ...r, grounding: e.target.value } : r)),
                })
              }
              disabled={disabled}
              className={`${inputBase} flex-1 text-xs`}
            />
            <button
              type="button"
              onClick={() => onChange({ ...entity, competences: entity.competences.filter((_, j) => j !== i) })}
              disabled={disabled}
              className="flex-none font-sans text-xs text-ink-faint hover:text-accent disabled:opacity-50"
            >
              ✕
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() =>
            onChange({
              ...entity,
              competences: [...entity.competences, { domain: "", lane: "adjacent" as CompetenceLane, grounding: "" }],
            })
          }
          disabled={disabled}
          className="self-start font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass disabled:opacity-50"
        >
          + Add competence
        </button>
      </fieldset>
      )}

      <div className="mt-3">
        <AiFleshOutButton label="Flesh out this entity" disabled={disabled} busy={busy} onRun={onFleshOut} />
      </div>
    </div>
  );
}

const inputBase = "border-b border-line bg-transparent py-1.5 font-sans text-sm text-ink focus:outline-none focus:border-brass";
const inputClass = `${inputBase} w-full`;

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">{label}</span>
      {children}
      {hint && <span className="font-sans text-xs text-ink-faint">{hint}</span>}
    </label>
  );
}
