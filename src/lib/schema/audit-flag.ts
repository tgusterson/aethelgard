import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";
import { entityTypeSchema } from "./entity";

const auditFlagBaseSchema = z.object({
  id: idSchema,
  at: isoTimestampSchema,
  sceneId: idSchema,
  status: z.enum(["open", "confirmed", "dismissed"]).default("open"),
});

/**
 * A candidate issue from a deterministic check (see src/lib/engine/audit.ts) — never written
 * automatically to the retraction ledger. The heuristic that produces these has a known,
 * demonstrated false-positive mode (prose pronoun reference isn't actually a closed problem,
 * just the pronoun vocabulary is), so a human confirms before it can affect future generation.
 */
export const pronounMismatchFlagSchema = auditFlagBaseSchema.extend({
  kind: z.literal("pronoun-mismatch"),
  entityId: idSchema,
  entityName: z.string().min(1),
  expected: z.enum(["she/her", "he/him"]),
  foundWord: z.string().min(1),
  snippet: z.string().min(1),
});
export type PronounMismatchFlag = z.infer<typeof pronounMismatchFlagSchema>;

/**
 * A candidate issue from extraction's own contradiction-detection (see extraction.ts) — the
 * model already drafts the exact fix (`voidedText`/`canonicalText`) since it has the real canon
 * in front of it, but same rule as every other automated proposal in this app: never written to
 * the retraction ledger until a human confirms it.
 */
export const canonContradictionFlagSchema = auditFlagBaseSchema.extend({
  kind: z.literal("canon-contradiction"),
  entityId: idSchema.optional(),
  description: z.string().min(1),
  voidedText: z.string().min(1),
  canonicalText: z.string().min(1),
});
export type CanonContradictionFlag = z.infer<typeof canonContradictionFlagSchema>;

/**
 * The coherence gate (see engine/coherence-gate.ts) caught a violation, regenerated once with a
 * targeted correction, and the second attempt still violated — the turn was persisted anyway
 * (the app never blocks a turn on this), but the player gets to see what the gate saw. Unlike the
 * other two kinds, this is never self-correcting from a single field: `violations` carries
 * whichever of the coherence gate's deterministic checks still failed after the retry.
 */
export const coherenceGateFlagSchema = auditFlagBaseSchema.extend({
  kind: z.literal("coherence-violation"),
  violations: z
    .array(
      z.object({
        rule: z.string(),
        detail: z.string(),
        /** See CoherenceViolation's doc in coherence-gate.ts — only set when the check that found
         *  this (currently: the critic) has clean verbatim text for both sides. Confirming builds
         *  the retraction from these when present, instead of from `detail`. */
        conflicting: z.string().optional(),
        established: z.string().optional(),
      })
    )
    .min(1),
  snippet: z.string().min(1),
});
export type CoherenceGateFlag = z.infer<typeof coherenceGateFlagSchema>;

/**
 * Extraction proposed a genuinely new character/item/location/faction appearing in the scene (see
 * extraction.ts's `newEntities` loop). Same rule as every other automated proposal in this app:
 * never written to canon until a human confirms it — a hallucinated backstory, or a duplicate of
 * someone already improvised in prose under a different name, would otherwise become a permanent
 * cast member unsupervised. Confirming writes a real entity file (see audit-flag-store.ts);
 * dismissing discards the proposal, leaving the character as prose only.
 */
export const newEntityProposalFlagSchema = auditFlagBaseSchema.extend({
  kind: z.literal("new-entity-proposal"),
  entityId: idSchema,
  entityType: entityTypeSchema,
  name: z.string().min(1),
  summary: z.string().min(1),
  tags: z.array(z.string()).default([]),
  fields: z.record(z.string(), z.unknown()).default({}),
});
export type NewEntityProposalFlag = z.infer<typeof newEntityProposalFlagSchema>;

export const auditFlagSchema = z.discriminatedUnion("kind", [
  pronounMismatchFlagSchema,
  canonContradictionFlagSchema,
  coherenceGateFlagSchema,
  newEntityProposalFlagSchema,
]);
export type AuditFlag = z.infer<typeof auditFlagSchema>;
