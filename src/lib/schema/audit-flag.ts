import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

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

export const auditFlagSchema = z.discriminatedUnion("kind", [pronounMismatchFlagSchema, canonContradictionFlagSchema]);
export type AuditFlag = z.infer<typeof auditFlagSchema>;
