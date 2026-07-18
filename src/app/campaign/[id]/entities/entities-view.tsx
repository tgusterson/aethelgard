"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { Competence, CompetenceLane, Entity, EntityType } from "@/lib/schema";

interface EntitiesViewProps {
  campaignId: string;
  campaignName: string;
}

const ENTITY_TYPES: EntityType[] = ["character", "item", "location", "faction", "concept"];
const LANES: CompetenceLane[] = ["in-lane", "adjacent", "out-of-lane"];

/** Mirrors settings-view.tsx's campaign-delete pattern: a two-click inline confirm, not a native
 *  `confirm()` dialog — this app has exactly one "danger zone" UX and it isn't a browser alert. */
type DeleteStatus = "idle" | "confirming" | "deleting" | "error";

interface FieldRow {
  key: string;
  value: string;
  locked: boolean;
}

/** Form-local shape, not `InventoryItem` directly — `entityId` needs to be a controlled empty
 *  string while editing, not `undefined`, and is only trimmed back down to "absent" on save. */
interface InventoryRow {
  entityId: string;
  name: string;
  note: string;
}

interface FormState {
  name: string;
  type: EntityType;
  summary: string;
  surface: string;
  tags: string;
  pinned: boolean;
  isPlayer: boolean;
  body: string;
  fields: FieldRow[];
  competences: Competence[];
  inventory: InventoryRow[];
}

const EMPTY_FORM: FormState = {
  name: "",
  type: "character",
  summary: "",
  surface: "",
  tags: "",
  pinned: false,
  isPlayer: false,
  body: "",
  fields: [],
  competences: [],
  inventory: [],
};

function entityToForm(entity: Entity, body: string): FormState {
  const lockedSet = new Set(entity.locked);
  return {
    name: entity.name,
    type: entity.type,
    summary: entity.summary,
    surface: entity.surface,
    tags: entity.tags.join(", "),
    pinned: entity.pinned,
    isPlayer: entity.isPlayer,
    body,
    fields: Object.entries(entity.fields).map(([key, value]) => ({
      key,
      value: typeof value === "string" ? value : JSON.stringify(value),
      locked: lockedSet.has(key),
    })),
    competences: entity.competences,
    inventory: entity.inventory.map((i) => ({ entityId: i.entityId ?? "", name: i.name, note: i.note })),
  };
}

