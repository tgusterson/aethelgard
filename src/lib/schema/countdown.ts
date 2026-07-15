import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

/**
 * A named counter that ticks down on defined triggers and fires a written
 * effect at zero (Daggerheart-style countdown). Used both standalone (world
 * tension, e.g. "reinforcements arrive") and embedded in a hidden secret's
 * fuse (see hidden-secret.ts).
 */
export const countdownSchema = z.object({
  id: idSchema,
  label: z.string().min(1),
  startValue: z.number().int().min(1),
  current: z.number().int().min(0),
  tickTrigger: z.string().min(1).describe("What causes this to advance."),
  effectOnZero: z.string().min(1),
  triggered: z.boolean().default(false),
  /** Set once the GM has actually narrated `effectOnZero` — distinct from `triggered`, which just
   *  means the countdown hit zero. Without this, a triggered-but-unread countdown (see
   *  hidden-store.ts's tickCountdown) has no way to ever tell the live narrator to deliver it, and
   *  an authored payoff sits in the file forever, unfired. */
  deliveredAt: isoTimestampSchema.optional(),
});
export type Countdown = z.infer<typeof countdownSchema>;
