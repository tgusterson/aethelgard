import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

export const extractionStatusSchema = z.enum(["pending", "complete", "failed"]);
export type ExtractionStatus = z.infer<typeof extractionStatusSchema>;

/** Frontmatter for a scene file. The body holds the transcript (see store/scene-store.ts). */
export const sceneMetaSchema = z.object({
  id: idSchema,
  index: z.number().int().min(0),
  title: z.string().min(1),
  startedAt: isoTimestampSchema,
  /** Set only once the scene is fully flushed to disk — the boundary extraction must wait for. */
  committedAt: isoTimestampSchema.optional(),
  extraction: extractionStatusSchema.default("pending"),
});
export type SceneMeta = z.infer<typeof sceneMetaSchema>;

export const turnRoleSchema = z.enum(["gm", "player"]);
export type TurnRole = z.infer<typeof turnRoleSchema>;

export const turnSchema = z.object({
  role: turnRoleSchema,
  text: z.string().min(1),
});
export type Turn = z.infer<typeof turnSchema>;

export const sceneSchema = z.object({
  meta: sceneMetaSchema,
  turns: z.array(turnSchema),
});
export type Scene = z.infer<typeof sceneSchema>;
