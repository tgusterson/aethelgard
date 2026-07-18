import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./common";

export const extractionStatusSchema = z.enum(["pending", "complete", "failed"]);
export type ExtractionStatus = z.infer<typeof extractionStatusSchema>;

/**
 * Whether an actor can still act in the scene. Deliberately a closed enum rather than something
 * inferred from `status`: the roster's headcount is asserted to the GM as a hard number, and that
 * number is only computable if presence is structured. `status` is free prose and can say "dead"
 * or "bolted for the treeline" in a hundred different ways — none of them countable.
 *
 * Departed and dead actors stay on the roster rather than being dropped: a corpse or a known
 * absence still matters to the fiction (a body is evidence; someone who fled can come back), and
 * losing them entirely is how a scene forgets what it already established.
 */
export const scenePresenceSchema = z.enum(["present", "departed", "dead"]);
export type ScenePresence = z.infer<typeof scenePresenceSchema>;

/**
 * One actor in the scene. `where` is coarse prose, never coordinates — this exists to stop the GM
 * losing track of who is above/behind/across from whom, not to build a tactical grid (see
 * docs/scene-state-brief.md's explicit non-goals).
 */
export const sceneActorSchema = z.object({
  /** Set when the actor is tracked in canon; omitted for incidental ones. */
  entityId: idSchema.optional(),
  /** The name narration actually uses — "the watchman", "Joren", "the tree-watcher". */
  name: z.string().min(1),
  /** Countable. Only `present` actors are included in the headcount asserted to the GM. */
  presence: scenePresenceSchema.default("present"),
  /** Free prose, for colour: "asleep by the wagon", "watching the treeline", "throat opened". */
  status: z.string().min(1),
  /** Coarse position relative to the player: "twenty feet up a pine, twenty paces south-west". */
  where: z.string().default(""),
  /**
   * Set once, at first observation, and immutable after that — see `mergeByIdentity`'s
   * `immutableKeys` in scene-state.ts. This exists because the model doesn't recall its own prior
   * description of a walk-on character, it re-generates one from genre priors: live play had an
   * unnamed gate guard established as a man ("The human taps his quill. 'Well?'"), then
   * re-introduced one reply later as "a woman, weather-lined, hand resting on a spear shaft" —
   * pronoun flipped, clipboard become a spear. Omitted (never guessed) when the narration hasn't
   * made it clear yet; once set, no later patch can change it, only the human editing the file.
   */
  pronouns: z.enum(["he", "she", "they"]).optional(),
  /**
   * The other half of the same live incident: the guard didn't just change sex, the whole physical
   * read changed with it — "middle-aged man with a clipboard" became "weather-lined woman with a
   * spear" in one reply. `pronouns` alone doesn't touch that; build, age, and notable gear have no
   * closed vocabulary the way "he/she/they" does, so there's no deterministic way to *detect* a
   * contradiction here the way the coherence gate does for pronouns (see coherence-gate.ts's
   * top-of-file note on the free-text checker this codebase already tried and deleted for a
   * 12-of-13 false-positive rate — an open-vocabulary appearance check would be that checker
   * again). The fix here is prevention only: same first-observation-wins immutability as
   * `pronouns`, rendered back on the roster every turn, so there's nothing left for the model to
   * improvise. A short phrase, not a paragraph — "a weather-lined woman with a spear", not a full
   * character sheet. Omitted when the narration hasn't established anything distinctive yet.
   */
  description: z.string().optional(),
});
export type SceneActor = z.infer<typeof sceneActorSchema>;

/** A notable object whose location matters — the lockbox, the key. */
export const scenePropSchema = z.object({
  entityId: idSchema.optional(),
  name: z.string().min(1),
  where: z.string().min(1),
});
export type SceneProp = z.infer<typeof scenePropSchema>;

/**
 * A question the fiction has raised and not answered. This is a debt ledger: it exists to stop
 * the GM opening threads it has no answer for.
 */
export const sceneThreadSchema = z.object({
  id: idSchema,
  /** Phrased as the player would ask it: "who killed the man who went to piss?" */
  question: z.string().min(1),
  resolved: z.boolean().default(false),
});
export type SceneThread = z.infer<typeof sceneThreadSchema>;

/**
 * State the app owns and tells the model, rather than state the model has to re-derive from its
 * own prose every turn — see docs/scene-state-brief.md. Deterministic, maintained by extraction
 * patches and the scene-draft flow, never by the GM's own free-text generation.
 */
