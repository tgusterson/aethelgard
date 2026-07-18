import {
  derivedSceneStateSchema,
  generateId,
  resolveExtractionConfig,
  type AiConfig,
  type DerivedSceneState,
  type Entity,
  type SceneActor,
  type SceneProp,
  type SceneState,
  type SceneThread,
} from "@/lib/schema";
import { listEntities, readScene, updateSceneState } from "@/lib/store";
import { createClient } from "@/lib/ai/client";
import { withCachedSystemPrefix } from "@/lib/ai/prompt-cache";
import { MAX_JSON_RESPONSE_TOKENS, stripJsonFence } from "./json-response";

const SCENE_STATE_SCHEMA_EXAMPLE = {
  location: "Seraphine's townhouse, Upper City — the kitchen",
  time: "the same evening, not long after the ambush",
  tone: "tense, quiet dread",
  actors: [
    { entityId: "faelen", name: "Faelen", presence: "present", status: "kneeling by the ward-stone", where: "three paces ahead" },
    { name: "the watchman", presence: "present", status: "awake, watching the trees", where: "on a log by the fire" },
    { name: "the elf captain", presence: "present", pronouns: "she", description: "a tall elf in ceremonial mail", status: "truth-focus lit, asking your name again", where: "blocking the gate arch" },
    { name: "Joren", presence: "departed", status: "ran north with the lockbox", where: "gone into the pines" },
    { name: "the blood-warg", presence: "dead", status: "sword through its eye socket", where: "on top of you" },
  ],
  props: [{ entityId: "mourning-blade", name: "The Mourning Blade", where: "at your belt, gone quiet and cold" }],
  openQuestions: ["who killed the man who went to piss?"],
  events: [
    "The runner took the lockbox and rode north.",
    "You broke off pursuit and found the key in the dry streambed.",
  ],
};

/**
 * Deliberately its own LLM call rather than another key on the extraction response. Bundled into
 * extraction it was the seventh task in a ~1500-word prompt and it lost, reliably: live play
 * testing had a scene whose climax dissolved two characters — one into ink-rain, one into motes on
 * the wind — and that turn's extraction applied four entity updates and no roster patch at all.
 * Comprehension wasn't the problem (it wrote a new entity file from the same text); attention was.
 *
 * These are also genuinely different jobs. Extraction reasons about canon — what's established,
 * what conflicts, what's worth remembering forever. This reasons about the room: who's in it, where
 * they're standing, whether they're still breathing. One short prompt with one job.
 *
 * ## Why full derivation, not a patch (read this before touching this file)
 *
 * This used to be a ledger: each pass read only the latest exchange and returned a patch that got
 * merged into whatever was already on disk. Every wrong patch persisted forever and re-rendered
 * into every future prompt, because nothing ever re-checked it against the source of truth. Real
 * corruption observed in play, all still on disk when found: an event logging "Kaelad" (misspelled)
 * and the same identity-reveal logged twice; an event recording the player explored a room "while
 * she was present" when she had actually left, and a LATER derived recap of the same moment saying
 * "while she was absent" — two derived records disagreeing about one fact, both still there; a
 * roster carrying the same person twice under her real name and her alias; thread lists stuffed
 * with echoed ids. Patches also only ever saw two turns of context, so a pass could easily miss
 * something a whole-scene read would have caught.
 *
 * The constraint that justified patching in the first place — context scarcity — doesn't actually
 * exist in this app: the largest turn ever measured is ~24k tokens against a 1M-token window. So:
 * derive, don't patch. Every run reads the ENTIRE scene transcript (see `buildSceneStateContext`)
 * and reports the complete current state, not a delta. State becomes a disposable cache of the
 * transcript — a wrong derivation lives exactly one turn, because the next run recomputes from the
 * primary record (the transcript) instead of inheriting the error. The transcript is the only
 * ledger; `SceneState` on disk is just the last thing a full read of it produced.
 */
export interface SceneStateContext {
  systemPrompt: string;
  playerKeys: Set<string>;
}

