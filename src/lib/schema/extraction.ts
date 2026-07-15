import { z } from "zod";
import { idSchema } from "./common";
import { entityTypeSchema } from "./entity";
import { clueStatusSchema } from "./hidden-secret";
import { sceneActorSchema, scenePropSchema } from "./scene";

/** A change to an existing entity. Locked fields are dropped at the store layer regardless
 *  of what's proposed here — this schema doesn't need to know which fields are locked. */
export const entityPatchProposalSchema = z.object({
  entityId: idSchema,
  summary: z.string().optional(),
  tags: z.array(z.string()).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  appendToBody: z.string().optional(),
});
export type EntityPatchProposal = z.infer<typeof entityPatchProposalSchema>;

export const newEntityProposalSchema = z.object({
  id: idSchema,
  type: entityTypeSchema,
  name: z.string().min(1),
  summary: z.string().min(1),
  tags: z.array(z.string()).default([]),
  fields: z.record(z.string(), z.unknown()).default({}),
});
export type NewEntityProposal = z.infer<typeof newEntityProposalSchema>;

export const relationshipProposalSchema = z.object({
  entityId: idSchema,
  note: z.string().min(1),
  tags: z.array(z.string()).default([]),
});
export type RelationshipProposal = z.infer<typeof relationshipProposalSchema>;

export const clueDeliveryProposalSchema = z.object({
  entityId: idSchema,
  secretId: idSchema,
  clueId: idSchema,
  status: clueStatusSchema.exclude(["unseen"]),
});
export type ClueDeliveryProposal = z.infer<typeof clueDeliveryProposalSchema>;

export const countdownTickProposalSchema = z.object({
  entityId: idSchema,
  secretId: idSchema,
});
export type CountdownTickProposal = z.infer<typeof countdownTickProposalSchema>;

/** Proposed when the scene text actually narrated a triggered countdown's `effectOnZero` — see
 *  retrieval.ts's "A cost has come due" instruction. Distinct from a tick: a countdown reaching
 *  zero and its payoff actually being delivered in the prose are two different moments. */
export const countdownDeliveryProposalSchema = z.object({
  entityId: idSchema,
  secretId: idSchema,
});
export type CountdownDeliveryProposal = z.infer<typeof countdownDeliveryProposalSchema>;

/** Self-reported by the extraction model when the scene text seems to conflict with canon
 *  (especially a locked field). Never auto-applied — the model drafts the exact fix since it has
 *  the real canon in front of it, but a human must confirm before it becomes a real retraction
 *  (see audit-flag-store.ts's canon-contradiction flag kind). */
export const contradictionFlagSchema = z.object({
  description: z.string().min(1),
  relatedEntityId: idSchema.optional(),
  voidedText: z.string().min(1).describe("The false statement, in the scene's own words if possible."),
  canonicalText: z.string().min(1).describe("What's actually true, per the canon shown above."),
});
export type ContradictionFlag = z.infer<typeof contradictionFlagSchema>;

/**
 * Comprehension, not judgment: "who is here and what are they doing" is the same kind of read
 * extraction already does successfully for entities — it never evaluates whether the scene's
 * prose is internally coherent (see docs/scene-state-brief.md for why that distinction matters).
 * Always a patch against the scene's current state, never a full rewrite — a rewrite would let the
 * model re-derive the roster from its own prose every turn, which is the exact failure this exists
 * to prevent.
 */
export const sceneStatePatchSchema = z.object({
  /** Actors to add or update, matched by `name` against the scene's current roster. */
  upsertActors: z.array(sceneActorSchema).default([]),
  /** Names of actors who have left the scene entirely. Dead actors are NOT removed — a corpse is
   *  still present and can still matter — use `upsertActors` with status "dead" instead. */
  removeActors: z.array(z.string()).default([]),
  upsertProps: z.array(scenePropSchema).default([]),
  /** New questions this exchange raised, phrased as the player would ask them. */
  openThreads: z.array(z.string()).default([]),
  /** Ids (from the current open-threads list shown in context) of threads this exchange answered. */
  resolveThreads: z.array(idSchema).default([]),
  /** New settled plot facts this exchange established — one sentence each, append-only. Sparse by
   *  design: a durable fact worth never contradicting later, not a beat-by-beat recap. */
  events: z.array(z.string()).default([]),
});
export type SceneStatePatch = z.infer<typeof sceneStatePatchSchema>;

// Deliberately no whole-response `extractionResultSchema` here. runExtraction validates the model's
// JSON key-by-key (see json-response.ts's extractValidItems) so one malformed proposal doesn't
// discard every other valid one in the same response — a single whole-object schema would have to
// be kept in sync by hand and would never actually be the thing enforcing the contract.

export const extractionLogStatusSchema = z.enum(["applied", "invalid-json", "failed"]);
export type ExtractionLogStatus = z.infer<typeof extractionLogStatusSchema>;

export const extractionLogEntrySchema = z.object({
  at: z.string(),
  sceneId: idSchema,
  status: extractionLogStatusSchema,
  appliedCounts: z
    .object({
      entityUpdates: z.number().int().default(0),
      newEntities: z.number().int().default(0),
      relationshipEntries: z.number().int().default(0),
      clueDeliveries: z.number().int().default(0),
      countdownTicks: z.number().int().default(0),
      countdownDeliveries: z.number().int().default(0),
    })
    .optional(),
  contradictions: z.array(contradictionFlagSchema).default([]),
  skipped: z.array(z.string()).default([]),
  error: z.string().optional(),
});
export type ExtractionLogEntry = z.infer<typeof extractionLogEntrySchema>;