export function EntitiesView({ campaignId, campaignName }: EntitiesViewProps) {
  const [entities, setEntities] = useState<Entity[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | "new" | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [loadingForm, setLoadingForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleteStatus, setDeleteStatus] = useState<DeleteStatus>("idle");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    const res = await fetch(`/api/campaigns/${campaignId}/entities`);
    if (res.ok) {
      const data = await res.json();
      setEntities(data.entities);
    }
  }

  useEffect(() => {
    // One-time fetch-on-mount populating list state — same pattern as chat-view's fetchLog.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaignId]);

  async function selectEntity(id: string) {
    setSelectedId(id);
    setLoadingForm(true);
    setError(null);
    setDeleteStatus("idle");
    setDeleteError(null);
    const res = await fetch(`/api/campaigns/${campaignId}/entities/${id}`);
    if (res.ok) {
      const data = await res.json();
      setForm(entityToForm(data.entity, data.body));
    }
    setLoadingForm(false);
  }

  function startNew() {
    setSelectedId("new");
    setForm(EMPTY_FORM);
    setError(null);
    setDeleteStatus("idle");
    setDeleteError(null);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);

    const fields: Record<string, string> = {};
    const locked: string[] = [];
    for (const row of form.fields) {
      if (!row.key.trim()) continue;
      fields[row.key.trim()] = row.value;
      if (row.locked) locked.push(row.key.trim());
    }

    const payload = {
      name: form.name.trim(),
      type: form.type,
      summary: form.summary.trim(),
      surface: form.surface.trim(),
      tags: form.tags.split(",").map((t) => t.trim()).filter(Boolean),
      pinned: form.pinned,
      isPlayer: form.isPlayer,
      body: form.body,
      fields,
      locked,
      competences: form.competences.filter((c) => c.domain.trim() && c.grounding.trim()),
      inventory: form.inventory
        .filter((i) => i.name.trim())
        .map((i) => ({ ...(i.entityId.trim() ? { entityId: i.entityId.trim() } : {}), name: i.name.trim(), note: i.note.trim() })),
    };

    const isNew = selectedId === "new";
    const url = isNew
      ? `/api/campaigns/${campaignId}/entities`
      : `/api/campaigns/${campaignId}/entities/${selectedId}`;
    const res = await fetch(url, {
      method: isNew ? "POST" : "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (res.ok) {
      const data = await res.json();
      await refresh();
      setSelectedId(data.entity.id);
    } else {
      const data = await res.json().catch(() => ({}));
      setError(data.error ?? "Could not save.");
    }
    setSaving(false);
  }

  // Same two-click inline confirm as settings-view.tsx's campaign delete — first click arms it,
  // second click (while still "confirming") actually deletes. No undo past that point (see
  // entity-store.ts's deleteEntity).
  async function handleDelete() {
    if (selectedId === null || selectedId === "new") return;
    if (deleteStatus !== "confirming") {
      setDeleteStatus("confirming");
      return;
    }
    setDeleteStatus("deleting");
    setDeleteError(null);
    const res = await fetch(`/api/campaigns/${campaignId}/entities/${selectedId}`, { method: "DELETE" });
    if (res.ok) {
      setSelectedId(null);
      setForm(EMPTY_FORM);
      setDeleteStatus("idle");
      await refresh();
    } else {
      const data = await res.json().catch(() => ({}));
      setDeleteStatus("error");
      setDeleteError(data.error ?? "Could not delete.");
    }
  }

  const grouped = entities
    ? ENTITY_TYPES.map((type) => ({ type, items: entities.filter((e) => e.type === type) })).filter(
        (g) => g.items.length > 0
      )
    : [];

  // Every key already in use across the whole cast, surfaced as suggestions so a user reaching
  // for "distinguishing feature" notices "appearance" already exists instead of splitting the
  // same fact across two field names.
  const knownFieldKeys = Array.from(new Set((entities ?? []).flatMap((e) => Object.keys(e.fields)))).sort();

  return (
    <main className="mx-auto flex w-full max-w-[100ch] flex-1 flex-col px-6 py-10">
      <div className="flex items-baseline justify-between">
        <div>
          <Link href={`/campaign/${campaignId}`} className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass">
            ← {campaignName}
          </Link>
          <h1 className="mt-1 font-serif text-2xl [font-variant:small-caps] text-ink">Cast &amp; World</h1>
        </div>
      </div>

      <div className="mt-8 grid grid-cols-1 gap-8 md:grid-cols-[minmax(0,20ch)_1fr]">
        <div className="flex flex-col gap-6">
          <button
            type="button"
            onClick={startNew}
            className="border border-line px-4 py-2 font-sans text-xs uppercase tracking-wide text-ink hover:border-brass hover:text-brass transition-colors"
          >
            + New entity
          </button>

          {entities === null && <p className="font-sans text-sm text-ink-faint">Loading…</p>}
          {entities?.length === 0 && <p className="font-sans text-sm text-ink-faint">Nothing here yet.</p>}

          {grouped.map((group) => (
            <div key={group.type}>
              <h2 className="font-sans text-xs uppercase tracking-wide text-ink-faint">{group.type}</h2>
              <ul className="mt-1.5 flex flex-col">
                {group.items.map((entity) => (
                  <li key={entity.id}>
                    <button
                      type="button"
                      onClick={() => void selectEntity(entity.id)}
                      className={`w-full truncate py-1 text-left font-serif text-sm hover:text-brass ${
                        selectedId === entity.id ? "text-brass" : "text-ink-soft"
                      }`}
                    >
                      {entity.name}
                      {entity.isPlayer && " ★"}
                      {entity.pinned && !entity.isPlayer && " ●"}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div>
          {selectedId === null && (
            <p className="text-ink-soft leading-relaxed">
              Select an entity to edit, or create a new one. ★ marks the player character, ● marks a
              pinned entity always kept in full context.
            </p>
          )}
          {selectedId !== null && (loadingForm ? (
            <p className="font-sans text-sm text-ink-faint">Loading…</p>
          ) : (
            <EntityForm
              key={selectedId}
              form={form}
              setForm={setForm}
              onSubmit={handleSave}
              saving={saving}
              error={error}
              isNew={selectedId === "new"}
              knownFieldKeys={knownFieldKeys}
              onDelete={selectedId === "new" ? undefined : handleDelete}
              deleteStatus={deleteStatus}
              deleteError={deleteError}
              onCancelDelete={() => setDeleteStatus("idle")}
            />
          ))}
        </div>
      </div>
    </main>
  );
}

function EntityForm({
  form,
  setForm,
  onSubmit,
  saving,
  error,
  isNew,
  knownFieldKeys,
  onDelete,
  deleteStatus,
  deleteError,
  onCancelDelete,
}: {
  form: FormState;
  setForm: (f: FormState) => void;
  onSubmit: (e: React.FormEvent) => void;
  saving: boolean;
  error: string | null;
  isNew: boolean;
  knownFieldKeys: string[];
  onDelete?: () => void;
  deleteStatus?: "idle" | "confirming" | "deleting" | "error";
  deleteError?: string | null;
  onCancelDelete?: () => void;
}) {
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-6">
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
        <Field label="Name">
          <input
            type="text"
            required
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            className={inputClass}
          />
        </Field>
        <Field label="Type">
          <select
            value={form.type}
            onChange={(e) => setForm({ ...form, type: e.target.value as EntityType })}
            className={inputClass}
          >
            {ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <Field label="Summary" hint="One line, evergreen — shown when this entity isn't in the active scene.">
        <input
          type="text"
          required
          value={form.summary}
          onChange={(e) => setForm({ ...form, summary: e.target.value })}
          className={inputClass}
        />
      </Field>

      {form.type === "character" && (
        <Field
          label="Surface impression"
          hint={
            form.isPlayer
              ? "What a total stranger could plausibly notice at a glance (bearing, obvious gear, manner) — " +
                "the only part of this sheet the narrator will let a stranger react to on sight. Everything " +
                "in Summary above is treated as private backstory a stranger has no way to already know."
              : "Optional — a physically-observable detail, distinct from Summary's backstory."
          }
        >
          <input
            type="text"
            value={form.surface}
            onChange={(e) => setForm({ ...form, surface: e.target.value })}
            className={inputClass}
          />
        </Field>
      )}

      <Field label="Tags" hint="Comma-separated.">
        <input
          type="text"
          value={form.tags}
          onChange={(e) => setForm({ ...form, tags: e.target.value })}
          className={inputClass}
        />
      </Field>

      <div className="flex flex-wrap gap-6">
        <label className="flex items-center gap-2 font-sans text-sm text-ink-soft">
          <input
            type="checkbox"
            checked={form.pinned}
            onChange={(e) => setForm({ ...form, pinned: e.target.checked })}
            className="h-4 w-4 accent-accent"
          />
          Always describe in full, not summarized
        </label>
        {form.type === "character" && (
          <label className="flex items-center gap-2 font-sans text-sm text-ink-soft">
            <input
              type="checkbox"
              checked={form.isPlayer}
              onChange={(e) => setForm({ ...form, isPlayer: e.target.checked })}
              className="h-4 w-4 accent-accent"
            />
            This is the player character
          </label>
        )}
      </div>
      <p className="-mt-4 font-sans text-xs text-ink-faint">
        {form.type === "character"
          ? "The player character always gets full detail regardless of this checkbox — reach for it " +
            "instead for a recurring major NPC you want the narrator to always know in depth, even in " +
            "scenes where they haven’t been mentioned recently."
          : "Reach for this for a recurring major faction or location you want the narrator to always " +
            "know in depth, even when it hasn’t come up recently."}
      </p>

      <Field label="Notes" hint="Freeform prose. Extraction can only append here, never rewrite what's already written.">
        <textarea
          value={form.body}
          onChange={(e) => setForm({ ...form, body: e.target.value })}
          rows={5}
          className={`${inputClass} resize-y`}
        />
      </Field>

      <fieldset className="flex min-w-0 flex-col gap-3">
        <legend className="font-sans text-xs uppercase tracking-wide text-ink-faint">Fields</legend>
        <p className="-mt-1 font-sans text-xs text-ink-faint">
          Any key name works — nothing enforces a fixed list, so start typing to see keys already used
          elsewhere in this cast and reuse one instead of splitting the same fact under two names. A few
          specific names get special treatment in play: <code>appearance</code> fills in once and is then
          locked forever; <code>alias</code> is read as an active cover identity the narrator must respect;
          any key containing &ldquo;gear&rdquo;, &ldquo;weapon&rdquo;, or &ldquo;armor&rdquo; gets an extra
          check against invented equipment. Anything else is just a plain fact with no special behavior.
        </p>
        <datalist id="known-field-keys">
          {knownFieldKeys.map((key) => (
            <option key={key} value={key} />
          ))}
        </datalist>
        {form.fields.map((row, i) => (
          <div key={i} className="flex items-center gap-2">
            <input
              type="text"
              placeholder="key"
              list="known-field-keys"
              value={row.key}
              onChange={(e) =>
                setForm({ ...form, fields: form.fields.map((r, j) => (j === i ? { ...r, key: e.target.value } : r)) })
              }
              className={`${inputBase} w-32 flex-none`}
            />
            <input
              type="text"
              placeholder="value"
              value={row.value}
              onChange={(e) =>
                setForm({ ...form, fields: form.fields.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)) })
              }
              className={`${inputBase} flex-1`}
            />
            <label className="flex flex-none items-center gap-1 font-sans text-xs text-ink-faint" title="Locked fields can never be rewritten by the AI">
              <input
                type="checkbox"
                checked={row.locked}
                onChange={(e) =>
                  setForm({
                    ...form,
                    fields: form.fields.map((r, j) => (j === i ? { ...r, locked: e.target.checked } : r)),
                  })
                }
                className="h-4 w-4 accent-accent"
              />
              locked
            </label>
            <button
              type="button"
              onClick={() => setForm({ ...form, fields: form.fields.filter((_, j) => j !== i) })}
              className="flex-none font-sans text-xs text-ink-faint hover:text-accent"
              title="Remove"
            >
              ✕
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => setForm({ ...form, fields: [...form.fields, { key: "", value: "", locked: false }] })}
          className="self-start font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass"
        >
          + Add field
        </button>
      </fieldset>

      <fieldset className="flex min-w-0 flex-col gap-3">
        <legend className="font-sans text-xs uppercase tracking-wide text-ink-faint">Inventory</legend>
        <p className="-mt-1 font-sans text-xs text-ink-faint">
          Durable possessions, tracked separately from scene-local props so they survive a scene
          change — extraction updates this automatically as things are found, given, or lost in play;
          edit it here only to correct a mistake. Entity id is optional and only needed to link a held
          item to its own entity page.
        </p>
        {form.inventory.map((row, i) => (
          <div key={i} className="flex items-center gap-2">
            <input
              type="text"
              placeholder="item name"
              value={row.name}
              onChange={(e) =>
                setForm({ ...form, inventory: form.inventory.map((r, j) => (j === i ? { ...r, name: e.target.value } : r)) })
              }
              className={`${inputBase} flex-1`}
            />
            <input
              type="text"
              placeholder="entity id (optional)"
              value={row.entityId}
              onChange={(e) =>
                setForm({ ...form, inventory: form.inventory.map((r, j) => (j === i ? { ...r, entityId: e.target.value } : r)) })
              }
              className={`${inputBase} w-40 flex-none`}
            />
            <button
              type="button"
              onClick={() => setForm({ ...form, inventory: form.inventory.filter((_, j) => j !== i) })}
              className="flex-none font-sans text-xs text-ink-faint hover:text-accent"
              title="Remove"
            >
              ✕
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => setForm({ ...form, inventory: [...form.inventory, { entityId: "", name: "", note: "" }] })}
          className="self-start font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass"
        >
          + Add item
        </button>
      </fieldset>

      {form.type === "character" && (
      <fieldset className="flex min-w-0 flex-col gap-3">
        <legend className="font-sans text-xs uppercase tracking-wide text-ink-faint">
          Competences
        </legend>
        <p className="-mt-1 font-sans text-xs text-ink-faint">
          What this character is good or bad at — determines the dice modifier when they act.
        </p>
        {form.competences.map((c, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              placeholder="domain (e.g. structural-magic)"
              value={c.domain}
              onChange={(e) =>
                setForm({
                  ...form,
                  competences: form.competences.map((r, j) => (j === i ? { ...r, domain: e.target.value } : r)),
                })
              }
              className={`${inputBase} w-48 flex-none`}
            />
            <select
              value={c.lane}
              onChange={(e) =>
                setForm({
                  ...form,
                  competences: form.competences.map((r, j) =>
                    j === i ? { ...r, lane: e.target.value as CompetenceLane } : r
                  ),
                })
              }
              className={`${inputBase} w-32 flex-none`}
            >
              {LANES.map((lane) => (
                <option key={lane} value={lane}>
                  {lane}
                </option>
              ))}
            </select>
            <input
              type="text"
              placeholder="why (grounding)"
              value={c.grounding}
              onChange={(e) =>
                setForm({
                  ...form,
                  competences: form.competences.map((r, j) => (j === i ? { ...r, grounding: e.target.value } : r)),
                })
              }
              className={`${inputBase} flex-1`}
            />
            <button
              type="button"
              onClick={() => setForm({ ...form, competences: form.competences.filter((_, j) => j !== i) })}
              className="flex-none font-sans text-xs text-ink-faint hover:text-accent"
              title="Remove"
            >
              ✕
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() =>
            setForm({
              ...form,
              competences: [...form.competences, { domain: "", lane: "adjacent", grounding: "" }],
            })
          }
          className="self-start font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass"
        >
          + Add competence
        </button>
      </fieldset>
      )}

      <div className="mt-2 flex items-center gap-4">
        <button
          type="submit"
          disabled={saving}
          className="border border-line px-5 py-2 font-sans text-xs uppercase tracking-wide text-ink hover:border-brass hover:text-brass transition-colors disabled:opacity-50"
        >
          {saving ? "Saving…" : isNew ? "Create" : "Save changes"}
        </button>
        {onDelete && (
          <div className="ml-auto flex items-center gap-4">
            <button
              type="button"
              onClick={onDelete}
              disabled={saving || deleteStatus === "deleting"}
              className="border border-accent px-4 py-1.5 font-sans text-xs uppercase tracking-wide text-accent hover:bg-accent hover:text-paper transition-colors disabled:opacity-50"
            >
              {deleteStatus === "confirming"
                ? "Click again to permanently delete"
                : deleteStatus === "deleting"
                  ? "Deleting…"
                  : "Delete entity"}
            </button>
            {deleteStatus === "confirming" && (
              <button
                type="button"
                onClick={onCancelDelete}
                className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass"
              >
                Cancel
              </button>
            )}
            {deleteStatus === "error" && <span className="font-sans text-xs text-accent">{deleteError}</span>}
          </div>
        )}
        {error && <span className="font-sans text-xs text-accent">{error}</span>}
      </div>
    </form>
  );
}

// No width baked in — callers that combine this with a fixed-width utility (e.g. "w-32 flex-none")
// would otherwise get an unpredictable cascade fight against a baked-in w-full at equal specificity.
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
