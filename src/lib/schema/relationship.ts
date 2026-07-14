import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

/** One logged beat in the running history between the player and an NPC. */
export const relationshipEntrySchema = z.object({
  id: idSchema,
  at: isoTimestampSchema,
  note: z.string().min(1),
  tags: z.array(z.string()).default([]),
  sceneId: idSchema.optional(),
});
export type RelationshipEntry = z.infer<typeof relationshipEntrySchema>;

export const relationshipLogSchema = z.object({
  entityId: idSchema,
  entries: z.array(relationshipEntrySchema).default([]),
});
export type RelationshipLog = z.infer<typeof relationshipLogSchema>;
