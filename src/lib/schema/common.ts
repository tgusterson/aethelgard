import { z } from "zod";

/** Slug used as a directory/file-safe identifier (campaigns, entities, scenes, secrets, clues). */
export const idSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "must be a lowercase kebab-case slug");
export type Id = z.infer<typeof idSchema>;

export const isoTimestampSchema = z.iso.datetime();
export type IsoTimestamp = z.infer<typeof isoTimestampSchema>;

export function nowIso(): IsoTimestamp {
  return new Date().toISOString();
}
