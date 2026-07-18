import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

export const entityTypeSchema = z.enum([
  "character",
  "item",
  "location",
  "faction",
  "concept",
]);
export type EntityType = z.infer<typeof entityTypeSchema>;

export const competenceLaneSchema = z.enum([
  "in-lane",
  "adjacent",
  "out-of-lane",
]);
export type CompetenceLane = z.infer<typeof competenceLaneSchema>;

/** A single grounded competence: a domain the entity is good/bad at, and why. */
export const competenceSchema = z.object({
  domain: z.string().min(1),
  lane: competenceLaneSchema,
  grounding: z
    .string()
    .min(1)
    .describe("Why this lane applies — the characterization that justifies it."),
});
export type Competence = z.infer<typeof competenceSchema>;

/**
 * Freeform structured fields. Values are plain strings/JSON-ish so both the
 * cheap extraction model and hand-editing in Obsidian stay simple. Which keys
 * are locked is declared separately in `locked` — never inside this bag.
 */
export const entityFieldsSchema = z.record(z.string(), z.unknown());

/**
 * Declares a field in `fields` as narrator-invisible except to named knowers. This exists because
 * rendering a private fact into "Established canon" and then adding a paragraph asking the model
 * not to use it does not work — observed live, the model complied by inventing off-screen
 * provenance ("my men found the carcass") and reciting the fact anyway. It didn't disobey; it
 * manufactured permission. The fix is the same one that already holds for hidden secrets: a fact
 * the narrator must not reveal is a fact the narrator does not see. `knownBy` holds entity ids or
 * display names of characters who know the fact; retrieval renders the field only when one of them
 * is present on the active scene's roster (see retrieval.ts). An empty `knownBy` means the fact
 * never renders until the player edits the file — that's intended, not a bug to fix.
 */
export const guardedFieldSchema = z.object({
  /** Must name a key in `fields`. Silently ignored if it doesn't (e.g. a stale entry after a
   *  field was renamed) — this is metadata about rendering, not a contract worth failing loudly on. */
  field: z.string(),
  knownBy: z.array(z.string()).default([]),
});
export type GuardedField = z.infer<typeof guardedFieldSchema>;

/**
 * A notable, durable possession — the structured record `guardAppearanceField`'s sibling
 * mechanisms (alias, appearance) already prove works for canon that must survive scene
 * boundaries. Distinct from `SceneState.props` (scene.ts): that list is a disposable, per-scene
 * cache of "objects whose location matters right now" and is wiped on every new scene by design
 * (see scene-state.ts's module doc on why derived state is never carried forward) — it was never
 * meant to be where "does the player still have this" lives. `fields.gear`/`fields.equipment`
 * stays for loose, worn/wielded flavor text; this is for anything worth tracking as a discrete
 * item across the whole campaign, especially anything that is (or could become) its own item
 * entity. Grown only via `applyInventoryChange` (store/entity-store.ts), from extraction's
 * `inventoryChanges` proposals — never a raw `fields` patch, so an item can't be silently dropped
 * by a patch that merely forgot to re-list it.
 */
export const inventoryItemSchema = z.object({
  /** Set when the item is tracked in canon as its own entity; omitted for incidental loot. */
  entityId: idSchema.optional(),
  /** The name narration actually uses — "the Mourning Blade", "a coil of rope". */
  name: z.string().min(1),
  note: z.string().default(""),
});
export type InventoryItem = z.infer<typeof inventoryItemSchema>;

export const entitySchema = z.object({
  id: idSchema,
  type: entityTypeSchema,
  /** Structurally locked: extraction patches can't touch top-level identity fields at all, only `fields`. */
  name: z.string().min(1),
  /** One-line summary shown in the manifest for entities not in the active retrieval window. */
  summary: z.string().min(1),
  /**
   * A short, physically-observable impression — bearing, obvious gear, scars, manner — the kind
   * of thing a total stranger could plausibly notice at a glance. Deliberately separate from
   * `summary` (identity, history, reputation, employment), which a stranger has no way to already
   * know. Only the player character's is currently treated specially by retrieval (see
   * retrieval.ts): the player is the one entity forced into every scene's context regardless of
   * presence, so it's the one place "who is this, really" would otherwise leak to a stranger on
   * page one — observed live as an NPC calling the player "a sellsword" on first meeting, read
   * straight off `summary` with nothing marking the rest of it private.
   */
  surface: z.string().default(""),
  tags: z.array(z.string()).default([]),
  /**
   * Keys within `fields` that are locked-verbatim: once set, extraction must
   * never rewrite or paraphrase them. Changing a locked field requires an
   * explicit, human-initiated edit (see store/entity-store.ts mergeEntityUpdate).
   */
  locked: z.array(z.string()).default([]),
  /** Access control for fields that must not render to the narrator by default — see
   *  `guardedFieldSchema`. Orthogonal to `locked`: locking protects a rendered fact from being
   *  rewritten, guarding decides whether it renders at all. A field can be neither, either, or both. */
  guarded: z.array(guardedFieldSchema).default([]),
  fields: entityFieldsSchema.default({}),
  /** Durable possessions — see `inventoryItemSchema`'s doc for why this is separate from
   *  `fields.gear` and from scene-state's `props`. */
  inventory: z.array(inventoryItemSchema).default([]),
  competences: z.array(competenceSchema).default([]),
  /** Always full-text in retrieval, regardless of the recent-scene window. */
  pinned: z.boolean().default(false),
  /**
   * Marks the player's own character. Always full-text in retrieval like `pinned`, and called
   * out explicitly in the generation prompt so the model has real competences to read a `lane`
   * from for the player's own actions, instead of defaulting to `adjacent` for lack of anywhere
   * else to look. Never settable by extraction (not part of EntityPatch/NewEntityProposal) — a
   * human decision, same tier as locked fields.
   */
  isPlayer: z.boolean().default(false),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
});
export type Entity = z.infer<typeof entitySchema>;

/** Manifest-level view: what retrieval sends for entities outside the active window. */
export const entityManifestEntrySchema = entitySchema.pick({
  id: true,
  type: true,
  name: true,
  summary: true,
  tags: true,
});
export type EntityManifestEntry = z.infer<typeof entityManifestEntrySchema>;

export function toManifestEntry(entity: Entity): EntityManifestEntry {
  return {
    id: entity.id,
    type: entity.type,
    name: entity.name,
    summary: entity.summary,
    tags: entity.tags,
  };
}
