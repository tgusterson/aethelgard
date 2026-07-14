import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { createClient } from "@/lib/ai/client";
import { ROLL_DUALITY_TOOL_NAME, executeRollDuality, rollDualityTool } from "@/lib/ai/tools";
import {
  buildContextPayload,
  checkPronounConsistency,
  getOrCreateActiveScene,
  runExtraction,
  stripMetaLeaks,
} from "@/lib/engine";
import { generateId, nowIso } from "@/lib/schema";
import { addAuditFlag, appendTurn, listEntities, readCampaign, readOrSeedAiConfig } from "@/lib/store";

/** A roll (or two) is scaffolding for one exchange, not a rule every turn must follow — bounding
 *  this keeps a hallucinating tool-call loop from running away, it's not expected to be hit. */
const MAX_TOOL_ROUNDS = 3;

interface AccumulatedToolCall {
  id: string;
  name: string;
  args: string;
  /** Provider-specific passthrough (e.g. Gemini's extra_content.google.thought_signature) —
   *  captured generically and replayed verbatim rather than hardcoded per-provider, since
   *  Gemini rejects a replayed function call that's missing it: "Function call is missing a
   *  thought_signature in functionCall parts." Any OpenAI-compatible provider with a similar
   *  requirement is covered by the same mechanism without new code. */
  extra: Record<string, unknown>;
}

export async function POST(request: Request, ctx: RouteContext<"/api/campaigns/[id]/turns">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const body = await request.json().catch(() => null);
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) {
    return Response.json({ error: "message is required" }, { status: 400 });
  }

  const aiConfig = await readOrSeedAiConfig();
  if (!aiConfig) {
    return Response.json({ error: "AI provider not configured — visit /settings first." }, { status: 400 });
  }

  const scene = await getOrCreateActiveScene(campaignId, campaign);
  await appendTurn(campaignId, scene.meta.id, { role: "player", text: message });

  const { systemPrompt, history } = await buildContextPayload(campaignId, campaign);
  const client = createClient(aiConfig.generation);

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt },
    ...history,
    { role: "user", content: message },
  ];

  const encoder = new TextEncoder();

  // Everything up to the first upstream call runs before any response is sent, so a failure
  // here can still return a proper error status. Once the stream below starts, the HTTP status
  // is committed — mid-stream failures (including in later tool-result round-trips) are handled
  // by the inner try/catch instead.
  try {
    let upstream = await client.chat.completions.create({
      model: aiConfig.generation.model,
      stream: true,
      tools: [rollDualityTool],
      messages,
    });

    // Persistence happens server-side inside this stream, decoupled from whether the client is
    // still reading — the scene file is the record even if the browser tab closes mid-turn.
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let full = "";
        try {
          roundLoop: for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
            let roundText = "";
            const toolCallAcc = new Map<number, AccumulatedToolCall>();

            for await (const chunk of upstream) {
              const choice = chunk.choices[0];
              const delta = choice?.delta;
              if (delta?.content) {
                roundText += delta.content;
                controller.enqueue(encoder.encode(delta.content));
              }
              if (delta?.tool_calls) {
                for (const tc of delta.tool_calls) {
                  // Gemini's OpenAI-compat layer omits `index` and sends each tool call as a
                  // single complete delta rather than incremental chunks (and reports
                  // finish_reason "stop" even when it called a tool) — default the key so a
                  // single call still accumulates correctly, and gate on tool-call presence
                  // rather than trusting any particular finish_reason string.
                  const key = tc.index ?? 0;
                  const acc = toolCallAcc.get(key) ?? { id: "", name: "", args: "", extra: {} };
                  if (tc.id) acc.id = tc.id;
                  if (tc.function?.name) acc.name += tc.function.name;
                  if (tc.function?.arguments) acc.args += tc.function.arguments;
                  for (const [k, v] of Object.entries(tc)) {
                    if (k === "index" || k === "id" || k === "function" || k === "type") continue;
                    acc.extra[k] = v;
                  }
                  toolCallAcc.set(key, acc);
                }
              }
            }

            full += roundText;
            const toolCalls = [...toolCallAcc.values()];
            if (toolCalls.length === 0) {
              break roundLoop;
            }

            // Provider-specific passthrough fields (e.g. Gemini's extra_content, required to
            // replay a function call — see AccumulatedToolCall above) aren't in the SDK's
            // message type, hence the cast.
            messages.push({
              role: "assistant",
              content: roundText || null,
              tool_calls: toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: { name: tc.name, arguments: tc.args },
                ...tc.extra,
              })),
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
            } as any);

            for (const tc of toolCalls) {
              let resultPayload: unknown;
              try {
                if (tc.name === ROLL_DUALITY_TOOL_NAME) {
                  resultPayload = await executeRollDuality(campaignId, scene.meta.id, JSON.parse(tc.args || "{}"));
                } else {
                  resultPayload = { error: `Unknown tool "${tc.name}"` };
                }
              } catch (err) {
                resultPayload = { error: err instanceof Error ? err.message : String(err) };
              }
              messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(resultPayload) });
            }

            // Continue the conversation so the model can narrate what the roll actually did.
            upstream = await client.chat.completions.create({
              model: aiConfig.generation.model,
              stream: true,
              tools: [rollDualityTool],
              messages,
            });
          }
        } catch (err) {
          console.error("Streaming generation failed mid-stream:", err);
          // The HTTP status is already committed at this point, so this is the only way left
          // to tell the player anything went wrong — silently closing the stream would leave
          // them staring at nothing, with no GM turn persisted and no error surfaced anywhere.
          const notice = "\n\n*The connection to the GM faltered here — try your last action again.*";
          controller.enqueue(encoder.encode(notice));
          full += notice;
        } finally {
          if (full.trim()) {
            try {
              // Defense in depth: a weaker model occasionally narrates visible game-notes
              // ("**Difficulty:**", a bare "***" rule) instead of clean prose despite being told
              // not to. The live stream already sent the raw text — this can't unsend those
              // bytes — but the canonical record (and what the client commits to its own
              // transcript, see chat-view.tsx) stays clean regardless.
              const gmText = stripMetaLeaks(full.trim());
              await appendTurn(campaignId, scene.meta.id, { role: "gm", text: gmText });

              // Deterministic, no LLM call — cheap enough to run synchronously. Only ever
              // flags for review; never writes to the retraction ledger itself (see
              // audit-flag-store.ts for why a heuristic like this shouldn't get to correct
              // canon unsupervised).
              try {
                const entities = await listEntities(campaignId);
                const mismatches = checkPronounConsistency(gmText, entities);
                for (const mm of mismatches) {
                  await addAuditFlag(campaignId, {
                    id: generateId("flag"),
                    at: nowIso(),
                    sceneId: scene.meta.id,
                    kind: "pronoun-mismatch",
                    entityId: mm.entityId,
                    entityName: mm.entityName,
                    expected: mm.expected,
                    foundWord: mm.foundWord,
                    snippet: mm.snippet,
                    status: "open",
                  });
                }
              } catch (err) {
                console.error("Pronoun consistency check failed:", err);
              }

              // Fire-and-forget: never awaited, never blocks the response or the player's next
              // action. Runs on the Node event loop after this request has already finished —
              // fine for a self-hosted long-running process, not a serverless function.
              runExtraction(campaignId, scene.meta.id, aiConfig).catch((err) => {
                console.error("Background extraction failed:", err);
              });
            } catch (err) {
              console.error("Failed to persist GM turn:", err);
            }
          }
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return Response.json(
      { error: `Generation request failed: ${err instanceof Error ? err.message : String(err)}` },
      { status: 502 }
    );
  }
}
