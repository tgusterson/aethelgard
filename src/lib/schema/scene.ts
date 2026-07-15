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
  state: sceneStateSchema.default({ purpose: "", actors: [], props: [], openThreads: [], events: [], previously: "" }),
});
export type SceneMeta = z.infer<typeof sceneMetaSchema>;

export const turnRoleSchema = z.enum(["gm", "player"]);
export type TurnRole = z.infer<typeof turnRoleSchema>;

export const turnSchema = z.object({
  role: turnRoleSchema,
  text: z.string().min(1),
});
export type Turn = z.infer<typeof turnSchema>;

export const sceneSchema = z.object({
  meta: sceneMetaSchema,
  turns: z.array(turnSchema),
});
export type Scene = z.infer<typeof sceneSchema>;
