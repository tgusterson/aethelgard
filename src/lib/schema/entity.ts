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

export const entitySchema = z.object({
  id: idSchema,
  type: entityTypeSchema,
  /** Structurally locked: extraction patches can't touch top-level identity fields at all, only `fields`. */
  name: z.string().min(1),
  /** One-line summary shown in the manifest for entities not in the active retrieval window. */
  summary: z.string().min(1),
  tags: z.array(z.string()).default([]),
  /**
   * Keys within `fields` that are locked-verbatim: once set, extraction must
   * never rewrite or paraphrase them. Changing a locked field requires an
   * explicit, human-initiated edit (see store/entity-store.ts mergeEntityUpdate).
   */
  locked: z.array(z.string()).default([]),
  fields: entityFieldsSchema.default({}),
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
