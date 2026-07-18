import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

/**
 * One logged beat in the running history between the player and an NPC — or, when `subjectId` is
 * set, between this file's own entity and a different one. The log is still stored per-entity
 * (see relationship-store.ts, keyed by the file's own owning id), but a beat doesn't have to be
 * about the player: two companions traveling together can have a dynamic worth tracking too, and
 * without this there was nowhere for that to live — the model had to reconstruct it from prose
 * memory every time, the same failure class this whole log exists to prevent on the player-NPC
 * axis. Omitted `subjectId` means "the player," preserving every entry written before this field
 * existed with zero migration.
 */
export const relationshipEntrySchema = z.object({
  id: idSchema,
  at: isoTimestampSchema,
  note: z.string().min(1),
  tags: z.array(z.string()).default([]),
  sceneId: idSchema.optional(),
  /** The other party this beat is about, when it isn't the player. */
  subjectId: idSchema.optional(),
});
export type RelationshipEntry = z.infer<typeof relationshipEntrySchema>;

export const relationshipLogSchema = z.object({
  entityId: idSchema,
  entries: z.array(relationshipEntrySchema).default([]),
});
export type RelationshipLog = z.infer<typeof relationshipLogSchema>;
