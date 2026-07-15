import {
  generateId,
  resolveExtractionConfig,
  sceneStatePatchSchema,
  type AiConfig,
  type Entity,
  type SceneActor,
  type SceneProp,
  type SceneState,
  type SceneStatePatch,
  type SceneThread,
} from "@/lib/schema";
import { listEntities, readScene, updateSceneState } from "@/lib/store";
import { createClient } from "@/lib/ai/client";
import { MAX_JSON_RESPONSE_TOKENS, stripJsonFence } from "./json-response";

const SCENE_STATE_SCHEMA_EXAMPLE = {
  upsertActors: [
    { entityId: "faelen", name: "Faelen", presence: "present", status: "kneeling by the ward-stone", where: "three paces ahead" },
    { name: "the watchman", presence: "present", status: "awake, watching the trees", where: "on a log by the fire" },
    { name: "Joren", presence: "departed", status: "ran north with the lockbox", where: "gone into the pines" },
    { name: "the blood-warg", presence: "dead", status: "sword through its eye socket", where: "on top of you" },
  ],
  removeActors: [],
  upsertProps: [{ entityId: "mourning-blade", name: "The Mourning Blade", where: "at your belt, gone quiet and cold" }],
  openThreads: ["who killed the man who went to piss?"],
  resolveThreads: ["thread-1784096998040-492vse"],
  events: ["The runner took the lockbox and rode north; you broke off pursuit and found the key in the dry streambed."],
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
function actorKeys(actor: { entityId?: string; name: string }): string[] {
  const keys = [normalizeKey(actor.name), normalizeKey(actor.name.replace(/^(the|a|an)\s+/i, ""))];
  if (actor.entityId) keys.push(normalizeKey(actor.entityId));
  return [...new Set(keys.filter(Boolean))];
}

/**
 * Folds `incoming` into `existing`, treating two records as the same subject when they share any
 * key. Rebuilt from scratch rather than appended to, so duplicates already written to disk collapse
 * too — a scene with a forked roster repairs itself on the next turn instead of carrying it
 * forever.
 */
function mergeByIdentity<T extends { entityId?: string; name: string }>(existing: T[], incoming: T[]): T[] {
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
      // an earlier mention shouldn't be lost just because this one omitted it.
      merged[hit] = { ...merged[hit], ...record };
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

  const lastGmOffset = [...scene.turns].reverse().findIndex((t) => t.role === "gm");
  if (lastGmOffset === -1) return undefined;
  const gmIndex = scene.turns.length - 1 - lastGmOffset;
  const relevantTurns = scene.turns.slice(Math.max(0, gmIndex - 1), gmIndex + 1);
  const turnText = relevantTurns.map((t) => `${t.role === "gm" ? "GM" : "Player"}: ${t.text}`).join("\n\n");

  const entities = await listEntities(campaignId);
  const state = scene.meta.state;

  const lines: string[] = [
    "You maintain the scene-state record for a persistent-memory solo RPG engine. This is " +
      "bookkeeping, not criticism: read the latest exchange and report what changed about who is " +
      "in the room, where things are, and which questions the fiction opened or answered. You never " +
      "judge whether the writing is good, or whether it contradicts itself — only what it says " +
      "happened. This runs in the background; the player never sees your output.",
    "",
    "Respond with ONLY a JSON object matching this exact shape, no prose, no markdown fences:",
    JSON.stringify(SCENE_STATE_SCHEMA_EXAMPLE, null, 2),
    "",
    "Rules:",
    "- Everything here is a patch against the current state shown below. Report only what CHANGED " +
      "in this exchange. Every field empty is a normal, common result — most exchanges move nobody.",
    "- `presence` is exactly one of \"present\" (in the room and able to act), \"departed\" (left, " +
      "fled, walked out — alive but not here), or \"dead\". This is the most important field on this " +
      "form. It is COUNTED: the roster's headcount is stated to the GM as a hard number, and only " +
      "`present` actors are counted. If anyone died, left, fled, dissolved, was unmade, or otherwise " +
      "stopped being in the room during this exchange, you MUST upsert them with their new " +
      "`presence`. Prose in `status` is not enough — an actor whose status reads \"dissolved into " +
      "rain\" is still counted as standing in the room unless `presence` says otherwise.",
    "- Dead and departed actors STAY on the roster with their updated `presence` — a corpse is " +
      "evidence, and someone who fled can come back. `removeActors` is only for an entry that was a " +
      "mistake and never belonged in the scene at all.",
    "- An actor's `name` is what the narration itself calls them — \"the watchman\", \"Mara\". It is " +
      "NOT the entity id: never write \"thregar-iron-thumb\" in `name` just because you can see that " +
      "id on the manifest. When the actor IS a manifest entity, set `entityId` to its id as well, " +
      "and keep using the same `name` for them every turn — one person under two spellings is how a " +
      "roster ends up listing them twice, in two places at once.",
    "- Never list the player's own character (marked PLAYER CHARACTER on the manifest). This is a " +
      "list of who is present *besides* the player.",
    "- `upsertProps` tracks objects whose location matters to the fiction. Set `entityId` only when " +
      "the prop IS that manifest entity — a container holding something is not the thing it holds, " +
      "and a vessel holding a character is not that character.",
    "- `openThreads` is new unanswered questions this exchange raised, phrased as the player would " +
      "ask them. `resolveThreads` is the ids (shown below) of existing threads this exchange " +
      "actually answered.",
    "- `events` is new settled plot facts this exchange established — the record of what actually " +
      "happened, so later replies never have to reconstruct it from memory and can't contradict it. " +
      "One clear sentence each, in your own words, focused on the concrete and durable: who did " +
      "what, who took or found what, who left with what. Be sparing — this is a short list of the " +
      "facts a much later scene would still need to get right, not a beat-by-beat recap of the " +
      "exchange. Most exchanges add zero or one event; a long list is a sign you're logging color, " +
      "not fact. Never log something already covered by an existing event below.",
  ];

  if (entities.length > 0) {
    lines.push("", "## Entity manifest (id — name)");
    for (const entity of entities) {
      lines.push(`- ${entity.id} — ${entity.name}${entity.isPlayer ? " [PLAYER CHARACTER — never list]" : ""}`);
    }
  }

  lines.push("", "## Current scene state (before this exchange)");
  if (state.actors.length > 0) {
    lines.push("Roster (name — presence — status — where):");
    for (const actor of state.actors) {
      lines.push(`- ${actor.name} — ${actor.presence} — ${actor.status} — ${actor.where}`);
    }
  } else {
    lines.push("Roster: (empty)");
  }
  if (state.props.length > 0) {
    lines.push("Props:");
    for (const prop of state.props) lines.push(`- ${prop.name} — ${prop.where}`);
  }
  const unresolved = state.openThreads.filter((t) => !t.resolved);
  if (unresolved.length > 0) {
    lines.push("Open threads:");
    for (const thread of unresolved) lines.push(`- [id: ${thread.id}] ${thread.question}`);
  }
  if (state.events.length > 0) {
    lines.push("Established events (do not repeat or contradict any of these):");
    for (const event of state.events) lines.push(`- ${event}`);
  }

  lines.push("", "## Latest exchange", turnText);

  return { systemPrompt: lines.join("\n"), playerKeys: playerKeysFor(entities) };
}

/**
 * Merges a proposed patch into the scene's current state. Actors and props are keyed by entity id
 * (falling back to a normalized name) so one person can't appear twice under two spellings;
 * `resolveThreads` marks matching ids resolved in place; each new `openThreads` question becomes a
 * fresh thread with a generated id. Pure, so the merge is testable without the store.
 *
 * `playerKeys` are dropped unconditionally: the roster renders to the GM as "who is here *besides
 * you*", so the player's own character never belongs on it. Enforced here from the store's own
 * `isPlayer` flag rather than asked of the model — it's a fact the app already knows, and the whole
 * point of scene state is to stop re-deriving those from prose.
 */
export function applySceneStatePatch(
  current: SceneState,
  patch: SceneStatePatch,
  playerKeys: ReadonlySet<string>
): Pick<SceneState, "actors" | "props" | "openThreads" | "events"> {
  const removeKeys = new Set(patch.removeActors.flatMap((name) => actorKeys({ name })));
  const actors = mergeByIdentity<SceneActor>(current.actors, patch.upsertActors).filter(
    (actor) => !actorKeys(actor).some((key) => removeKeys.has(key) || playerKeys.has(key))
  );

  const props = mergeByIdentity<SceneProp>(current.props, patch.upsertProps);

  const resolveSet = new Set(patch.resolveThreads);
  const openThreads: SceneThread[] = current.openThreads.map((t) =>
    resolveSet.has(t.id) ? { ...t, resolved: true } : t
  );
  for (const question of patch.openThreads) {
    openThreads.push({ id: generateId("thread"), question, resolved: false });
  }

  // Append-only, no identity merge — an event is a settled fact, never an update to an earlier
  // one. A duplicate proposal (the model re-logging something already on the list) is deliberately
  // not de-duplicated here: exact-string matching would miss most real duplicates anyway, and the
  // prompt rule against re-logging an existing event, plus the events already shown in context,
  // does the actual work of keeping this list short.
  const events = [...current.events, ...patch.events];

  return { actors, props, openThreads, events };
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
      messages: [
        { role: "system", content: context.systemPrompt },
        { role: "user", content: "Produce the JSON now." },
      ],
    });

    const raw = completion.choices[0]?.message?.content ?? "";
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stripJsonFence(raw));
    } catch {
      console.error("Scene state: model did not return valid JSON:", raw);
      return;
    }

    const parsed = sceneStatePatchSchema.safeParse(parsedJson);
    if (!parsed.success) {
      console.error("Scene state: malformed patch:", parsed.error.issues[0]?.message);
      return;
    }

    const patch = parsed.data;
    const hasChanges =
      patch.upsertActors.length > 0 ||
      patch.removeActors.length > 0 ||
      patch.upsertProps.length > 0 ||
      patch.openThreads.length > 0 ||
      patch.resolveThreads.length > 0 ||
      patch.events.length > 0;
    if (!hasChanges) return;

    // Merged against whatever is on disk at write time, not against state captured before the LLM
    // call — see updateSceneState's note on why the reducer has to run inside the lock.
    await updateSceneState(campaignId, sceneId, (current) =>
      applySceneStatePatch(current, patch, context.playerKeys)
    );
  } catch (err) {
    console.error("Scene state update failed:", err);
  }
}
