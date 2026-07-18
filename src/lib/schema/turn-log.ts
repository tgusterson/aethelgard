import { z } from "zod";
import { idSchema } from "./common";

const violationSchema = z.object({ rule: z.string(), detail: z.string() });

/**
 * The full generation/review trail for one GM turn — the thing neither of the other logs captures.
 * `extraction-log.jsonl` only ever sees the FINAL persisted text; `audit-flags.yaml` only gets an
 * entry when a retry is STILL wrong after the fact. Neither records whether a retry happened at
 * all, what the rejected first draft actually said, or why review didn't run for a given turn.
 *
 * This is what makes a scene auditable after the fact instead of requiring inference from an
 * orphaned reference in the transcript — e.g. confirming a retry silently dropped a narrative beat
 * (a gift handed over) that the first draft had established, rather than guessing it happened from
 * the final text alone referencing something that was never set up.
 */
export const turnLogEntrySchema = z.object({
  at: z.string(),
  sceneId: idSchema,
  /** Whether the player turn this reply answers opened with an OOC marker. When true, review
   *  never ran at all (see turns/route.ts) — recorded explicitly so that's verifiable rather than
   *  assumed from the absence of a retry. */
  triggeringTurnOoc: z.boolean(),
  /** Whether a critic model was configured for this turn. False means only the deterministic
   *  coherence checks could have run (or nothing, if `triggeringTurnOoc`). */
  criticConfigured: z.boolean(),
  /** The model's first draft, exactly as generated, before any retry. */
  firstDraft: z.string(),
  /** Empty when clean, or when `triggeringTurnOoc` (review skipped, not "ran and passed"). */
  firstDraftViolations: z.array(violationSchema).default([]),
  retried: z.boolean(),
  /** Present only when `retried`. */
  retryDraft: z.string().optional(),
  /** Present only when `retried`. Non-empty means the retry was persisted anyway and flagged for
   *  the player (see audit-flag-store.ts's coherence-violation kind) — cross-reference by `at`. */
  retryViolations: z.array(violationSchema).optional(),
  /** What actually got persisted as the turn's text — `firstDraft` if not retried, `retryDraft`
   *  if it was (regardless of whether the retry itself was still flagged). */
  finalText: z.string(),
});
export type TurnLogEntry = z.infer<typeof turnLogEntrySchema>;
