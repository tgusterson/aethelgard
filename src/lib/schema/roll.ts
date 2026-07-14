import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";
import { competenceLaneSchema } from "./entity";

export const rollOutcomeSchema = z.enum([
  "success-with-hope",
  "success-with-fear",
  "failure-with-hope",
  "failure-with-fear",
  "critical-success",
]);
export type RollOutcome = z.infer<typeof rollOutcomeSchema>;

/**
 * A single Duality roll (2d12: Hope die / Fear die vs. difficulty). Logged
 * unconditionally regardless of immersive/verbose display mode — the
 * mechanical trail must always be inspectable after the fact.
 */
export const rollEntrySchema = z.object({
  id: idSchema,
  at: isoTimestampSchema,
  sceneId: idSchema,
  entityId: idSchema.optional(),
  action: z.string().min(1),
  lane: competenceLaneSchema.optional(),
  modifier: z.number().int().default(0),
  hopeDie: z.number().int().min(1).max(12),
  fearDie: z.number().int().min(1).max(12),
  difficulty: z.number().int(),
  total: z.number().int(),
  outcome: rollOutcomeSchema,
});
export type RollEntry = z.infer<typeof rollEntrySchema>;
