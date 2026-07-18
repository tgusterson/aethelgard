import type { Entity, SceneActor, SceneState } from "@/lib/schema";
import { actorKeys, normalizeKey } from "./scene-state";

/**
 * Post-generation checks against typed state the app already holds — roster, presence, the
 * player's own alias. This is the replacement for the self-contradiction checker that got
 * deleted: that one decomposed the GM's own prose into atomic claims and had a cheap model look
 * for conflicts among them, and one real play session produced 13 flags, 12 false positives — no
 * subject binding, no time index, no epistemic status, so characterization ("Thregar *says* his
 * staff are non-combatants" vs. narration establishing the ambushers are trained) read as a
 * contradiction. These checks are deliberately narrower and deterministic: they compare
 * text against a small set of hard facts the app already tracks, not against the GM's own prior
 * prose, so there's nothing here for the model's characterization to trip.
 */
export interface CoherenceViolation {
  rule: string;
  detail: string;
  /**
   * The exact wrong quote and the exact established fact it conflicts with, when the check that
   * found this has clean verbatim text for both sides (currently: only the critic — its own
   * grounding rule already requires it to quote both sides, see critic.ts). Deterministic checks
   * here don't set these; their violations are about a fact (a headcount, a presence flag), not a
   * quotable substitution. When present, these are what a retraction should actually be built
   * from — `detail` is a human-readable explanation, not narration-ready replacement text, and
   * confirming a flag straight from `detail` produced a retraction that read like critic
   * commentary instead of a fact (see audit-flag-store.ts's retractionFromFlag).
   */
  conflicting?: string;
  established?: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface QuoteSpan {
  start: number;
  end: number;
  content: string;
}

/** Every span of quoted dialogue, straight or curly double quotes. Used by both the alias
 *  tripwire (does the quoted span contain the player's real name) and the non-present-speaker
 *  check (is a departed/dead actor's name attributed to one of these spans). */
function findQuotedSpans(text: string): QuoteSpan[] {
  const spans: QuoteSpan[] = [];
  for (const re of [/"([^"]*)"/g, /“([^”]*)”/g]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) spans.push({ start: m.index, end: m.index + m[0].length, content: m[1] });
  }
  return spans;
}

/** Every position of a quote mark (open or close, straight or curly) — the boundary a dialogue
 *  attribution tag has to sit next to, for the non-present-speaker check. */