export const sceneStateSchema = z.object({
  /** What this scene is for. The GM calls the end_scene tool when this resolves. */
  purpose: z.string().default(""),
  /**
   * Where the scene is currently set — a short phrase ("Seraphine's townhouse, Upper City"), not a
   * paragraph. `actors`/`props` answer "who and where, relative to the scene"; this is the one
   * "where" that was never itself a tracked fact — the scene's own physical setting, left entirely
   * to the model's memory of its own prose to reconstruct every turn. Live bug this exists for: an
   * entire prior scene established a townhouse as Upper-City-adjacent (reaching it required crossing
   * a guarded gate, and "go back to Low-Town" was explicitly offered as a return trip) — then the
   * very next reply stepped straight out its door into "Low-Town... barely stirring", zero travel
   * narrated. The location silently teleported because nothing pinned it down as an explicit,
   * current fact to check against. Same fix as `SceneActor.description`: an open-vocabulary fact
   * with no deterministic way to catch a violation after it happens, so the fix is prevention —
   * re-derive it fresh every turn (see scene-state.ts), render it back every turn, leave nothing for
   * the model to reconstruct from memory of its own prior narration.
   */
  location: z.string().default(""),
  /**
   * The in-fiction time — a short phrase ("midmorning, the day after the ambush", "the same
   * night"), not a timestamp. Re-derived every turn exactly like `location`, for the same reason:
   * without a tracked anchor, whether a scene continues moments later or days later depends
   * entirely on the model correctly recalling and restating its own prior narration in
   * unstructured prose — the same failure shape `location` was built to close, just on the time
   * axis instead of the spatial one. See scene-state.ts's derivation rule and its
   * empty-falls-back-to-current ratchet in `applyDerivedSceneState`.
   */
  time: z.string().default(""),
  /**
   * The scene's current emotional/sensory register — a short phrase ("tense, quiet dread", "warm,
   * comic banter"). Softer than `location`/`time`: mood legitimately shifts scene to scene and
   * even within one, so this is an informational anchor against unmotivated whiplash, not a
   * "never contradict" guarantee the way `location` and `events` are.
   */
  tone: z.string().default(""),
  actors: z.array(sceneActorSchema).default([]),
  props: z.array(scenePropSchema).default([]),
  openThreads: z.array(sceneThreadSchema).default([]),
  /**
   * A short, ordered log of settled plot facts — one sentence each, append-only. This is the fix
   * for a bug worse than a bad headcount: live play had a prisoner's testimony flatly contradict
   * what the player had actually done two scenes earlier (the GM invented an alternate timeline
   * with total confidence, no hedging). Roster/props/threads answer "who and where"; this answers
   * "what happened" — the same kind of durable fact, the model reads it, it doesn't reconstruct it
   * from memory of its own prose.
   */
  events: z.array(z.string()).default([]),
  /**
   * The compacted tail of everything before this scene — a few sentences, rewritten from scratch at
   * every scene boundary rather than appended to. This is the app's compaction point, and it exists
   * because the recap it replaces was a lie: prior scenes were dumped verbatim into the prompt on a
   * new scene's FIRST turn and then vanished completely the moment the player replied, so a GM
   * three turns into scene 4 could not reach a single line of scenes 1-3. `recentSceneWindow`
   * never fixed that — it only ever governed which entities got full canon.
   *
   * Deliberately lossy, and safe to be lossy, because it is not where facts live: entity files hold
   * those losslessly, `events` holds this scene's beats append-only, and history holds this scene
   * verbatim. This layer carries narrative shape only — what happened and what it cost. The moment
   * it starts carrying facts it becomes the briefing document that had a town guard captain
   * reciting the player's private history back at them.
   */
  previously: z.string().default(""),
});
export type SceneState = z.infer<typeof sceneStateSchema>;

/** Frontmatter for a scene file. The body holds the transcript (see store/scene-store.ts). */
export const sceneMetaSchema = z.object({
  id: idSchema,
  index: z.number().int().min(0),
  title: z.string().min(1),
  startedAt: isoTimestampSchema,
  /** Set only once the scene is fully flushed to disk — the boundary extraction must wait for. */
  committedAt: isoTimestampSchema.optional(),
  extraction: extractionStatusSchema.default("pending"),
  // Load-bearing default: readScene/listScenes parse every existing scene file's frontmatter
  // through this schema, and none of them have a `state` key yet — without a default every
  // existing campaign would throw on load instead of just getting an empty scene state. Spelled
  // out explicitly (not `sceneStateSchema.default({})`) so every existing scene gets the real
  // fully-shaped empty state, not a bare `{}` that downstream code would need to special-case.
  state: sceneStateSchema.default({
    purpose: "",
    location: "",
    time: "",
    tone: "",
    actors: [],
    props: [],
    openThreads: [],
    events: [],
    previously: "",
  }),
});
export type SceneMeta = z.infer<typeof sceneMetaSchema>;

export const turnRoleSchema = z.enum(["gm", "player"]);
export type TurnRole = z.infer<typeof turnRoleSchema>;

export const turnSchema = z.object({
  role: turnRoleSchema,
  text: z.string().min(1),
  /**
   * True for a player message that starts with `//` or `ooc:` — the player talking to the GM,
   * not acting in-fiction. The old fix was a prompt rule ("never audit the player's lines") and
   * it failed live: an OOC complaint got read as ordinary player text, flowed into extraction, and
   * was written into canon as a world-fact. This flag is the structural fix — the turns route
   * strips the prefix and sets this before the turn ever reaches a prompt, so extraction and
   * scene-state can exclude it outright (see extraction.ts, scene-state.ts) instead of being asked
   * not to misread it.
   */
  ooc: z.boolean().default(false),
});
export type Turn = z.infer<typeof turnSchema>;

export const sceneSchema = z.object({
  meta: sceneMetaSchema,
  turns: z.array(turnSchema),
});
export type Scene = z.infer<typeof sceneSchema>;