/** Both "sir-barthan" (an entity id the model borrowed from the manifest) and "Sir Barthan" (the
 *  display name it was asked for) have to collapse to one key, or alternating mentions of the same
 *  person fork into two roster entries — which is what once put the same knight in two rooms at
 *  once. Entity ids are lowercase-kebab derived from the name by convention, so stripping
 *  non-alphanumerics is enough to make both forms meet. */
export function normalizeKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Every form one actor might be keyed under — its entity id, its display name, and its display
 * name with a leading article stripped — so any overlap identifies them as the same person.
 *
 * A single key doesn't work, and the article is the reason. Live play produced an entity whose id
 * is "ink-phantom" but whose narration name is "the ink-phantom": one roster entry carried the id
 * and the other didn't, so keying on `entityId || name` gave "inkphantom" and "theinkphantom", and
 * the same creature was listed twice — once alive at the summit, once dissolved into rain.
 */
export function actorKeys(actor: { entityId?: string; name: string }): string[] {
  const keys = [normalizeKey(actor.name), normalizeKey(actor.name.replace(/^(the|a|an)\s+/i, ""))];
  if (actor.entityId) keys.push(normalizeKey(actor.entityId));
  return [...new Set(keys.filter(Boolean))];
}

/**
 * Folds `incoming` into `existing`, treating two records as the same subject when they share any
 * key. Rebuilt from scratch rather than appended to, so duplicates already written to disk collapse
 * too — a scene with a forked roster repairs itself on the next turn instead of carrying it
 * forever.
 *
 * `immutableKeys` names fields that must never be overwritten by a later mention once the app has
 * recorded a value for them — the compute-side guarantee behind `SceneActor.pronouns` (see its doc
 * in schema/scene.ts). Everything else stays later-wins. Defaults to empty so callers merging props
 * (which have no such fields) get the exact behavior they had before this existed.
 */
function mergeByIdentity<T extends { entityId?: string; name: string }>(
  existing: T[],
  incoming: T[],
  immutableKeys: (keyof T)[] = []
): T[] {
  const merged: T[] = [];
  const indexByKey = new Map<string, number>();

  for (const record of [...existing, ...incoming]) {
    const hit = actorKeys(record)
      .map((k) => indexByKey.get(k))
      .find((i) => i !== undefined);

    if (hit === undefined) {
      const index = merged.length;
      merged.push(record);
      for (const key of actorKeys(record)) indexByKey.set(key, index);
    } else {
      // Later wins, but merged — a re-stated record is an update, and an `entityId` established by
      // an earlier mention shouldn't be lost just because this one omitted it. The one exception:
      // an immutable field already set on the record we're merging into is carried forward onto
      // the incoming record BEFORE the spread, so the incoming value (whatever it is, even if the
      // model proposed a contradicting one) never gets a turn to win.
      const incomingRecord = { ...record };
      for (const key of immutableKeys) {
        if (merged[hit][key] !== undefined) incomingRecord[key] = merged[hit][key];
      }
      merged[hit] = { ...merged[hit], ...incomingRecord };
      // The merged record may have just gained an entityId or a new spelling; index those too so a
      // third mention under either form still finds it.
      for (const key of actorKeys(merged[hit])) if (!indexByKey.has(key)) indexByKey.set(key, hit);
    }
  }
  return merged;
}

/** Normalized keys for every entity flagged as the player's own character — both its id and its
 *  display name, since the model may echo back either form. */
export function playerKeysFor(entities: Entity[]): Set<string> {
  const keys = new Set<string>();
  for (const entity of entities.filter((e) => e.isPlayer)) {
    for (const key of actorKeys({ entityId: entity.id, name: entity.name })) keys.add(key);
  }
  return keys;
}