function findQuoteBoundaries(text: string): number[] {
  const boundaries: number[] = [];
  const re = /["“”]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) boundaries.push(m.index);
  return boundaries;
}

/**
 * The real name spoken alone in a safehouse is fine; the same words at a checkpoint are the
 * catastrophe observed live (0000-oakhaven's gate scene): the GM set up a cover identity in
 * narration, then had the companion use the player's real name in front of Imperial guards one
 * turn later. Narration outside quotes addressing the player by their real name is never a
 * violation — only quoted dialogue can out them to someone in the room. Confidants (who already
 * know) come from the `guarded` entry for the "alias" field, if the human set one — see
 * entity.ts's guardedFieldSchema. No such entry means no confidants: any present actor at all
 * makes speaking the real name aloud a violation.
 */
function checkAliasTripwire(text: string, playerEntity: Entity | undefined, presentActors: SceneActor[]): CoherenceViolation[] {
  if (!playerEntity) return [];
  const alias = String(playerEntity.fields.alias ?? "").trim();
  if (!alias) return [];

  const realNamePattern = new RegExp(`\\b${escapeRegExp(playerEntity.name)}\\b`, "i");
  const leaked = findQuotedSpans(text).some((span) => realNamePattern.test(span.content));
  if (!leaked) return [];

  const aliasGuard = playerEntity.guarded.find((g) => g.field === "alias");
  const confidantKeys = new Set((aliasGuard?.knownBy ?? []).map(normalizeKey));
  const allPresentAreConfidants = presentActors.every((actor) => actorKeys(actor).some((k) => confidantKeys.has(k)));
  if (allPresentAreConfidants) return [];

  return [
    {
      rule: "alias-tripwire",
      detail:
        `${playerEntity.name} is going by "${alias}" in front of someone present who isn't a confidant, but the ` +
        `reply has "${playerEntity.name}" spoken aloud in quoted dialogue.`,
    },
  ];
}

const HEADCOUNT_NUMBER_WORDS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
const HEADCOUNT_PERSON_NOUNS = "men|women|soldiers|guards|riders|figures|people|strangers|bandits|warriors";
const HEADCOUNT_PATTERN = new RegExp(
  `\\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|1[0-2]|[2-9])\\s+(?:${HEADCOUNT_PERSON_NOUNS})\\b`,
  "gi"
);

function headcountValue(token: string): number {
  const lower = token.toLowerCase();
  return HEADCOUNT_NUMBER_WORDS[lower] ?? Number(lower);
}

/**
 * The app counts `present` roster actors and asserts that number to the GM as a hard fact — the
 * fix for a five-man camp narrated as six four lines later, with the player's central tactical
 * decision made on the wrong number. This is the same fix, applied after the fact: a headcount
 * word in the reply that exceeds present-roster-plus-player is the reply contradicting a number
 * the app already gave it. Under-counting isn't flagged — prose legitimately narrows focus to a
 * subset of a crowd — and an untracked (empty) roster is skipped entirely, since there's no
 * baseline to compare against yet.
 */
function checkHeadcountInflation(text: string, sceneState: SceneState | undefined): CoherenceViolation[] {
  const actors = sceneState?.actors ?? [];
  if (actors.length === 0) return [];

  const presentCount = actors.filter((a) => a.presence === "present").length;
  const cap = presentCount + 1; // the player is never on the roster but is always in the scene.

  const violations: CoherenceViolation[] = [];
  const seenPhrases = new Set<string>();
  let m: RegExpExecArray | null;
  HEADCOUNT_PATTERN.lastIndex = 0;
  while ((m = HEADCOUNT_PATTERN.exec(text))) {
    const value = headcountValue(m[1]);
    if (value <= cap) continue;
    const phraseKey = m[0].toLowerCase();
    if (seenPhrases.has(phraseKey)) continue;
    seenPhrases.add(phraseKey);
    violations.push({
      rule: "headcount-inflation",
      detail:
        `The reply says "${m[0]}", but the scene roster holds exactly ${cap} ${cap === 1 ? "person" : "people"} ` +
        `in the scene (${presentCount} present besides the player).`,
    });
  }
  return violations;
}

const SPEECH_VERBS = "says|said|replies|replied|asks|asked|snaps|murmurs|mutters|calls|answers|whispers|shouts";
const SPEECH_VERB_PATTERN = new RegExp(`\\b(?:${SPEECH_VERBS})\\b`, "i");

/** How close (in characters) an actor's name has to sit to a quote mark before it's even a
 *  candidate for a dialogue attribution — wide enough to span a short tag like `,` or `Corin`. */
const QUOTE_PROXIMITY_CHARS = 40;
/** How many words of the actor's name occurrence count as "adjacent" for the speech-verb half of
 *  the check — an attribution tag is short ("Joren says,"); anything further is a different
 *  clause, which is exactly the shape that must NOT trip this (mentioning the departed inside
 *  someone ELSE's dialogue, with the real speech verb attributed several words away to them). */
const ADJACENT_WORD_COUNT = 3;

/**
 * A corpse is evidence and a departed character can come back, so both stay on the roster — but
 * neither can speak. This catches the shape of a live bug class (a tree-watcher's position
 * drifting, a dissolved character narrated as still present) applied specifically to dialogue
 * attribution: `"…," X says` or `X says, "…"` for an X whose `presence` is `departed` or `dead`.
 * Deliberately shape-based, not proximity-based — the departed being merely MENTIONED inside
 * someone else's quoted line (in others' dialogue) must never trip this, and checking for a real
 * attribution tag (name AND speech verb, close together, near the quote) is what keeps that
 * distinction instead of flagging on bare co-occurrence the way the deleted checker did.
 */
function checkNonPresentSpeaker(text: string, sceneState: SceneState | undefined): CoherenceViolation[] {
  const nonPresent = (sceneState?.actors ?? []).filter((a) => a.presence === "departed" || a.presence === "dead");
  if (nonPresent.length === 0) return [];

  const quoteBoundaries = findQuoteBoundaries(text);
  const violations: CoherenceViolation[] = [];

  for (const actor of nonPresent) {
    const namePattern = new RegExp(`\\b${escapeRegExp(actor.name)}\\b`, "gi");
    let m: RegExpExecArray | null;
    while ((m = namePattern.exec(text))) {
      const nameStart = m.index;
      const nameEnd = m.index + m[0].length;
      const nearQuote = quoteBoundaries.some(
        (qb) => Math.abs(qb - nameStart) <= QUOTE_PROXIMITY_CHARS || Math.abs(qb - nameEnd) <= QUOTE_PROXIMITY_CHARS
      );
      if (!nearQuote) continue;

      const before = text.slice(0, nameStart).trim().split(/\s+/).slice(-ADJACENT_WORD_COUNT).join(" ");
      const after = text.slice(nameEnd).trim().split(/\s+/).slice(0, ADJACENT_WORD_COUNT).join(" ");
      if (SPEECH_VERB_PATTERN.test(before) || SPEECH_VERB_PATTERN.test(after)) {
        violations.push({
          rule: "non-present-speaker",
          detail: `${actor.name} is marked "${actor.presence}" but the reply attributes a quoted line to them.`,
        });
        break; // One violation per actor is enough context for a retry to fix.
      }
    }
  }
  return violations;
}

/** The literal text forms an actor's name might appear under in prose — the actor's `name` as
 *  stored, and that name with a leading article stripped, so "the human guard" and "human guard"
 *  both match regardless of which form the roster or the reply happens to use. Mirrors the
 *  article-stripping half of `actorKeys` in scene-state.ts, but returns real text rather than
 *  `actorKeys`' normalized (lowercased, space-stripped) identity keys — those can't be dropped
 *  straight into a regex against the model's actual prose, which still has its real spacing and
 *  case. */
function nameSpellingForms(name: string): string[] {
  return [...new Set([name, name.replace(/^(the|a|an)\s+/i, "")])];
}

/** A dash, comma, or opening paren, with optional surrounding whitespace — the shapes an
 *  appositive re-description sits behind: `X — a woman`, `X, a man,`, `X (a woman)`. */
const APPOSITIVE_CONNECTOR = String.raw`\s*(?:[—–,]|\()\s*`;
const GENDERED_NOUNS = "man|woman|boy|girl";

/** he/she contradict the opposite-gendered nouns; they never contradicts anything, which is why
 *  actors recorded as "they" are excluded before this table is ever consulted. */
const PRONOUN_CONTRADICTS: Record<"he" | "she", RegExp> = {
  he: /^(?:woman|girl)$/i,
  she: /^(?:man|boy)$/i,
};

/** Builds the appositive-shape matcher for one literal name form: the name, then a connector,
 *  then an indefinite article, then an optional single adjective, then the gendered noun that
 *  decides whether this is a contradiction. The adjective is deliberately capped at one word
 *  (`{name} — a weather-lined woman` must hit; nothing wider is attempted) — this check exists to
 *  catch a narrow, specific re-introduction shape, not to parse arbitrary noun phrases. */
function appositivePattern(nameForm: string): RegExp {
  return new RegExp(
    `\\b${escapeRegExp(nameForm)}\\b${APPOSITIVE_CONNECTOR}(?:a|an)\\s+(?:[a-zA-Z-]+\\s+)?(${GENDERED_NOUNS})\\b`,
    "gi"
  );
}

/**
 * The live bug this exists for: an unnamed gate guard was established as a man ("The human taps
 * his quill. 'Well?'"), then re-introduced one reply later as "a woman, weather-lined, hand
 * resting on a spear shaft" — pronoun flipped, clipboard become a spear. The model doesn't recall
 * its own prior description of a walk-on character; it re-generates one from genre priors every
 * time it's mentioned. `SceneActor.pronouns` is the app-owned, immutable record of what was
 * actually established (see its doc in schema/scene.ts); this is the check that catches the model
 * contradicting it.
 *
 * Deliberately narrow, the same way the other three checks are (see this file's top-of-file note
 * on the deleted free-text checker's 12-of-13 false-positive rate): this only reads the exact
 * appositive shape immediately after the actor's own name — a bare pronoun anywhere in the prose,
 * or a gendered noun near the name without that shape, is explicitly out of scope. General
 * pronoun-to-referent binding is a much harder problem than this task calls for; this is a
 * tripwire for one specific, observed re-description pattern, not a grammar checker.
 */
function checkPronounReintroduction(text: string, sceneState: SceneState | undefined): CoherenceViolation[] {
  const actors = (sceneState?.actors ?? []).filter(
    (a): a is SceneActor & { pronouns: "he" | "she" } => a.pronouns === "he" || a.pronouns === "she"
  );
  if (actors.length === 0) return [];

  const violations: CoherenceViolation[] = [];
  for (const actor of actors) {
    const contradicts = PRONOUN_CONTRADICTS[actor.pronouns];
    let offendingPhrase: string | undefined;
    for (const nameForm of nameSpellingForms(actor.name)) {
      const pattern = appositivePattern(nameForm);
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(text))) {
        if (contradicts.test(m[1])) {
          offendingPhrase = m[0];
          break;
        }
      }
      if (offendingPhrase) break;
    }
    if (!offendingPhrase) continue;
    violations.push({
      rule: "pronoun-reintroduction",
      detail:
        `${actor.name} is established on the roster as "${actor.pronouns}", but the reply re-introduces ` +
        `them as "${offendingPhrase}".`,
    });
  }
  return violations;
}

