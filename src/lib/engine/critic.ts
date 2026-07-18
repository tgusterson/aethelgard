import { z } from "zod";
import { createClient } from "@/lib/ai/client";
import { withCachedSystemPrefix } from "@/lib/ai/prompt-cache";
import type { ProviderConfig } from "@/lib/schema";
import type { CoherenceViolation } from "./coherence-gate";
import { MAX_JSON_RESPONSE_TOKENS, stripJsonFence } from "./json-response";

/**
 * The continuity critic: a strong model re-reading everything the narrator knew, plus its draft
 * reply, and reporting only contradictions — which then ride the coherence gate's existing
 * regenerate-once loop exactly like a deterministic check's violations do.
 *
 * This is the successor to the deleted self-contradiction checker, redesigned around why that one
 * died (one live session: 13 flags, 12 false positives, and the single human-confirmed flag wrote
 * a player's out-of-character complaint into canon). Three deliberate differences:
 *
 * 1. WHOLE-CONTEXT READING, NOT CLAIM ATOMIZATION. The old checker decomposed prose into atomic
 *    claims with no subject binding, no time index, and no epistemic status — so a character's
 *    lie and the narration's truth read as a contradiction. The critic reads the same context the
 *    narrator had, in order, and judges the draft against it the way a human editor would.
 * 2. A STRONG MODEL, EXPLICITLY CHOSEN. Judgment is the one job the cheap bookkeeping model can't
 *    do. The critic only runs when the player has configured a model for it (see
 *    resolveCriticConfig) — no silent fallback to a model that would poison the loop.
 * 3. VIOLATIONS ROUTE TO REGENERATION, NEVER TO CANON. A false positive costs one retried reply.
 *    The old checker's false positives were offered to a human as canon edits, which is how an
 *    OOC complaint became world-fact.
 *
 * The prompt's trust order also encodes the other hard-won lesson (the live "Tomas" disaster,
 * where a wrong, unconditionally-rendered cover-identity note forced the narrator to keep using a
 * blown alias): the transcript is the primary record; derived state notes lose when they disagree
 * with it.
 */

const CRITIC_SYSTEM_PROMPT = [
  "You are the continuity editor for a solo, prose-driven RPG. You will be shown everything the",
  "game's narrator knew when it wrote a draft reply — its briefing, then the conversation so far —",
  "followed by the draft itself. Your only job is to catch CONTRADICTIONS in the draft before the",
  "player sees it. You are not a co-writer and not a literary critic; you never comment on style,",
  "pacing, or quality.",
  "",
  "A contradiction is the draft asserting something incompatible with:",
  "- earlier narration or dialogue in the conversation — a changed physical detail (eye colour,",
  "  build, dress, wounds), a changed count of people or things, an object that moved or vanished",
  "  without cause, an established spatial arrangement inverted;",
  "- the briefing's established canon;",
  "- the draft itself — it establishes a fact and then violates it a few lines later;",
  "- or what a character could KNOW. A character must not use a name, event, or fact they had no",
  "  way to learn: not present when it was established in the conversation, never told since. Check",
  "  both directions of a cover identity — a newly invented cover name cannot be known by anyone",
  "  who hasn't heard it since it was invented (someone from before the cover existed cannot greet",
  "  the player by it), and a hidden real name must not be spoken aloud in front of anyone it is",
  "  being hidden from. Who knows what is determined by the conversation record, never by what is",
  "  convenient for the story. Inventing off-screen ways someone 'found out' is the failure, not a",
  "  fix;",
  "- or the player character's own identity: being addressed or referred to by a name that isn't",
  "  their established name or an alias they're currently, deliberately using. Live bug this covers:",
  "  a character used another established character's name to name-drop a real mystery once, which",
  "  is fine — but then casually reused it two lines later as if it were simply the player's name,",
  "  with no acknowledgment that it's someone else's identity. The first use can be a deliberate,",
  "  weighted narrative choice; a repeat that treats it as settled, ordinary address is not",
  "  characterization, it's the model losing track of who the player actually is.",
  "",
  "These are NOT contradictions — never report them:",
  "- a character lying, bluffing, exaggerating, or being sincerely mistaken (that is",
  "  characterization working, not an error);",
  "- new information appearing for the first time;",
  "- a detail the draft merely does not repeat;",
  "- changes plausibly explained by time passing or by events in between (clothes, mood, position,",
  "  light, weather);",
  "- anything in the player's own messages — never audit the player;",
  "- a state note in the briefing disagreeing with the conversation itself. Trust order: the",
  "  conversation transcript is the primary record of what happened; briefing notes are derived",
  "  from it and can be stale or wrong. Judge the draft against the transcript first.",
  "",
  "Grounding rule: you may only report a contradiction you can QUOTE both sides of — a short",
  "verbatim quote of the established text (from the conversation, the briefing, or the draft",
  "itself) AND a short verbatim quote of the conflicting draft text. If you cannot quote both",
  "sides, it is not a contradiction; do not report it.",
  "",
  "Severity rule: report only what an attentive reader would actually stumble on and be confused",
  "by. Pedantry is a failure mode, not diligence. Most drafts are clean — an empty list is the",
  "expected, correct answer most of the time.",
  "",
  "Respond with ONLY this JSON shape — no prose, no markdown fences:",
  '{"contradictions": [{"established": "<verbatim quote>", "conflicting": "<verbatim quote from the draft>", "why": "<one sentence>"}]}',
  "Report at most 3, most serious first.",
].join("\n");