export async function buildSceneStateContext(
  campaignId: string,
  sceneId: string
): Promise<SceneStateContext | undefined> {
  const scene = await readScene(campaignId, sceneId);
  if (!scene) return undefined;
  // Nothing narrated yet — nothing to derive from. (Unlike the old two-turn window, there's no
  // "gmIndex" to locate anymore; the whole transcript is read below, so the only gate needed here
  // is "has this scene said anything at all".)
  if (!scene.turns.some((t) => t.role === "gm")) return undefined;

  // OOC turns (see schema/scene.ts's Turn.ooc) are excluded outright, the same as extraction.ts —
  // an out-of-character line is the player talking to the GM, not a report of who's in the room.
  // Everything else goes in, not just the latest exchange: this pass now reads the FULL transcript
  // every time (see the module doc above) rather than the last two turns, which is what let a
  // whole scene's worth of context the old patch model could never see actually get used.
  const relevantTurns = scene.turns.filter((t) => !t.ooc);
  const turnText = relevantTurns.map((t) => `${t.role === "gm" ? "GM" : "Player"}: ${t.text}`).join("\n\n");

  const entities = await listEntities(campaignId);
  const state = scene.meta.state;

  const lines: string[] = [
    "You maintain the scene-state record for a persistent-memory solo RPG engine. This is " +
      "bookkeeping, not criticism: read the ENTIRE transcript of this scene below, start to finish, " +
      "and report the complete current state of the scene AS OF RIGHT NOW — not what changed, the " +
      "whole picture. You never judge whether the writing is good, or whether it contradicts " +
      "itself — only what it currently says is true. This runs in the background; the player never " +
      "sees your output.",
    "",
    "This is a full re-derivation, not a patch: your answer REPLACES whatever the app currently has " +
      "stored, in full. You are deliberately not shown what you (or an earlier pass) answered " +
      "before — reasoning from your own prior answer instead of the transcript is exactly how a " +
      "one-time mistake becomes permanent, so there is nothing to agree or disagree with here, only " +
      "the transcript to read.",
    "",
    "Respond with ONLY a JSON object matching this exact shape, no prose, no markdown fences:",
    JSON.stringify(SCENE_STATE_SCHEMA_EXAMPLE, null, 2),
    "",
    "Rules:",
    "- The roster is EVERYONE who has physically been in the scene at any point in the transcript, " +
      "not just the recurring cast — present, departed, or dead all belong. If a person speaks, " +
      "acts, or is described anywhere in the transcript, they go on it — the gate guard who asks " +
      "your name, the barkeep, the scribe behind the desk, the three men around a fire. It does not " +
      "matter that they are incidental, unnamed, or never mentioned again: name them by what the " +
      "narration calls them (\"the human guard\", \"the elf captain\") and include them.",
    "  This is the single most consequential thing on this form, because the roster is not advisory " +
      "— its headcount is stated to the GM as a hard fact, in the words \"this list is complete, " +
      "there are exactly N people in this scene besides you\". An actor you leave off is not merely " +
      "untracked: the GM is being told they do not exist. Live bug: a scene where the player was " +
      "interrogated at a gate by two guards had a roster listing only his companion, so the prompt " +
      "asserted \"exactly 1 person in this scene besides you\" — and with nothing to anchor them, the " +
      "GM reinvented one guard's gender, build and weapon from scratch on the next turn.",
    "- `presence` is exactly one of \"present\" (in the room right now and able to act), \"departed\" " +
      "(left, fled, walked out at some point and hasn't returned — alive but not here now), or " +
      "\"dead\". This is the most important field on this form. It is COUNTED: the roster's headcount " +
      "is stated to the GM as a hard number, and only `present` actors are counted. Judge it as of " +
      "the END of the transcript, not the moment an actor was first introduced — someone who arrived " +
      "mid-scene and was later killed or driven off is `dead`/`departed` here, not `present`. Prose " +
      "in `status` is not enough — an actor whose status reads \"dissolved into rain\" is still " +
      "counted as standing in the room unless `presence` says otherwise.",
    "- Dead and departed actors STAY on the roster with their current `presence` — a corpse is " +
      "evidence, and someone who fled can come back. Never drop an actor from the list just because " +
      "they're no longer present; report their current presence instead.",
    "- An actor's `name` is what the narration itself calls them — \"the watchman\", \"Mara\". It is " +
      "NOT the entity id: never write \"thregar-iron-thumb\" in `name` just because you can see that " +
      "id on the manifest. When the actor IS a manifest entity, set `entityId` to its id as well, " +
      "and use one consistent `name` for them even if the transcript calls them several things — one " +
      "person under two spellings is how a roster ends up listing them twice, in two places at once.",
    "- Set `pronouns` (\"he\", \"she\", or \"they\") on an actor when the transcript makes it " +
      "unambiguous anywhere in the scene — a name that signals it, a pronoun the narration already " +
      "used for them, \"the woman\", \"the old man\". If the transcript never makes it clear, omit " +
      "the field entirely — never guess.",
    "- Set `description` the same way: one short phrase, not a paragraph, capturing a distinctive " +
      "physical read — build, age, notable gear: \"a weather-lined woman with a spear\", \"a " +
      "heavyset man with a ledger\". Leave it unset if the transcript never gives this actor a " +
      "distinctive physical description.",
    "- Never list the player's own character (marked PLAYER CHARACTER on the manifest). This is a " +
      "list of who is present *besides* the player.",
    "- `props` are notable objects whose location matters to the fiction, as of now. Set `entityId` " +
      "only when the prop IS that manifest entity — a container holding something is not the thing " +
      "it holds, and a vessel holding a character is not that character.",
    "- `openQuestions` are questions the fiction has raised anywhere in the transcript and not yet " +
      "answered anywhere in it, phrased as the player would ask them. A question the transcript " +
      "later answers is not open — leave it off entirely; you are reporting what's CURRENTLY " +
      "unanswered, not a history of everything ever asked.",
    "- `events` are the settled, durable plot facts of the ENTIRE scene so far, in the order they " +
      "happened — the complete record of what actually happened, not just the most recent moment. " +
      "One clear sentence each, in your own words, focused on the concrete and durable: who did " +
      "what, who took or found what, who left with what. Be sparing — this is the short list of " +
      "facts a much later scene would still need to get right, not a beat-by-beat recap. Never log " +
      "the same fact twice under different wording.",
    "- `location` is where the scene is set AS OF THE END of the transcript — a short phrase " +
      "(\"Seraphine's townhouse, Upper City\", \"the North-Gate muster yard\"), not a paragraph. " +
      "Judge it the same way as `presence`: the current physical setting, not where the scene " +
      "started if travel happened along the way. If the scene moved somewhere mid-transcript (a " +
      "door opened onto a street, a carriage ride ended somewhere new), report the DESTINATION, and " +
      "if the transcript itself establishes anything about how the two places relate (one is inside " +
      "a gated district, one requires travel to reach from the other), carry that relationship into " +
      "the phrase rather than dropping it. Leave it empty only if the transcript genuinely never " +
      "establishes where the scene is.",
    "- `time` is the in-fiction time AS OF THE END of the transcript — a short phrase (\"midmorning, " +
      "the day after the ambush\", \"the same night, an hour on\"), not a clock reading. Same rule as " +
      "`location`: report where things stand NOW, relative to whatever the transcript itself " +
      "establishes (a stated time skip, a night passing, \"come dawn\"), not a history of every time " +
      "reference in the scene. Leave it empty only if the transcript genuinely gives no anchor at " +
      "all — don't invent a specific hour that was never implied.",
    "- `tone` is the scene's current emotional/sensory register AS OF THE END of the transcript — a " +
      "short phrase (\"tense, quiet dread\", \"warm, comic banter\", \"grim and exhausted\"). This is " +
      "softer than the other fields: report your honest read of where the scene's mood actually " +
      "stands right now, not a permanent label for the whole scene — it's fine and expected for this " +
      "to change between one derivation and the next as the fiction itself shifts.",
  ];

  if (entities.length > 0) {
    lines.push("", "## Entity manifest (id — name)");
    for (const entity of entities) {
      lines.push(`- ${entity.id} — ${entity.name}${entity.isPlayer ? " [PLAYER CHARACTER — never list]" : ""}`);
    }
  }

  // Reference only, and framed that way explicitly — this is compacted history from BEFORE this
  // scene, not part of what this pass is deriving. This scene's own state must come entirely from
  // the transcript below; `previously` is never derived and never touched by the reducer (see
  // `applyDerivedSceneState`).
  if (state.previously) {
    lines.push(
      "",
      "## Previously — before this scene (reference only; do not derive this scene's state from " +
        "this section, only from the transcript below)",
      state.previously
    );
  }

  // Deliberately NOT shown: the actors/props/threads/events currently stored for this scene. That
  // omission is the fix, not an oversight — showing a pass its own prior answer (or an earlier
  // pass's) is exactly the feedback loop that let one bad derivation launder itself into "confirmed"
  // by never being re-checked against the transcript. See the module doc above.
  lines.push("", "## Full scene transcript", turnText);

  return { systemPrompt: lines.join("\n"), playerKeys: playerKeysFor(entities) };
}