/**
 * Live bug (deepseek-v4-flash via OpenRouter, observed twice on the retry path): the completion
 * degenerated into a raw chat-template control token — `<｜end▁of▁sentence｜>` — instead of ending
 * cleanly. Unlike the other checks in this file, this doesn't compare against scene state at all:
 * a leaked template token has no legitimate reading as narration, so its bare presence is the
 * violation, regardless of what surrounds it. Covers both the DeepSeek-style fullwidth-pipe form
 * and the more common ChatML style (`<|im_end|>`, `<|endoftext|>`, `<|eot_id|>`, etc.) since
 * either could turn up depending on which model/provider is configured.
 */
const LEAKED_TOKEN_PATTERN = /<[｜|][\w▁/]{1,64}[｜|]>/;

function checkLeakedTemplateTokens(text: string): CoherenceViolation[] {
  const match = LEAKED_TOKEN_PATTERN.exec(text);
  if (!match) return [];
  return [
    {
      rule: "leaked-template-token",
      detail:
        `The reply contains a raw model/template artifact ("${match[0]}") that can never be legitimate ` +
        "narration — the completion degenerated instead of producing real prose.",
    },
  ];
}

/**
 * Live bug: a reply narrated "...the Fear die that landed beside your success hums in the back of
 * your mind..." — the roll_duality tool's own mechanical vocabulary (a Hope die, a Fear die, the
 * Duality dice themselves) leaking directly into in-fiction prose. This directly violates the
 * system prompt's own instruction (see retrieval.ts's "Fear — your escalation budget": "Never
 * narrate the number itself or call it 'Fear' out loud; show it, don't state it") — but it isn't a
 * contradiction of any established fact, so the critic doesn't (and by design shouldn't) catch it:
 * its mandate is contradictions only, never style ("you are not a co-writer and not a literary
 * critic; you never comment on style, pacing, or quality" — see critic.ts's own system prompt).
 * This needs its own deterministic check. Narrow and exact-phrase, like every other check in this
 * file: "fear die", "hope die", and "duality dice" have no legitimate reading as in-fiction
 * narration — nobody in the story would ever call a moment of dread "a Fear die" — so their bare
 * presence is the violation, the same shape as checkLeakedTemplateTokens rather than a comparison
 * against scene state. The four outcome labels (success-/failure-with-hope/fear) are GM-facing
 * categorization terms with the same problem, so they're covered too.
 */
