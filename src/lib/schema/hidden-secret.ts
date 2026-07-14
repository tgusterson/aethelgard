import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";
import { countdownSchema } from "./countdown";

export const clueStatusSchema = z.enum(["unseen", "delivered-seen", "delivered-missed"]);
export type ClueStatus = z.infer<typeof clueStatusSchema>;

export const clueSchema = z.object({
  id: idSchema,
  text: z.string().min(1),
  status: clueStatusSchema.default("unseen"),
  deliveredAt: isoTimestampSchema.optional(),
});
export type Clue = z.infer<typeof clueSchema>;

/**
 * GM-only state: a planted secret, timestamped so a later "reveal" can be
 * verified as having actually been planted earlier rather than invented
 * same-turn. Lives outside the player-visible entity files (see
 * store/hidden-store.ts) so opening the vault in Obsidian doesn't spoil it.
 */
export const hiddenSecretSchema = z.object({
  id: idSchema,
  /** The entity this secret is attached to. */
  entityId: idSchema,
  text: z.string().min(1),
  plantedAt: isoTimestampSchema,
  revealed: z.boolean().default(false),
  revealedAt: isoTimestampSchema.optional(),
  countdown: countdownSchema.optional(),
  clues: z.array(clueSchema).default([]),
});
export type HiddenSecret = z.infer<typeof hiddenSecretSchema>;

export const hiddenSecretFileSchema = z.object({
  entityId: idSchema,
  secrets: z.array(hiddenSecretSchema).default([]),
});
export type HiddenSecretFile = z.infer<typeof hiddenSecretFileSchema>;