/**
 * Shape of a generated thread id (see `generateId`). Observed live in scene 0000-oakhaven: the
 * scene-state model echoed the current thread list back through `openThreads` instead of leaving
 * it untouched, and the old merge appended the echo blindly — so the roster ended up carrying
 * threads whose `question` was literally an id (`kaeled-silence`, `thread-1784113222938-dnuo1q`).
 * Anything shaped like a generated id is not a question a player would ask; it is a bookkeeping
 * artifact and never belongs in the list.
 */
const THREAD_ID_SHAPE = /^thread-\d+-[a-z0-9]+$/i;

/**
 * Drops corrupted or duplicate entries from an existing thread list. Called on every merge (not
 * just when a patch is present) so a scene that already has garbage on disk repairs itself on the
 * next state update rather than carrying it forever — the same self-healing `mergeByIdentity`
 * already does for the roster. An entry is corrupted if its `question` is itself an id (either
 * id-shaped, or literally equal to another thread's id — the same echo bug, caught two ways).
 * Duplicates are collapsed by normalized question, keeping the first occurrence: the same real
 * question logged three times under three generated ids is one thread, not three.
 */
function healThreads(threads: SceneThread[]): SceneThread[] {
  const ids = new Set(threads.map((t) => t.id));
  const seenQuestionKeys = new Set<string>();
  const healed: SceneThread[] = [];
  for (const thread of threads) {
    if (THREAD_ID_SHAPE.test(thread.question) || ids.has(thread.question)) continue;
    const key = normalizeKey(thread.question);
    if (seenQuestionKeys.has(key)) continue;
    seenQuestionKeys.add(key);
    healed.push(thread);
  }
  return healed;
}

