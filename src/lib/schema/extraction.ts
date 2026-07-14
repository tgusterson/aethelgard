import { z } from "zod";
import { idSchema } from "./common";
import { entityTypeSchema } from "./entity";
import { clueStatusSchema } from "./hidden-secret";

/** A change to an existing entity. Locked fields are dropped at the store layer regardless
 *  of what's proposed here — this schema doesn't need to know which fields are locked. */
export const entityPatchProposalSchema = z.object({
  entityId: idSchema,
  summary: z.string().optional(),
  tags: z.array(z.string()).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  appendToBody: z.string().optional(),
});
export type EntityPatchProposal = z.infer<typeof entityPatchProposalSchema>;

export const newEntityProposalSchema = z.object({
  id: idSchema,
  type: entityTypeSchema,
  name: z.string().min(1),
  summary: z.string().min(1),
  tags: z.array(z.string()).default([]),
  fields: z.record(z.string(), z.unknown()).default({}),
});
export type NewEntityProposal = z.infer<typeof newEntityProposalSchema>;

export const relationshipProposalSchema = z.object({
  entityId: idSchema,
  note: z.string().min(1),
  tags: z.array(z.string()).default([]),
});
export type RelationshipProposal = z.infer<typeof relationshipProposalSchema>;

export const clueDeliveryProposalSchema = z.object({
  entityId: idSchema,
  secretId: idSchema,
  clueId: idSchema,
  status: clueStatusSchema.exclude(["unseen"]),
});
export type ClueDeliveryProposal = z.infer<typeof clueDeliveryProposalSchema>;

export const countdownTickProposalSchema = z.object({
  entityId: idSchema,
  secretId: idSchema,
});
export type CountdownTickProposal = z.infer<typeof countdownTickProposalSchema>;

/** Self-reported by the extraction model when the scene text seems to conflict with canon
 *  (especially a locked field). Never auto-applied — always routed to the review log. */
export const contradictionFlagSchema = z.object({
  description: z.string().min(1),
  relatedEntityId: idSchema.optional(),
});
export type ContradictionFlag = z.infer<typeof contradictionFlagSchema>;

export const extractionResultSchema = z.object({
  entityUpdates: z.array(entityPatchProposalSchema).default([]),
  newEntities: z.array(newEntityProposalSchema).default([]),
  relationshipEntries: z.array(relationshipProposalSchema).default([]),
  clueDeliveries: z.array(clueDeliveryProposalSchema).default([]),
  countdownTicks: z.array(countdownTickProposalSchema).default([]),
  contradictions: z.array(contradictionFlagSchema).default([]),
});
export type ExtractionResult = z.infer<typeof extractionResultSchema>;

export const extractionLogStatusSchema = z.enum(["applied", "invalid-json", "failed"]);
export type ExtractionLogStatus = z.infer<typeof extractionLogStatusSchema>;

export const extractionLogEntrySchema = z.object({
  at: z.string(),
  sceneId: idSchema,
  status: extractionLogStatusSchema,
  appliedCounts: z
    .object({
      entityUpdates: z.number().int().default(0),
      newEntities: z.number().int().default(0),
      relationshipEntries: z.number().int().default(0),
      clueDeliveries: z.number().int().default(0),
      countdownTicks: z.number().int().default(0),
    })
    .optional(),
  contradictions: z.array(contradictionFlagSchema).default([]),
  skipped: z.array(z.string()).default([]),
  error: z.string().optional(),
});
export type ExtractionLogEntry = z.infer<typeof extractionLogEntrySchema>;
