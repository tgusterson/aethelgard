import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

/**
 * A candidate issue from a deterministic check (see src/lib/engine/audit.ts) — never written
 * automatically to the retraction ledger. The heuristic that produces these has a known,
 * demonstrated false-positive mode (prose pronoun reference isn't actually a closed problem,
 * just the pronoun vocabulary is), so a human confirms before it can affect future generation.
 */
export const auditFlagSchema = z.object({
  id: idSchema,
  at: isoTimestampSchema,
  sceneId: idSchema,
  kind: z.literal("pronoun-mismatch"),
  entityId: idSchema,
  entityName: z.string().min(1),
  expected: z.enum(["she/her", "he/him"]),
  foundWord: z.string().min(1),
  snippet: z.string().min(1),
  status: z.enum(["open", "confirmed", "dismissed"]).default("open"),
});
export type AuditFlag = z.infer<typeof auditFlagSchema>;
