import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { createClient } from "@/lib/ai/client";
import {
  END_SCENE_TOOL_NAME,
  ROLL_DUALITY_TOOL_NAME,
  endSceneArgsSchema,
  endSceneTool,
  executeEndScene,
  executeRollDuality,
  rollDualityTool,
  type EndSceneArgs,
} from "@/lib/ai/tools";
import {
  buildContextPayload,
  checkPronounConsistency,
  generateSceneDraft,
  getOrCreateActiveScene,
  runExtraction,
  runSceneStateUpdate,
  cleanNarration,
} from "@/lib/engine";
import { generateId, nowIso } from "@/lib/schema";
import {
  addAuditFlag,
  appendTurn,
  commitScene,
  listEntities,
  readCampaign,
  readOrSeedAiConfig,
  writePendingSceneDraft,
} from "@/lib/store";

/** A roll (or two) is scaffolding for one exchange, not a rule every turn must follow — bounding
 *  this keeps a hallucinating tool-call loop from running away, it's not expected to be hit. */
const MAX_TOOL_ROUNDS = 3;

/** Generous enough for a long multi-paragraph GM turn (roughly 1500 words); exists mainly to
 *  avoid a provider's own stingy default silently truncating a reply mid-sentence. */
const MAX_RESPONSE_TOKENS = 2048;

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
  const beginScene = body?.beginScene === true;
  if (!message && !beginScene) {
    return Response.json({ error: "message is required" }, { status: 400 });
  }

  const aiConfig = await readOrSeedAiConfig();
  if (!aiConfig) {
    return Response.json({ error: "AI provider not configured — visit /settings first." }, { status: 400 });
  }

  const scene = await getOrCreateActiveScene(campaignId, campaign);
  if (beginScene && scene.turns.length > 0) {
    return Response.json({ error: "This scene already has turns — beginScene only opens a brand-new scene." }, { status: 400 });
  }

  // A committed scene is finished: the GM called end_scene, the boundary extraction has already
  // read it, and a draft of the next scene is waiting for review. Appending here would grow a
  // scene that's already been summarized into canon, and would silently strand that draft — so
  // refuse rather than quietly carrying on in a scene that's supposed to be over. The client
  // renders the boundary instead of the composer once it sees a pending draft (see chat-view.tsx),
  // so this is a backstop for a stale tab, not the path a player normally hits.
  if (scene.meta.committedAt) {
    return Response.json(
      { error: "This scene has ended. Begin the next scene to keep playing.", sceneEnded: true },
      { status: 409 }
    );
  }

  // Built from the scene's state *before* this turn is added, so the new message appears exactly
  // once below — not duplicated by also showing up as the last item of `history`.
  const { systemPrompt, history } = await buildContextPayload(
    campaignId,
    campaign,
    scene.meta.id,
    beginScene ? undefined : message
  );

  if (!beginScene) {
    await appendTurn(campaignId, scene.meta.id, { role: "player", text: message });
  }

  const client = createClient(aiConfig.generation);

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt },
    ...history,
    // For a beginScene request there's no real player message yet — the "open the scene"
    // instruction lives in the system prompt (see buildContextPayload's sceneOpening), this is
    // just a minimal, non-persisted cue so the request still has a trailing user turn to answer.
    { role: "user", content: beginScene ? "(Begin the scene.)" : message },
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
      tools: [rollDualityTool, endSceneTool],
      // Without an explicit cap, some providers fall back to a stingy default and silently
      // truncate long narrative replies mid-sentence — generous enough for a multi-paragraph GM
      // turn, still bounded against runaway output.
      max_tokens: MAX_RESPONSE_TOKENS,
      messages,
    });

    // Persistence happens server-side inside this stream, decoupled from whether the client is
    // still reading — the scene file is the record even if the browser tab closes mid-turn.
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let full = "";
        // Set only if the model actually called end_scene this turn — checked after the GM's
        // narration is fully persisted, never used to interrupt the reply itself.
        let endSceneArgs: EndSceneArgs | undefined;
        // Set when the upstream died mid-stream — suppresses the scene-boundary work below, since
        // a half-written turn is not a scene that ended.
        let streamFailed = false;
        try {
          roundLoop: for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
            let roundText = "";
            let finishReason: string | null = null;
            const toolCallAcc = new Map<number, AccumulatedToolCall>();

            for await (const chunk of upstream) {
              const choice = chunk.choices[0];
              const delta = choice?.delta;
              if (choice?.finish_reason) finishReason = choice.finish_reason;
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
              // A real end (finish_reason "stop") looks identical to a cut-off one unless we
              // actually check the reason — a truncated reply (hit the token cap, or a provider
              // content filter) otherwise reads as a normal, complete turn with no error and no
              // indication anything is missing. "tool_calls" can't reach here (toolCalls would be
              // non-empty), so anything besides "stop"/null means genuine truncation.
              if (finishReason && finishReason !== "stop") {
                const notice = "\n\n*(Cut off here — send \"continue\" to pick back up.)*";
                controller.enqueue(encoder.encode(notice));
                full += notice;
              }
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
                } else if (tc.name === END_SCENE_TOOL_NAME) {
                  const args = endSceneArgsSchema.parse(JSON.parse(tc.args || "{}"));
                  resultPayload = executeEndScene(args);
                  endSceneArgs = args;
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
              tools: [rollDualityTool, endSceneTool],
              max_tokens: MAX_RESPONSE_TOKENS,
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
          streamFailed = true;

          // The player always sees the notice above; the question here is only whether it becomes a
          // persisted GM turn. Two bad outcomes are in tension. A notice-only GM turn is a
          // fourth-wall break the model replays forever as something the GM said. But skipping it
          // after a real player turn orphans that turn, so a retry puts two player messages
          // back-to-back — which reads wrong and some providers reject outright.
          //
          // The tiebreak: only skip when skipping orphans nothing. On a beginScene there is no
          // player turn to answer, so the correct state is simply an empty scene the player can
          // open again — which is exactly what went wrong on the first turn of a fresh campaign: a
          // GM turn holding nothing but this apology, sitting directly above the real opening.
          // Anywhere else, keep the notice so the transcript keeps alternating. Prose that arrived
          // before the failure is always kept regardless — partial narration is worth having.
          if (!beginScene) full += notice;
        } finally {
          if (full.trim()) {
            try {
              // Defense in depth: a weaker model occasionally narrates visible game-notes
              // ("**Difficulty:**", a bare "***" rule) instead of clean prose despite being told
              // not to. The live stream already sent the raw text — this can't unsend those
              // bytes — but the canonical record (and what the client commits to its own
              // transcript, see chat-view.tsx) stays clean regardless.
              const gmText = cleanNarration(full.trim());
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

              // Two separate passes, deliberately: extraction reasons about canon (what's
              // established, what conflicts, what's remembered forever), the scene-state pass
              // reasons about the room (who's in it, where they're standing, whether they're still
              // breathing). Bundled into one call the roster reliably lost — see scene-state.ts.
              if (endSceneArgs && streamFailed) {
                // The model asked to end the scene and then the stream died before it finished
                // narrating. Committing on a half-written turn would strand the player at a
                // boundary they never actually reached.
                console.error("end_scene ignored: the stream failed before the turn completed.");
                endSceneArgs = undefined;
              }

              if (endSceneArgs) {
                // Awaited, not fire-and-forget: the scene-draft generation right below needs this
                // exchange's effects — including the final roster — already applied.
                await Promise.all([
                  runExtraction(campaignId, scene.meta.id, aiConfig).catch((err) => {
                    console.error("Background extraction failed:", err);
                  }),
                  runSceneStateUpdate(campaignId, scene.meta.id, aiConfig).catch((err) => {
                    console.error("Background scene-state update failed:", err);
                  }),
                ]);
              } else {
                // Fire-and-forget: never awaited, never blocks the response or the player's next
                // action. Runs on the Node event loop after this request has already finished —
                // fine for a self-hosted long-running process, not a serverless function.
                runExtraction(campaignId, scene.meta.id, aiConfig).catch((err) => {
                  console.error("Background extraction failed:", err);
                });
                runSceneStateUpdate(campaignId, scene.meta.id, aiConfig).catch((err) => {
                  console.error("Background scene-state update failed:", err);
                });
              }

              if (endSceneArgs) {
                // The scene boundary: commit this scene, then propose the next one's opening
                // state for a human to review. Never interrupts the player — the reply above has
                // already streamed in full; this just prepares what they'll see the next time they
                // check the session log or start a new scene.
                try {
                  await commitScene(campaignId, scene.meta.id);
                  const draftOutcome = await generateSceneDraft(aiConfig, campaignId, campaign, scene.meta.id);
                  if (draftOutcome.ok) {
                    await writePendingSceneDraft(campaignId, {
                      ...draftOutcome.result.draft,
                      purpose: draftOutcome.result.draft.purpose || endSceneArgs.nextPurpose,
                    });
                  } else {
                    console.error("Scene draft generation failed:", draftOutcome.error);
                  }
                } catch (err) {
                  console.error("Scene boundary handling failed:", err);
                }
              }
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
