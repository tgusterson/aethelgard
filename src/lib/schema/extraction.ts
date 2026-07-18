import { z } from "zod";
import { idSchema } from "./common";
import { entityTypeSchema, inventoryItemSchema } from "./entity";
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
  /** The other party this beat is about, when it isn't the player — see `relationshipEntrySchema`
   *  in schema/relationship.ts for why this defaults to meaning "the player" when omitted. */
  subjectId: idSchema.optional(),
});
export type RelationshipProposal = z.infer<typeof relationshipProposalSchema>;

/**
 * A durable possession changing hands, self-reported by extraction from what the transcript
 * actually shows — see `inventoryItemSchema` (schema/entity.ts) for why this exists as its own
 * proposal type rather than a `fields` patch: an array the model has to fully re-echo on every
 * change is exactly the failure shape (a forgotten item silently vanishing) this app has already
 * been burned by elsewhere. `gained` upserts the item; `lost` removes it — applied by
 * `applyInventoryChange` (store/entity-store.ts), never by rewriting the whole list.
 */
export const inventoryChangeProposalSchema = z.object({
  /** The character entity whose inventory changed. */
  entityId: idSchema,
  item: inventoryItemSchema.pick({ entityId: true, name: true }),
  change: z.enum(["gained", "lost"]),
  note: z.string().optional(),
});
export type InventoryChangeProposal = z.infer<typeof inventoryChangeProposalSchema>;

/**
 * Grows a guarded field's `knownBy` list (see `guardedFieldSchema`, schema/entity.ts) when the
 * transcript itself shows the fact being told to or witnessed by someone. Deliberately one-
 * directional — this can only ADD a knower, never remove one; narrowing visibility automatically
 * risks hiding a fact that should be visible, the wrong-direction mistake for a narrator-facing
 * guard. Silently a no-op (see `addKnownBy`) if `field` isn't already guarded on the entity — a
 * human choosing to guard a field in the first place stays a human-only decision.
 */
export const knowledgeGrantProposalSchema = z.object({
  entityId: idSchema,
  field: z.string().min(1),
  knower: z.string().min(1),
});
export type KnowledgeGrantProposal = z.infer<typeof knowledgeGrantProposalSchema>;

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
 *
 * A full re-derivation of the scene's current state, NOT a patch against what's stored — see the
 * module doc in scene-state.ts for why this replaced the old patch-based `sceneStatePatchSchema`.
 * A wrong value here lives exactly one turn: the next pass re-reads the whole transcript and
 * reports fresh, instead of inheriting whatever the last patch got wrong. There is no
 * `removeActors`/`resolveThreads` here because there is nothing to remove or resolve against —
 * every field is simply what's true as of the end of the transcript, in full, every time.
 */
export const derivedSceneStateSchema = z.object({
  /** Everyone who has appeared in the scene, at their CURRENT presence — present, departed, or
   *  dead all belong; nobody is ever dropped just because they left or died. */
  actors: z.array(sceneActorSchema).default([]),
  /** Notable objects whose location matters, as of now. */
  props: z.array(scenePropSchema).default([]),
  /** Questions the fiction has raised, across the whole scene, and not yet answered anywhere in
   *  it — no ids; identity/resolution against what's already stored is handled entirely by the
   *  reducer (see `applyDerivedSceneState`), not proposed here. */
  openQuestions: z.array(z.string()).default([]),
  /** ALL settled, durable plot facts of the scene so far, in order — the complete record, not an
   *  incremental append. One sentence each, sparing: a durable fact a much later scene would need
   *  to get right, not a beat-by-beat recap. */
  events: z.array(z.string()).default([]),
  /** Where the scene is physically set, as of the end of the transcript — a short phrase, not a
   *  paragraph. See SceneState.location's doc (schema/scene.ts) for why this exists. */
  location: z.string().default(""),
  /** The in-fiction time, as of the end of the transcript — a short phrase, not a timestamp. See
   *  SceneState.time's doc (schema/scene.ts) for why this exists and why it's derived the same
   *  way as `location`. */
  time: z.string().default(""),
  /** The scene's current emotional/sensory register — a short phrase. See SceneState.tone's doc
   *  (schema/scene.ts). Softer than `location`/`time`: legitimately shifts scene to scene, so
   *  there's no "never contradict" guarantee attached to it, just an anchor against whiplash. */
  tone: z.string().default(""),
});
export type DerivedSceneState = z.infer<typeof derivedSceneStateSchema>;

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
      relationshipEntries: z.number().int().default(0),
      clueDeliveries: z.number().int().default(0),
      countdownTicks: z.number().int().default(0),
      countdownDeliveries: z.number().int().default(0),
      inventoryChanges: z.number().int().default(0),
      knowledgeGrants: z.number().int().default(0),
    })
    .optional(),
  contradictions: z.array(contradictionFlagSchema).default([]),
  /** New characters/items/locations extraction proposed this pass — never auto-applied (see
   *  audit-flag-store.ts's new-entity-proposal kind), just surfaced here for the activity log. */
  newEntityProposals: z.array(newEntityProposalSchema).default([]),
  skipped: z.array(z.string()).default([]),
  error: z.string().optional(),
});
export type ExtractionLogEntry = z.infer<typeof extractionLogEntrySchema>;
