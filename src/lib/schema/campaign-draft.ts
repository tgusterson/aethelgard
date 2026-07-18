import { z } from "zod";
import { competenceSchema, entityTypeSchema } from "./entity";
import { idSchema } from "./common";

/**
 * A proposed starter entity from LLM-assisted campaign creation — deliberately broader than
 * `newEntityProposalSchema` (see extraction.ts): this runs before any canon exists and the human
 * reviews every proposal before anything is saved, so unlike live-play extraction it's safe to
 * let the model suggest `locked`, `pinned`, and `isPlayer` — the same "human approves, LLM never
 * auto-applies" pattern, just exercised at authoring time instead of play time.
 */
export const draftEntityProposalSchema = z.object({
  id: idSchema,
  type: entityTypeSchema,
  name: z.string().min(1),
  summary: z.string().min(1),
  /** See entity.ts's `surface` doc — a physically-observable impression, distinct from the
   *  identity/history in `summary`, that any stranger could plausibly notice at a glance. */
  surface: z.string().default(""),
  tags: z.array(z.string()).default([]),
  fields: z.record(z.string(), z.unknown()).default({}),
  /** Suggested only — the human toggles the actual lock state in the review step. */
  locked: z.array(z.string()).default([]),
  competences: z.array(competenceSchema).default([]),
  body: z.string().default(""),
  pinned: z.boolean().default(false),
  isPlayer: z.boolean().default(false),
});
export type DraftEntityProposal = z.infer<typeof draftEntityProposalSchema>;

export const campaignDraftSchema = z.object({
  description: z.string().default(""),
  styleNotes: z.string().default(""),
  entities: z.array(draftEntityProposalSchema).default([]),
});
export type CampaignDraft = z.infer<typeof campaignDraftSchema>;