/**
 * The derivation's actor list, self-deduped and ratcheted against `current` — see
 * `applyDerivedSceneState`'s doc for the two ratchets applied here (pronoun/description
 * immutability, entityId enrichment). The derived list is otherwise authoritative: an actor in
 * `current` that the derivation genuinely omits is dropped, not carried forward — that's the
 * "replace, don't patch" contract, and it's the reason a corrected re-derivation actually corrects
 * something instead of the old entry lingering forever alongside it.
 */
function ratchetActors(current: SceneActor[], derivedActors: SceneActor[], playerKeys: ReadonlySet<string>): SceneActor[] {
  // Self-dedupe first — a long single-pass read of a whole transcript can still describe the same
  // walk-on twice under slightly different spellings within one response; immutableKeys here means
  // the FIRST mention within this derivation wins on pronouns/description, same tiebreak rule as
  // everywhere else in this file, not just against `current`.
  const deduped = mergeByIdentity<SceneActor>([], derivedActors, ["pronouns", "description"]);

  const currentByKey = new Map<string, SceneActor>();
  for (const actor of current) {
    for (const key of actorKeys(actor)) if (!currentByKey.has(key)) currentByKey.set(key, actor);
  }

  return deduped
    .filter((actor) => !actorKeys(actor).some((key) => playerKeys.has(key)))
    .map((actor) => {
      const match = actorKeys(actor)
        .map((key) => currentByKey.get(key))
        .find((a) => a !== undefined);
      if (!match) return actor;

      // Ratchet: once `current` has a value, it wins over whatever this derivation proposed — see
      // the module doc and SceneActor.pronouns/description in schema/scene.ts for the live bug (a
      // gate guard's sex and build both flipped between replies) this exists to prevent.
      // Re-deriving from the transcript doesn't remove the risk: the transcript itself now
      // contains the model's own earlier contradictory prose, so a fresh read could reasonably
      // "see" either version. Locking the first observation is what keeps that ambiguity from ever
      // being allowed to flip a settled fact.
      const pronouns = match.pronouns ?? actor.pronouns;
      const description = match.description ?? actor.description;
      // Enrichment, not a ratchet — the opposite direction on purpose: the derivation's own
      // entityId wins when it named one, and only falls back to `current`'s when the derivation
      // omitted it, so a manifest link established earlier is never silently lost just because one
      // re-derivation happened not to mention the id.
      const entityId = actor.entityId ?? match.entityId;

      // Built with conditional spreads, not `{ ...actor, pronouns, description, entityId }` — an
      // object-literal assignment sets the key even when the value is `undefined` (present-but-
      // undefined, not absent), and unlike `JSON.stringify`, the YAML writer this scene state is
      // eventually persisted through throws on exactly that shape. `sceneActorSchema`'s optional
      // fields are meant to be genuinely ABSENT when unset, the same as every actor that never goes
      // through this ratchet at all.
      return {
        ...actor,
        ...(pronouns !== undefined ? { pronouns } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(entityId !== undefined ? { entityId } : {}),
      };
    });
}

/** Same entityId-enrichment half as `ratchetActors`, without the pronoun/description ratchet —
 *  props have no immutable fields of their own. */
function ratchetProps(current: SceneProp[], derivedProps: SceneProp[]): SceneProp[] {
  const deduped = mergeByIdentity<SceneProp>([], derivedProps);
  const currentByKey = new Map<string, SceneProp>();
  for (const prop of current) {
    for (const key of actorKeys(prop)) if (!currentByKey.has(key)) currentByKey.set(key, prop);
  }
  return deduped.map((prop) => {
    if (prop.entityId) return prop;
    const match = actorKeys(prop)
      .map((key) => currentByKey.get(key))
      .find((p) => p !== undefined);
    return match?.entityId ? { ...prop, entityId: match.entityId } : prop;
  });
}

/**
 * Words that carry no identity in a question — the interrogative scaffolding ("what is the true
 * nature of…") that nearly every derived question shares. Stripped before similarity comparison,
 * because with them included, "what is the true nature of the herald" and "what is the true
 * nature of the winter" score as near-identical on scaffolding alone while being about entirely
 * different things.
 */
const QUESTION_STOPWORDS = new Set([
  "a", "an", "and", "about", "are", "as", "at", "be", "by", "can", "did", "do", "does", "for",
  "from", "he", "her", "his", "how", "i", "in", "is", "it", "its", "of", "on", "or", "she", "that",
  "the", "their", "there", "they", "this", "to", "was", "were", "what", "when", "where", "which",
  "who", "why", "will", "with", "you", "your",
]);

function questionTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, "")
      .split(/\s+/)
      .filter((word) => word.length > 0 && !QUESTION_STOPWORDS.has(word))
  );
}

