import { z } from "zod";
import { isoTimestampSchema } from "./common";

export const fearHistoryEntrySchema = z.object({
  at: isoTimestampSchema,
  delta: z.number().int(),
  reason: z.string().min(1),
  sceneId: z.string().optional(),
});
export type FearHistoryEntry = z.infer<typeof fearHistoryEntrySchema>;

/** Persistent GM-side resource pool (Duality-style Fear), the structural counterweight to Hope. */
export const fearStateSchema = z.object({
  current: z.number().int().min(0).default(0),
  cap: z.number().int().min(1).default(12),
  history: z.array(fearHistoryEntrySchema).default([]),
});
export type FearState = z.infer<typeof fearStateSchema>;