const MECHANICS_LEAK_PATTERN = /\b(?:fear|hope)\s+die\b|\bduality\s+dice\b|\b(?:success|failure)-with-(?:hope|fear)\b/i;

function checkMechanicsLeak(text: string): CoherenceViolation[] {
  const match = MECHANICS_LEAK_PATTERN.exec(text);
  if (!match) return [];
  return [
    {
      rule: "mechanics-leak",
      detail:
        `The reply says "${match[0]}" — game-mechanical vocabulary (the Duality-dice tool's own terms) ` +
        "leaking directly into in-fiction narration, which the GM is explicitly instructed never to do.",
    },
  ];
}

/**
 * Live bug: a GM turn ended properly ("She waits, but not impatiently...") and then, in the same
 * completion, kept going — writing a fabricated "Player: I hold up a single finger..." line, as if
 * continuing the transcript itself rather than stopping at the end of its own turn. The narrator's
 * whole prompt is built from a rendered "Player: X" / "GM: Y" transcript (see critic.ts's
 * buildCriticMessages and retrieval.ts's history), so the model has seen this exact shape
 * thousands of times as *input* — this is that same shape leaking into *output*, the model
 * autocompleting the next line of a transcript instead of producing narration and stopping. Same
 * failure class as checkLeakedTemplateTokens (not stopping where it should), just prose-shaped
 * instead of a raw control token — and just as narrow: nobody writes "Player:" or "GM:" as a
 * literal line-opener in real narration, so its bare presence at the start of a line is the
 * violation, not something to weigh against scene state. Left uncaught, this doesn't just read
 * oddly — extraction/scene-state synthesis takes it at face value and can write a fabricated player
 * decision into tracked state as settled fact (this exact bug did: "confirmed your readiness to
 * face Valeron" — something the real player never said).
 */
const IMPERSONATED_TURN_PATTERN = /(?:^|\n)[ \t]*(?:Player|GM):[ \t]/;

function checkImpersonatedTurn(text: string): CoherenceViolation[] {
  const match = IMPERSONATED_TURN_PATTERN.exec(text);
  if (!match) return [];
  return [
    {
      rule: "impersonated-turn",
      detail:
        `The reply contains a fabricated "${match[0].trim()}" line — the model kept generating past ` +
        "the end of its own turn and wrote what it imagines the other side of the conversation would " +
        "say, instead of stopping.",
    },
  ];
}

export function checkCoherence(
  text: string,
  input: { sceneState: SceneState | undefined; playerEntity: Entity | undefined }
): CoherenceViolation[] {
  const presentActors = (input.sceneState?.actors ?? []).filter((a) => a.presence === "present");
  return [
    ...checkAliasTripwire(text, input.playerEntity, presentActors),
    ...checkHeadcountInflation(text, input.sceneState),
    ...checkNonPresentSpeaker(text, input.sceneState),
    ...checkPronounReintroduction(text, input.sceneState),
    ...checkLeakedTemplateTokens(text),
    ...checkMechanicsLeak(text),
    ...checkImpersonatedTurn(text),
  ];
}
