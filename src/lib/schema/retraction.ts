import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

/**
 * A fact that was generated once and is now explicitly false/void. Fed back
 * into generation context so the model doesn't reintroduce it — never just
 * archived and forgotten.
 */
export const retractionSchema = z.object({
  id: idSchema,
  /** Entity this retraction concerns, if any (e.g. a name-drift correction). */
  entityId: idSchema.optional(),
  voidedText: z.string().min(1).describe("The false statement that must never reappear."),
  canonicalText: z.string().min(1).describe("What's actually true, if there is a replacement."),
  note: z.string().default(""),
  createdAt: isoTimestampSchema,
});
export type Retraction = z.infer<typeof retractionSchema>;

export const retractionLedgerSchema = z.object({
  retractions: z.array(retractionSchema).default([]),
});
export type RetractionLedger = z.infer<typeof retractionLedgerSchema>;
