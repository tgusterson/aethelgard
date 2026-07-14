import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

export const campaignSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  description: z.string().default(""),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  /** Per-session default; the actual toggle state lives client-side, this is just the seed. */
  immersiveModeDefault: z.boolean().default(true),
  /** Scene-count window: how many recent scenes an entity must appear in to get full text in retrieval. */
  recentSceneWindow: z.number().int().min(1).default(3),
  activeSceneIndex: z.number().int().min(0).default(0),
});
export type Campaign = z.infer<typeof campaignSchema>;
