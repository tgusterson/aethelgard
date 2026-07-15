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

/** Generates a kebab-case id (e.g. for relationship log entries) that satisfies idSchema. */
export function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Converts arbitrary user-typed text (a campaign or entity name) into an idSchema-safe slug. */
export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return slug || "untitled";
}