/** Jaccard similarity over content words. */
function questionSimilarity(a: string, b: string): number {
  const tokensA = questionTokens(a);
  const tokensB = questionTokens(b);
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let intersection = 0;
  for (const token of tokensA) if (tokensB.has(token)) intersection += 1;
  return intersection / (tokensA.size + tokensB.size - intersection);
}

/**
 * How much content-word overlap makes a derived question "the same question" as an existing
 * thread. Calibrated against the live churn it exists to stop (valerius, scene-0000: twenty
 * resolved threads, four of them paraphrases of "what is the true nature of the herald" under
 * different wordings, because each derivation rephrases and an exact-text match treats every
 * rephrasing as a brand-new question). At 0.6: "…the herald?" vs "…the herald identified as
 * Vael?" merges ({true, nature, herald} against +{identified, vael} = 3/5), while a
 * subject swap — "…the herald?" vs "…the winter?" — stays distinct (2/4 = 0.5).
 */
const QUESTION_MATCH_THRESHOLD = 0.6;

/**
 * Thread id stability + resolution by omission — this replaces the old `resolveThreads` mechanism
 * entirely. There's no separate "mark this id resolved" proposal anymore: a previously-open
 * question that this derivation's `openQuestions` no longer includes has been answered or
 * abandoned by the fiction, so it flips to resolved automatically. A question that IS still open
 * keeps the id of any existing thread with the same normalized text — or, failing that, of the
 * most similar existing thread above QUESTION_MATCH_THRESHOLD (unresolved threads preferred, so a
 * paraphrase continues the live thread rather than resurrecting a settled one) — rather than
 * getting a new id every single pass.
 */
