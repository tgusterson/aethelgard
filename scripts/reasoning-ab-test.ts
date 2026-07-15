/**
 * One-off: replays two moments from "The Long Silence" that produced real self-contradictions
 * in actual play, against the same GM model (Nemotron Ultra, via OpenRouter) with and without
 * `reasoning_effort`, to test whether extended thinking reduces within-reply self-contradiction.
 * Reads/writes only the scratch campaign copies under AETHELGARD_CAMPAIGNS_ROOT — never touches
 * the real campaign. Not part of the app; run directly with tsx.
 *
 * Usage: AETHELGARD_CAMPAIGNS_ROOT=<scratch dir> npx tsx scripts/reasoning-ab-test.ts <outFile>
 */
import { promises as fs } from "node:fs";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { createClient } from "../src/lib/ai/client";
import { ROLL_DUALITY_TOOL_NAME, executeRollDuality, rollDualityTool } from "../src/lib/ai/tools";
import { buildContextPayload } from "../src/lib/engine/retrieval";
import { readAiConfig } from "../src/lib/store/ai-config-store";
import { readCampaign } from "../src/lib/store/campaign-store";

const SAMPLES_PER_CONDITION = 4;
const MAX_TOKENS = 800;

interface TestCase {
  label: string;
  campaignId: string;
  currentMessage: string;
}

const CASES: TestCase[] = [
  {
    label: "ledger-copies",
    campaignId: "the-long-silence-ledger",
    currentMessage: 'I take the pouch. \n\n"This Morvan, who is he?"',
  },
  {
    label: "in-my-cups",
    campaignId: "the-long-silence-cups",
    currentMessage:
      '"How am I supposed to find the box without investigating? Are you in your cups already, Captain?"',
  },
];

async function generateOnce(
  client: ReturnType<typeof createClient>,
  model: string,
  campaignId: string,
  sceneId: string,
  messages: ChatCompletionMessageParam[],
  reasoningEffort: "medium" | undefined
): Promise<string> {
  const extra = reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {};
  let full = "";
  for (let round = 0; round < 2; round++) {
    const res = await client.chat.completions.create({
      model,
      messages,
      tools: [rollDualityTool],
      max_tokens: MAX_TOKENS,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...(extra as any),
    });
    const message = res.choices[0]?.message;
    if (message?.content) full += message.content;
    const toolCalls = message?.tool_calls ?? [];
    if (toolCalls.length === 0) break;

    messages.push({
      role: "assistant",
      content: message.content ?? null,
      tool_calls: toolCalls,
    });
    for (const rawTc of toolCalls) {
      const tc = rawTc as { id: string; function: { name: string; arguments: string } };
      let resultPayload: unknown;
      try {
        if (tc.function.name === ROLL_DUALITY_TOOL_NAME) {
          resultPayload = await executeRollDuality(campaignId, sceneId, JSON.parse(tc.function.arguments || "{}"));
        } else {
          resultPayload = { error: `Unknown tool "${tc.function.name}"` };
        }
      } catch (err) {
        resultPayload = { error: err instanceof Error ? err.message : String(err) };
      }
      messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(resultPayload) });
    }
  }
  return full.trim();
}

async function main() {
  const outFile = process.argv[2];
  if (!outFile) {
    console.error("Usage: tsx scripts/reasoning-ab-test.ts <outFile>");
    process.exit(1);
  }

  const aiConfig = await readAiConfig();
  if (!aiConfig) throw new Error("No config/ai.json found");
  const client = createClient(aiConfig.generation);
  const model = aiConfig.generation.model;

  await fs.writeFile(outFile, `# Reasoning A/B test — ${model}\n`, "utf8");
  const append = (text: string) => fs.appendFile(outFile, text, "utf8");

  for (const tc of CASES) {
    const campaign = await readCampaign(tc.campaignId);
    if (!campaign) throw new Error(`Scratch campaign "${tc.campaignId}" not found — did you copy it in?`);
    const sceneId = "scene-0000";

    const { systemPrompt, history } = await buildContextPayload(tc.campaignId, campaign, sceneId, tc.currentMessage);
    const baseMessages: ChatCompletionMessageParam[] = [
      { role: "system", content: systemPrompt },
      ...history,
      { role: "user", content: tc.currentMessage },
    ];

    await append(`\n## Case: ${tc.label}\n\nPlayer message: "${tc.currentMessage}"\n`);

    for (const [conditionLabel, effort] of [
      ["control (no reasoning)", undefined],
      ["reasoning_effort: medium", "medium" as const],
    ] as const) {
      await append(`\n### ${conditionLabel}\n`);
      for (let i = 0; i < SAMPLES_PER_CONDITION; i++) {
        process.stderr.write(`[${tc.label}] ${conditionLabel} sample ${i + 1}/${SAMPLES_PER_CONDITION}...\n`);
        try {
          const text = await generateOnce(client, model, tc.campaignId, sceneId, [...baseMessages], effort);
          await append(`\n**Sample ${i + 1}:**\n\n${text}\n`);
        } catch (err) {
          await append(`\n**Sample ${i + 1}: ERROR** — ${err instanceof Error ? err.message : String(err)}\n`);
        }
      }
    }
  }

  console.error(`\nDone — wrote ${outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
