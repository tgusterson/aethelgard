import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import { competenceLaneSchema, generateId, idSchema, nowIso, type RollEntry } from "@/lib/schema";
import { laneModifier, resolveDualityRoll } from "@/lib/engine/dice";
import { adjustFear, appendRoll } from "@/lib/store";

export const ROLL_DUALITY_TOOL_NAME = "roll_duality";

export const rollDualityArgsSchema = z.object({
  action: z.string().min(1),
  difficulty: z.number().int().min(4).max(20),
  /** Server computes the actual modifier from this — the model judges the fiction, not the number. */
  lane: competenceLaneSchema.default("adjacent"),
  entityId: idSchema.optional(),
});
export type RollDualityArgs = z.infer<typeof rollDualityArgsSchema>;

export const rollDualityTool: ChatCompletionTool = {
  type: "function",
  function: {
    name: ROLL_DUALITY_TOOL_NAME,
    description:
      "Roll the Duality dice (2d12: a Hope die and a Fear die) to resolve an action whose outcome is " +
      "genuinely uncertain and matters to the story. Do not call this for actions that would obviously " +
      "succeed or fail regardless of a roll — save it for real stakes.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          description: "One sentence describing what the character is attempting.",
        },
        difficulty: {
          type: "integer",
          description:
            "The target number to beat, chosen from the fiction: 8 = routine but not guaranteed, " +
            "10 = genuinely challenging, 13 = very hard, 16 = near impossible.",
        },
        lane: {
          type: "string",
          enum: ["in-lane", "adjacent", "out-of-lane"],
          description:
            "How the acting character's established competences (from their canon entry) relate to this " +
            "specific action. in-lane if it's squarely their expertise, out-of-lane if it's well outside " +
            "it, adjacent otherwise. This determines the mechanical bonus/penalty, not you.",
        },
        entityId: {
          type: "string",
          description: "The id of the entity attempting the action, if it's a tracked entity.",
        },
      },
      required: ["action", "difficulty", "lane"],
    },
  },
};

export interface RollDualityExecutionResult {
  hopeDie: number;
  fearDie: number;
  total: number;
  outcome: RollEntry["outcome"];
  modifier: number;
}

/**
 * Executes the roll server-side — the model never generates its own die results or picks its
 * own modifier, only the fictional framing (difficulty, lane). Logs unconditionally and nudges
 * the Fear pool on the two "with Fear" outcomes, same as a real Daggerheart table.
 */
export async function executeRollDuality(
  campaignId: string,
  sceneId: string,
  rawArgs: unknown
): Promise<RollDualityExecutionResult> {
  const args = rollDualityArgsSchema.parse(rawArgs);
  const modifier = laneModifier(args.lane);
  const rolled = resolveDualityRoll(args.difficulty, modifier);

  await appendRoll(campaignId, {
    id: generateId("roll"),
    at: nowIso(),
    sceneId,
    entityId: args.entityId,
    action: args.action,
    lane: args.lane,
    modifier,
    hopeDie: rolled.hopeDie,
    fearDie: rolled.fearDie,
    difficulty: args.difficulty,
    total: rolled.total,
    outcome: rolled.outcome,
  });

  if (rolled.outcome === "success-with-fear" || rolled.outcome === "failure-with-fear") {
    await adjustFear(campaignId, 1, `Rolled with Fear: ${args.action}`, sceneId);
  }

  return { ...rolled, modifier };
}