/** How many contradictions a single review may surface — the retry prompt gets noisy and the
 *  rewrite gets timid past this, and if a draft genuinely has more than three, the worst three
 *  are plenty to justify the regeneration that will replace all of it anyway. */
const MAX_CONTRADICTIONS = 3;

const criticResponseSchema = z.object({
  contradictions: z
    .array(
      z.object({
        established: z.string().min(1),
        conflicting: z.string().min(1),
        why: z.string().min(1),
      })
    )
    .default([]),
});

/** The subset of an OpenAI-compatible message the critic transcript needs — accepting the loose
 *  shape (content can be null on tool-calling assistant messages, role can be "tool") keeps this
 *  decoupled from the SDK's own types, which the turns route already has to cast around. */
export interface NarratorMessage {
  role: string;
  content?: string | null;
}

/**
 * Renders the narrator's own request into a single review document. One user message, not a
 * replayed conversation, and deliberately so: replaying the history as chat turns invites the
 * critic-model to continue the story instead of judging it, and assistant messages carrying
 * provider-specific tool-call fields don't survive being replayed across a different provider.
 * Tool results (dice outcomes) are kept — a reply that contradicts its own roll is a real
 * continuity error.
 */
export function buildCriticMessages(
  narratorMessages: NarratorMessage[],
  draft: string
): { role: "system" | "user"; content: string }[] {
  const briefing: string[] = [];
  const transcript: string[] = [];

  for (const message of narratorMessages) {
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (!content) continue;
    if (message.role === "system") {
      briefing.push(content);
    } else if (message.role === "user") {
      transcript.push(`Player: ${content}`);
    } else if (message.role === "assistant") {
      transcript.push(`GM: ${content}`);
    } else if (message.role === "tool") {
      transcript.push(`[game system — tool result: ${content}]`);
    }
  }

  const review = [
    "## The narrator's briefing (canon, rules, state notes)",
    briefing.join("\n\n"),
    "",
    "## The conversation so far",
    transcript.join("\n\n"),
    "",
    "## The draft reply under review",
    draft,
  ].join("\n");

  return [
    { role: "system", content: CRITIC_SYSTEM_PROMPT },
    { role: "user", content: review },
  ];
}

/**
 * Parses the critic's raw response into gate violations. Fail-open on any malformed response:
 * the critic is an advisor on top of a working pipeline, and a critic that can't produce valid
 * JSON must degrade to "no opinion", never to a blocked or needlessly regenerated turn.
 */
export function parseCriticResponse(raw: string): CoherenceViolation[] {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stripJsonFence(raw));
  } catch {
    return [];
  }
  const parsed = criticResponseSchema.safeParse(parsedJson);
  if (!parsed.success) return [];

  return parsed.data.contradictions.slice(0, MAX_CONTRADICTIONS).map((c) => ({
    rule: "narrative-contradiction",
    detail: `The draft says "${c.conflicting}", but it was established that "${c.established}" — ${c.why}`,
    conflicting: c.conflicting,
    established: c.established,
  }));
}

/**
 * Runs one review. Never throws — see parseCriticResponse on why every failure path here is
 * "no opinion" rather than an error the turn has to care about.
 */
export async function runCritic(
  config: ProviderConfig,
  narratorMessages: NarratorMessage[],
  draft: string
): Promise<CoherenceViolation[]> {
  try {
    const client = createClient(config);
    const completion = await client.chat.completions.create({
      model: config.model,
      response_format: { type: "json_object" },
      max_tokens: MAX_JSON_RESPONSE_TOKENS,
      // The system message here (CRITIC_SYSTEM_PROMPT) is a hardcoded constant, byte-identical
      // across every critic call this app ever makes — the single most reliably-cached prefix
      // available anywhere in the app, unlike the per-turn review document that follows it.
      messages: withCachedSystemPrefix(buildCriticMessages(narratorMessages, draft), config),
    });
    return parseCriticResponse(completion.choices[0]?.message?.content ?? "");
  } catch (err) {
    console.error("Continuity critic failed (treating as no opinion):", err);
    return [];
  }
}