function ratchetThreads(current: SceneThread[], derivedQuestions: string[]): SceneThread[] {
  const existingIds = new Set(current.map((t) => t.id));

  // Same corruption shape the old patch model could produce — an id echoed straight back, or a
  // string shaped like a generated id — filtered before matching begins. Then self-deduped by
  // normalized text, first occurrence wins, same rule as everywhere else in this file.
  const seenQuestionKeys = new Set<string>();
  const cleanQuestions: string[] = [];
  for (const question of derivedQuestions) {
    if (existingIds.has(question) || THREAD_ID_SHAPE.test(question)) continue;
    const key = normalizeKey(question);
    if (seenQuestionKeys.has(key)) continue;
    seenQuestionKeys.add(key);
    cleanQuestions.push(question);
  }

  const matchedThreadIds = new Set<string>();
  // Listed first, deliberately: if a question was previously resolved and the transcript has since
  // re-raised the identical question, this re-opens it under its ORIGINAL id here, and `healThreads`
  // below (which dedupes by normalized question text, keeping the first occurrence) drops the
  // stale already-resolved duplicate that `current` still carries for the same text.
  // Unresolved threads are preferred match targets over resolved ones, so a paraphrase continues
  // the live thread instead of resurrecting a settled one; each existing thread can be claimed by
  // at most one derived question (without that guard, two paraphrases matching the same thread
  // would mint two entries under one id).
  const candidates = [...current.filter((t) => !t.resolved), ...current.filter((t) => t.resolved)];
  const reopened: SceneThread[] = cleanQuestions.map((question) => {
    const key = normalizeKey(question);
    const existingMatch =
      candidates.find((t) => !matchedThreadIds.has(t.id) && normalizeKey(t.question) === key) ??
      candidates.find(
        (t) => !matchedThreadIds.has(t.id) && questionSimilarity(t.question, question) >= QUESTION_MATCH_THRESHOLD
      );
    if (existingMatch) {
      matchedThreadIds.add(existingMatch.id);
      return { id: existingMatch.id, question, resolved: false };
    }
    return { id: generateId("thread"), question, resolved: false };
  });

  // Every thread that was unresolved and wasn't re-asserted by this derivation has been answered
  // or abandoned by the fiction.
  const nowResolved: SceneThread[] = current
    .filter((t) => !t.resolved && !matchedThreadIds.has(t.id))
    .map((t) => ({ ...t, resolved: true }));

  // Already-resolved threads carry forward untouched — historical record, not something this
  // derivation is reporting on (unless re-opened above, in which case `healThreads` keeps only the
  // reopened copy).
  const alreadyResolved = current.filter((t) => t.resolved);

  return healThreads([...reopened, ...nowResolved, ...alreadyResolved]);
}

/**
 * Applies a full re-derivation to the scene's current state — see the module doc above for why
 * this replaced the old patch-based `applySceneStatePatch`. Pure, so it's testable without the
 * store. `derived` is authoritative for everything it reports; `current` only ever contributes via
 * the four deterministic ratchets below (`ratchetActors`, `ratchetProps`, `ratchetThreads`, and the
 * player-drop immediately below), never by surviving wholesale the way an old patch's untouched
 * fields used to.
 *
 * `playerKeys` are dropped unconditionally, same as before: the roster renders to the GM as "who
 * is here *besides you*", so the player's own character never belongs on it. Enforced here from
 * the store's own `isPlayer` flag rather than asked of the model.
 */
