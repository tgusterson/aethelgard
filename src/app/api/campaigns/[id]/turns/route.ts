import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { createClient } from "@/lib/ai/client";
import { withCachedSystemPrefix } from "@/lib/ai/prompt-cache";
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
  checkCoherence,
  checkPronounConsistency,
  generateSceneDraft,
  getOrCreateActiveScene,
  runCritic,
  runExtraction,
  runSceneStateUpdate,
  cleanNarration,
  parseOocPrefix,
  wrapOocText,
  FINAL_SENTINEL,
  statusMarker,
  stripSentinels,
  type NarratorMessage,
} from "@/lib/engine";
import { generateId, nowIso, resolveCriticConfig } from "@/lib/schema";
import {
  addAuditFlag,
  appendTurn,
  appendTurnLog,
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
  const rawMessage = typeof body?.message === "string" ? body.message.trim() : "";
  const beginScene = body?.beginScene === true;
  if (!rawMessage && !beginScene) {
    return Response.json({ error: "message is required" }, { status: 400 });
  }

  // A player line whose first non-whitespace characters are `//` or `ooc:` is the player talking
  // to the GM, not their character acting — stripped and flagged here, once, at the point the
  // message is stored, rather than asked of every downstream prompt (see engine/ooc.ts).
  const { ooc, text: message } = parseOocPrefix(rawMessage);
  // A message that was nothing but the marker ("//", "ooc:") strips down to empty text — `Turn`
  // requires non-empty text (see schema/scene.ts), so this has to be caught here rather than
  // failing deep inside appendTurn's schema validation.
  if (!message.trim() && !beginScene) {
    return Response.json({ error: "OOC message needs text after the // or ooc: marker" }, { status: 400 });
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
  const { systemPrompt, history, tacticalBlock } = await buildContextPayload(
    campaignId,
    campaign,
    scene.meta.id,
    beginScene ? undefined : message
  );

  // A resend after a failed turn must not duplicate the player's line in canon. Live bug
  // (valerius, scene-0000): the provider died mid-generation at 10:43, the player resent the same
  // message as the faltered-notice suggested, and the identical line entered the transcript twice,
  // permanently — the failed attempt had already persisted it. Consecutive identical player turns
  // can ONLY arise from that resend flow (a normal exchange always has a GM turn between player
  // turns), so this match is safe to treat as a retry: reuse the already-persisted turn instead of
  // appending a twin. `history` (built from the scene as persisted) already ends with that line,
  // so the retry also skips the trailing user message below — otherwise the model would read the
  // same line twice in one request.
  const lastTurn = scene.turns.at(-1);
  const isResend = !beginScene && lastTurn?.role === "player" && lastTurn.text === message && lastTurn.ooc === ooc;

  if (!beginScene && !isResend) {
    await appendTurn(campaignId, scene.meta.id, { role: "player", text: message, ooc });
  }

  const client = createClient(aiConfig.generation);

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt },
    ...history,
    // For a beginScene request there's no real player message yet — the "open the scene"
    // instruction lives in the system prompt (see buildContextPayload's sceneOpening), this is
    // just a minimal, non-persisted cue so the request still has a trailing user turn to answer.
    // Wrapped here too, not just for historical turns in `history` (see retrieval.ts) — the live
    // bug was specifically about the triggering OOC message itself reaching the narrator
    // unwrapped, in the very request where the player typed it. On a resend (see isResend above)
    // the message is already the last entry of `history`, so nothing is added here.
    ...(beginScene
      ? [{ role: "user" as const, content: "(Begin the scene.)" }]
      : isResend
        ? []
        : [{ role: "user" as const, content: ooc ? wrapOocText(message) : message }]),
    // The tactical picture (roster/headcount, props, threads, cover identity) as the literal last
    // thing the model reads before it starts generating — recency beats primacy, and this used to
    // sit thousands of tokens earlier, in the middle of the system prompt. Confirmed live against
    // the configured OpenRouter/nemotron endpoint that a trailing system-role message is accepted
    // (200, no rejection), so no fallback onto the user message is needed.
    ...(tacticalBlock ? [{ role: "system" as const, content: tacticalBlock }] : []),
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
      messages: withCachedSystemPrefix(messages, aiConfig.generation),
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
                // Stripped here, not just server-side at persistence — pathological model output
                // must never be able to inject a protocol marker into either the live stream or
                // the persisted record (see stream-protocol.ts). This is a liveness signal now,
                // not rendered prose (see chat-view.tsx), but it still has to be clean.
                const cleaned = stripSentinels(delta.content);
                roundText += cleaned;
                controller.enqueue(encoder.encode(cleaned));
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
              messages: withCachedSystemPrefix(messages, aiConfig.generation),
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
              let gmText = cleanNarration(full.trim());
              // Preserved for the turn log (see turn-log.ts) — `gmText` itself gets overwritten
              // below if a retry fires, and the rejected first draft is otherwise gone forever.
              const firstDraft = gmText;
              let retryDraft: string | undefined;
              let retryViolationsLogged: { rule: string; detail: string }[] | undefined;

              const entities = await listEntities(campaignId);
              const playerEntity = entities.find((e) => e.isPlayer);

              // Marks the phase transition so the client can show "Checking continuity…" instead
              // of "The GM is writing…" (see stream-protocol.ts and chat-view.tsx) — but ONLY
              // when a critic model is actually configured. The deterministic checks below run on
              // every turn and take microseconds; announcing them as a phase confused live play
              // ("the frontend told me it was running the continuity step, but I turned off the
              // critic in settings"). With a critic configured the marker is sent even when the
              // review turns out clean, so the indicator is never a tell that a rewrite is coming.
              // Skipped entirely when the triggering turn was OOC (see below) — never even shown,
              // not just short-circuited, so the player never sees a phase that's a no-op here.
              const criticConfig = resolveCriticConfig(aiConfig);
              if (criticConfig && !ooc) controller.enqueue(encoder.encode(statusMarker("reviewing")));

              // Two independent legs, deliberately. The deterministic checks compare the draft
              // against typed state the app holds (roster, presence, the player's alias) — cheap,
              // zero false positives, narrow. The critic (when a model is configured for it)
              // re-reads everything the narrator was sent, plus the draft, and reports the
              // contradictions no regex can reach: a changed eye colour, a door walked through
              // and then described as bolted, a stranger greeting the player by a cover name
              // invented after they'd last met. It reads the PRIMARY record — the transcript the
              // narrator saw — not the derived scene state, so a wrong state note can't deputize
              // it into enforcing a falsehood (see critic.ts's trust-order note). Never blocks
              // the turn: on a violation, one targeted regeneration; if that's still wrong, the
              // second attempt is persisted anyway and flagged for the player.
              //
              // Skipped entirely when the reply is answering an OOC turn: both checks are built to
              // judge in-fiction narrative continuity (roster/alias/pronoun mechanics, contradicted
              // canon), which doesn't apply to the GM breaking character to answer a question — and
              // a live bug showed the failure mode when it runs anyway: an OOC answer explaining a
              // prop got "corrected" back into ordinary narration that never addressed the question
              // at all, because a from-scratch-flavored retry pulls toward normal narration, which
              // is the opposite of what an OOC reply is supposed to do. Nothing here is meant to be
              // reviewed against scene state in the first place, so it isn't.
              const violations = ooc
                ? []
                : [
                    ...checkCoherence(gmText, { sceneState: scene.meta.state, playerEntity }),
                    ...(criticConfig ? await runCritic(criticConfig, messages as NarratorMessage[], gmText) : []),
                  ];
              if (violations.length > 0) {
                controller.enqueue(encoder.encode(statusMarker("revising")));
                try {
                  // Deliberately NOT "rewrite from scratch" — a live bug traced exactly to that
                  // phrasing: a draft that (as far as we can reconstruct) had Ser Caelen hand the
                  // player a writ of passage got rejected for an unrelated violation, and the
                  // from-scratch rewrite kept referencing the writ as already-held while quietly
                  // dropping the beat that established it. Neither the coherence gate nor the
                  // critic catches that class of mistake — a critic checks contradictions, and an
                  // orphaned reference isn't one — so the fix has to be upstream, in what the
                  // retry is even asked to do: touch only what's flagged, leave the rest verbatim.
                  // That's why the rejected draft still sits in `messages` below as an assistant
                  // turn: the model needs the actual prior text in front of it to leave the rest of
                  // it intact, not a description of what the text said.
                  //
                  // Deliberately NOT phrased as an edit/diff instruction either — a second live bug,
                  // twice, on deepseek-v4-flash: given a "keep everything, change only what's
                  // flagged" instruction in those terms, the model produced a paraphrase of generic
                  // minimal-edit rules as if narrating them to the player ("The reply this replaces
                  // is NOT discarded...", "If a single word or phrase is the problem..."), once
                  // trailing into a raw <｜end▁of▁sentence｜> token with no actual narration at all.
                  // Something about that phrasing reads to it as a memorized text-editing template
                  // to complete, not an instruction to follow.
                  //
                  // A later benchmark run (weak models, every technique combination) found a third
                  // shape of the same leak, specific to retries: the accepted retry text sometimes
                  // opened with something like "The user is pointing out that my previous response
                  // said 'five people'... let me think about who's actually present" — a correction
                  // that "fixed" the flagged error by committing a worse one, a complete break of
                  // the fourth wall. The wording this replaced tried to head that off by explicitly
                  // telling the model not to mention "an earlier version, a mistake, a rejection, a
                  // fix" — but opened with "you wrote a reply... but it has a problem," an
                  // accusation that reads exactly like a code-review comment, immediately before
                  // enumerating the very words (mistake, rejection, fix) it then asked the model not
                  // to use. Naming a failure mode in order to prohibit it still puts that vocabulary
                  // in context right before generation, which is exactly backwards for a model prone
                  // to completing on whatever was most recently mentioned. This version drops both
                  // the accusatory frame and the enumerated don't-say list, and asks for the outcome
                  // in storytelling terms only, the same as the fix for the second bug above.
                  const correctionMessage =
                    "Narrate this same moment once more. Nothing already established changes — " +
                    "everyone still does and says exactly what they did, everything that happened " +
                    "still happens — except for this:\n" +
                    violations.map((v) => `- ${v.detail}`).join("\n") +
                    "\n\nContinue as the narrator, in prose, exactly as you would for any other turn " +
                    "— write only the narration itself.";

                  // No tools on the retry: this is a rewrite of the same prose, not a new turn.
                  // Any roll_duality result from the first attempt is already in `messages` (the
                  // round loop above pushed it), and re-offering tools here risks the model
                  // rolling a second time for one player action. An end_scene call from the first
                  // attempt is untouched by any of this — it was captured into `endSceneArgs`
                  // when the tool actually ran, not derived from the narration text being
                  // rewritten here.
                  const retryCompletion = await client.chat.completions.create({
                    model: aiConfig.generation.model,
                    max_tokens: MAX_RESPONSE_TOKENS,
                    messages: withCachedSystemPrefix(
                      [...messages, { role: "assistant", content: gmText }, { role: "system", content: correctionMessage }],
                      aiConfig.generation
                    ),
                  });

                  const retryRaw = stripSentinels(retryCompletion.choices[0]?.message?.content ?? "");
                  if (retryRaw.trim()) {
                    const retryText = cleanNarration(retryRaw.trim());
                    const retryViolations = [
                      ...checkCoherence(retryText, { sceneState: scene.meta.state, playerEntity }),
                      ...(criticConfig ? await runCritic(criticConfig, messages as NarratorMessage[], retryText) : []),
                    ];
                    retryDraft = retryText;
                    retryViolationsLogged = retryViolations;
                    const retryDegenerated = retryViolations.some((v) => v.rule === "leaked-template-token");
                    if (retryDegenerated) {
                      // A leaked template token isn't "still has an issue" the way every other
                      // violation here is — it's not narration at all, so persisting it anyway
                      // (the usual policy: never block the turn) would mean showing the player
                      // literal garbage. The original draft is real prose, even if imperfect —
                      // strictly the better fallback. `gmText` is deliberately left untouched.
                      console.error(
                        "Regeneration produced a leaked template token; keeping the original draft instead:",
                        retryText
                      );
                      await addAuditFlag(campaignId, {
                        id: generateId("flag"),
                        at: nowIso(),
                        sceneId: scene.meta.id,
                        kind: "coherence-violation",
                        violations,
                        snippet: gmText.slice(0, 300),
                        status: "open",
                      });
                    } else {
                      gmText = retryText;
                      if (retryViolations.length > 0) {
                        await addAuditFlag(campaignId, {
                          id: generateId("flag"),
                          at: nowIso(),
                          sceneId: scene.meta.id,
                          kind: "coherence-violation",
                          violations: retryViolations,
                          snippet: retryText.slice(0, 300),
                          status: "open",
                        });
                      }
                    }
                  }
                } catch (err) {
                  console.error("Coherence-gate regeneration failed, keeping the original draft:", err);
                }
              }

              await appendTurn(campaignId, scene.meta.id, { role: "gm", text: gmText, ooc: false });

              // The full audit trail for this turn's generation/review pass — see turn-log.ts for
              // why this exists alongside extraction-log.jsonl and audit-flags.yaml rather than
              // folding into either. Best-effort: a logging failure must never affect what the
              // player sees or block the turn that already succeeded.
              try {
                await appendTurnLog(campaignId, {
                  at: nowIso(),
                  sceneId: scene.meta.id,
                  triggeringTurnOoc: ooc,
                  criticConfigured: criticConfig !== undefined,
                  firstDraft,
                  firstDraftViolations: violations,
                  retried: retryDraft !== undefined,
                  retryDraft,
                  retryViolations: retryViolationsLogged,
                  finalText: gmText,
                });
              } catch (err) {
                console.error("Turn log write failed (non-fatal):", err);
              }

              // The one and only final payload for this turn (see stream-protocol.ts) — enqueued
              // immediately after the persisted text is settled, on every path that reaches this
              // line (no violations, a clean retry, a still-violating retry kept anyway, critic
              // disabled, critic errored — they're all the same code path by the time execution
              // gets here), so the client can never render a reply that differs from what's
              // actually on disk. Never reached at all when `full.trim()` was empty (nothing to
              // persist — see the mid-stream-failure notice-only case above), which is exactly
              // when no final sentinel should ever go out.
              controller.enqueue(encoder.encode(FINAL_SENTINEL + gmText));

              // Deterministic, no LLM call — cheap enough to run synchronously. Only ever
              // flags for review; never writes to the retraction ledger itself (see
              // audit-flag-store.ts for why a heuristic like this shouldn't get to correct
              // canon unsupervised).
              try {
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