export function applyDerivedSceneState(
  current: SceneState,
  derived: DerivedSceneState,
  playerKeys: ReadonlySet<string>
): Pick<SceneState, "actors" | "props" | "openThreads" | "events" | "location" | "time" | "tone"> {
  const actors = ratchetActors(current.actors, derived.actors, playerKeys);
  const props = ratchetProps(current.props, derived.props);
  const openThreads = ratchetThreads(current.openThreads, derived.openQuestions);

  // Self-dedupe only — no append, no id-echo filtering (that was a thread-list-specific bug; an
  // event is just a sentence, there's no id shape for it to echo). THE point of this whole pivot:
  // `events` is the derivation's complete, freshly-read list, full stop — not `current.events`
  // with `derived.events` appended onto it. A previously-stored wrong event (the misspelled
  // "Kaelad", the duplicate identity-reveal, the "while she was present"/"while she was absent"
  // pair that disagreed with each other) simply isn't in a correct re-derivation's output, and
  // because nothing carries `current.events` forward, it's gone — not appended to, replaced.
  const seenEventKeys = new Set<string>();
  const events: string[] = [];
  for (const event of derived.events) {
    const key = normalizeKey(event);
    if (seenEventKeys.has(key)) continue;
    seenEventKeys.add(key);
    events.push(event);
  }

  // The one field here that ISN'T a clean full-replace: unlike `events` (safe to fully replace —
  // a wrong past fact should just vanish), an empty `location` from a single derivation pass is far
  // more likely to mean "the transcript didn't make it obvious this turn" than "the scene has no
  // location" — and blanking an already-established location every time the model is merely unsure
  // would silently throw away the one anchor this field exists to provide. So: take the fresh
  // derivation whenever it says something, and only fall back to what was already known when it
  // doesn't.
  const location = derived.location.trim() || current.location;
  // Same fallback, same reasoning, for the time axis — an empty `time` far more often means "this
  // pass found no fresh anchor" than "no time has passed."
  const time = derived.time.trim() || current.time;
  // `tone` gets the same empty-falls-back-to-current treatment for consistency, though it's lower
  // stakes than location/time: a blank read here is far more likely to just mean the pass didn't
  // have a strong opinion this turn than that the scene's mood was ever truly toneless.
  const tone = derived.tone.trim() || current.tone;

  return { actors, props, openThreads, events, location, time, tone };
}

/**
 * Fire-and-forget from the turn route, alongside runExtraction. Never throws back into the caller.
 * Applied directly rather than gated behind a human-confirm flag — unlike a contradiction or a
 * retraction this is comprehension (who's here, where things are), the same class of read as
 * extraction's entity updates, never a judgment call about whether the prose is coherent.
 */
export async function runSceneStateUpdate(campaignId: string, sceneId: string, aiConfig: AiConfig): Promise<void> {
  try {
    const context = await buildSceneStateContext(campaignId, sceneId);
    if (!context) return;

    const config = resolveExtractionConfig(aiConfig);
    const client = createClient(config);

    const completion = await client.chat.completions.create({
      model: config.model,
      response_format: { type: "json_object" },
    max_tokens: MAX_JSON_RESPONSE_TOKENS,
      messages: withCachedSystemPrefix(
        [
          { role: "system", content: context.systemPrompt },
          { role: "user", content: "Produce the JSON now." },
        ],
        config
      ),
    });

    const raw = completion.choices[0]?.message?.content ?? "";
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stripJsonFence(raw));
    } catch {
      console.error("Scene state: model did not return valid JSON:", raw);
      return;
    }

    const parsed = derivedSceneStateSchema.safeParse(parsedJson);
    if (!parsed.success) {
      console.error("Scene state: malformed derivation:", parsed.error.issues[0]?.message);
      return;
    }

    // Always written, unconditionally — unlike the old patch model there's no "empty patch, skip
    // the write" case to check for: a full derivation IS the current state, not a delta, so even
    // one that happens to match what's already on disk is still the correct, freshly-confirmed
    // answer, not a no-op to short-circuit around. Merged against whatever is on disk at write
    // time, not against state captured before the LLM call — see updateSceneState's note on why
    // the reducer has to run inside the lock.
    await updateSceneState(campaignId, sceneId, (current) =>
      applyDerivedSceneState(current, parsed.data, context.playerKeys)
    );
  } catch (err) {
    console.error("Scene state update failed:", err);
  }
}
