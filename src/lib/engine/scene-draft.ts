import {
  sceneActorSchema,
  scenePropSchema,
  sceneStateSchema,
  sceneThreadSchema,
  resolveExtractionConfig,
  type AiConfig,
  type Campaign,
  type DraftEntityProposal,
  type SceneState,
} from "@/lib/schema";
import { listEntities, readScene } from "@/lib/store";
import { createClient } from "@/lib/ai/client";
import { withCachedSystemPrefix } from "@/lib/ai/prompt-cache";
import { normalizeKey, playerKeysFor } from "./scene-state";
import { MAX_JSON_RESPONSE_TOKENS, extractValidItems, stripJsonFence } from "./json-response";

const SCENE_DRAFT_SCHEMA_EXAMPLE = {
  purpose: "Scout the bandit camp from cover and find an opening to take the lockbox back.",
  actors: [
    { entityId: "captain-vane", name: "Captain Vane", status: "pacing his office, impatient", where: "his office" },
    { name: "the watchman", status: "awake, half-watching the treeline", where: "on a log by the fire" },
  ],
  props: [{ name: "the lockbox", where: "beside the fire, in plain sight" }],
  openThreads: [
    { id: "who-took-the-drivers", question: "Who actually took the drivers, and why?", resolved: false },
  ],
  previously:
    "Thregar hired you to recover a lockbox taken from his caravan. You found the ambush site and lost " +
    "the box to a runner on a fresh horse, killed a blood-warg that nearly killed you, and bought your " +
    "way past the survivors by swearing you saw nothing — they promised to find you if that stops being " +
    "true. A deliberately-placed iron key was the only thing you carried out.",
};

interface PriorScene {
  /** The whole transcript, not a tail — this is the compaction pass, so it has to read everything
   *  it's compacting. The old four-turn window meant a scene's opening beats were never summarised
   *  at all: whatever happened before the last two exchanges simply left the campaign. */
  transcript: string;
  /** What that scene had already compacted from everything before IT. Feeding this back in is what
   *  makes the summary roll rather than only ever describing the most recent scene. */
  previously: string;
  /** The scene's own append-only beat log — already one sentence per beat, so it's the highest-
   *  signal input here and the least likely to have drifted. */
  events: string[];
  /** What the ending scene was FOR (SceneState.purpose) — without this, the compaction model has
   *  to infer whether the scene's purpose was achieved, failed, or abandoned purely from the raw
   *  transcript, never actually being told what that purpose was in the first place. Empty string
   *  (never undefined) for a scene that never had one set, so the prompt-builder's truthiness check
   *  below just skips the section rather than needing its own presence check. */
  purpose: string;
}

async function readPriorScene(campaignId: string, priorSceneId: string): Promise<PriorScene | undefined> {
  const scene = await readScene(campaignId, priorSceneId);
  if (!scene || scene.turns.length === 0) return undefined;
  return {
    transcript: scene.turns.map((t) => `${t.role === "gm" ? "GM" : "Player"}: ${t.text}`).join("\n\n"),
    previously: scene.meta.state.previously,
    events: scene.meta.state.events,
    purpose: scene.meta.state.purpose,
  };
}

async function entityManifest(campaignId: string): Promise<string> {
  const entities = await listEntities(campaignId);
  if (entities.length === 0) return "(no entities yet)";
  const lines: string[] = [];
  for (const entity of entities) {
    lines.push(`- ${entity.id} — ${entity.name} (${entity.type}): ${entity.summary}`);
  }
  return lines.join("\n");
}

function buildScenePrompt(
  campaignName: string,
  campaignDescription: string,
  prior: PriorScene | undefined,
  manifest: string,
  instruction?: string
): string {
  const lines: string[] = [
    "You are drafting the opening state for the next scene of a persistent-memory solo RPG " +
      `campaign, "${campaignName}". A human reviews and edits everything you propose before the ` +
      "scene begins — nothing here is shown to the player or used in play until accepted.",
    "",
    "This state exists so the game master doesn't have to re-derive who's present and where things " +
      "are from its own prose every turn — that re-derivation is exactly what caused real bugs in " +
      "play (a headcount that drifted from five people to seven over a scene, a tree-watcher whose " +
      "distance from the player changed three times). Your job is to propose a small, concrete, " +
      "internally-consistent starting roster for the scene about to begin — not to write prose.",
    "",
    "Produce:",
    "- `purpose`: one sentence — what this scene is for, from the player's side. This becomes the " +
      "condition the GM checks to decide when the scene should end, so make it concrete and " +
      "resolvable, not open-ended atmosphere.",
    "- `actors`: everyone present as the scene opens, each with `name` (whatever narration would " +
      "call them), `status` (what they're doing right now), and `where` (coarse position relative " +
      "to the player — never coordinates, just prose like \"twenty paces north, by the fire\"). Set " +
      "`entityId` only when the actor is a real, already-known entity from the manifest below — " +
      "leave it unset for a new, incidental character you're inventing for this scene. Keep this " +
      "list small and concrete; don't pad it with people who have no reason to be here.",
    "- `props`: only objects whose location actually matters to the scene (something to find, take, " +
      "or use) — not general scenery.",
    "- `openThreads`: unresolved questions the fiction has already raised that this scene could " +
      "plausibly speak to, each with a short kebab-case `id` and `resolved: false`. Leave this empty " +
      "if nothing unresolved is actually relevant yet — don't invent mystery for its own sake.",
    "- `previously`: the compaction. Rewrite — do not append to — a short recap of everything that " +
      "has happened up to now, in at most six sentences, second person, past tense. Its inputs are " +
      "the previous recap, the settled beats, and the transcript below; its output replaces the " +
      "previous recap entirely, and the transcript it summarises will NOT be readable again. That is " +
      "the whole job: after this, the only memory of that scene is what you write here.",
    "  Two rules make it survivable. FIRST — carry narrative shape, not facts. What was decided, " +
      "attempted, lost, learned, promised, or broken; what it cost and who is angry about it. Do NOT " +
      "list inventory, stats, names of things, or where objects are: those live in entity files and " +
      "scene state, they are tracked losslessly there, and duplicating them here only creates a " +
      "second copy to drift from. SECOND — keep who witnessed what. Write \"you and Avena agreed the " +
      "cover at the treeline, with nobody else present\" rather than \"the cover name is Corin\". A " +
      "recap stripped of who was in the room becomes a briefing document every character in the " +
      "world can read, and the observed result of that is a guard captain reciting the player's " +
      "private history back at them.",
    "",
    "Respond with ONLY a JSON object matching this exact shape, no prose, no markdown fences:",
    JSON.stringify(SCENE_DRAFT_SCHEMA_EXAMPLE, null, 2),
    "",
    "## Known entities",
    manifest,
  ];

  if (prior) {
    if (prior.previously) {
      lines.push("", "## The recap as it stood BEFORE the scene below", prior.previously);
    }
    if (prior.purpose) {
      lines.push(
        "",
        "## What the scene that just ended was FOR",
        prior.purpose,
        "Use this to judge how the scene actually landed — decisively achieved, failed, abandoned, or " +
          "left genuinely open — and fold that resolution into `previously` as narrative shape, the same " +
          "way you would any other settled or unsettled beat."
      );
    }
    if (prior.events.length > 0) {
      lines.push("", "## Settled beats of the scene below (highest-signal input — start here)");
      for (const event of prior.events) lines.push(`- ${event}`);
    }
    lines.push(
      "",
      "## The scene that just ended, in full",
      prior.transcript,
      "",
      "Open this new scene's state grounded in exactly where that left off — don't contradict it, " +
        "and don't quietly drop a person or thread it just raised. Then fold all of the above into " +
        "one rewritten `previously`."
    );
  } else {
    lines.push(
      "",
      "This is the very first scene of the campaign — there is no prior scene to continue from. " +
        `Ground the opening state in the campaign's own premise: ${campaignDescription || "(none given)"}`
    );
  }

  if (instruction) {
    lines.push("", "## The author's specific instruction for this draft", instruction);
  }

  return lines.join("\n");
}

export interface SceneDraftResult {
  draft: SceneState;
  skipped: string[];
}

/**
 * The actual call, shared by both callers below — everything about "how do we draft a scene's
 * opening state" lives here once. What differs between a scene boundary and a brand-new campaign
 * is only where the manifest, prior-scene tail, and player keys come from (the store, vs. a draft
 * that hasn't been persisted yet), which each caller resolves before handing off.
 */
async function generateSceneDraftFromContext(
  aiConfig: AiConfig,
  campaignName: string,
  campaignDescription: string,
  manifest: string,
  prior: PriorScene | undefined,
  playerKeys: ReadonlySet<string>,
  instruction?: string
): Promise<{ ok: true; result: SceneDraftResult } | { ok: false; error: string }> {
  const config = resolveExtractionConfig(aiConfig);
  const client = createClient(config);

  const completion = await client.chat.completions.create({
    model: config.model,
    response_format: { type: "json_object" },
    max_tokens: MAX_JSON_RESPONSE_TOKENS,
    messages: withCachedSystemPrefix(
      [
        { role: "system", content: buildScenePrompt(campaignName, campaignDescription, prior, manifest, instruction) },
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
    return { ok: false, error: `Model did not return valid JSON: ${raw}` };
  }

  const container = typeof parsedJson === "object" && parsedJson !== null ? (parsedJson as Record<string, unknown>) : {};
  const skipped: string[] = [];
  // Same server-side exclusion the scene-state pass applies (see applyDerivedSceneState): the roster
  // renders as "who is here besides you", so the player never belongs on it. Enforced here too
  // because this path doesn't go through that merge — a drafted scene was opening with Sir Barthan
  // listed among the people the player was told they'd find in the room.
  const actors = extractValidItems(container, "actors", sceneActorSchema, skipped).filter(
    (actor) => !playerKeys.has(normalizeKey(actor.entityId || actor.name)) && !playerKeys.has(normalizeKey(actor.name))
  );

  const draft = sceneStateSchema.parse({
    purpose: typeof container.purpose === "string" ? container.purpose : "",
    actors,
    props: extractValidItems(container, "props", scenePropSchema, skipped),
    openThreads: extractValidItems(container, "openThreads", sceneThreadSchema, skipped),
    // `events` is deliberately NOT carried across: it's this scene's append-only beat log, and the
    // whole point of the boundary is that those beats get folded into `previously` and the raw log
    // starts empty again. Carrying it would make the log grow campaign-long — the appendToBody bug
    // with extra steps.
    previously: typeof container.previously === "string" ? container.previously : "",
  });

  return { ok: true, result: { draft, skipped } };
}

/**
 * Proposes the next scene's opening state (purpose/actors/props/openThreads) via the
 * extraction-tier model, given the prior scene's tail and the entity manifest. Never touches
 * storage — the caller persists only after a human accepts, same "propose, human confirms"
 * pattern as campaign-draft.ts, just exercised at the scene boundary instead of campaign creation.
 */
export async function generateSceneDraft(
  aiConfig: AiConfig,
  campaignId: string,
  campaign: Campaign,
  priorSceneId?: string,
  instruction?: string
): Promise<{ ok: true; result: SceneDraftResult } | { ok: false; error: string }> {
  const [prior, manifest, entities] = await Promise.all([
    priorSceneId ? readPriorScene(campaignId, priorSceneId) : Promise.resolve(undefined),
    entityManifest(campaignId),
    listEntities(campaignId),
  ]);

  return generateSceneDraftFromContext(
    aiConfig,
    campaign.name,
    campaign.description,
    manifest,
    prior,
    playerKeysFor(entities),
    instruction
  );
}

/**
 * Proposes an opening state for a brand-new campaign's very first scene, at campaign-creation
 * time rather than reactively after `end_scene` — a fresh campaign otherwise starts with empty
 * scene state, meaning the GM's very first beat is generated exactly as ungrounded as the bug
 * this whole mechanism exists to fix. Takes the campaign draft's proposed entities directly,
 * since nothing has been persisted yet at review time — there is no store to read from.
 */
export async function generateOpeningSceneDraft(
  aiConfig: AiConfig,
  campaignName: string,
  campaignDescription: string,
  draftEntities: DraftEntityProposal[],
  instruction?: string
): Promise<{ ok: true; result: SceneDraftResult } | { ok: false; error: string }> {
  const manifest =
    draftEntities.length === 0
      ? "(no entities yet)"
      : draftEntities.map((e) => `- ${e.id} — ${e.name} (${e.type}): ${e.summary}`).join("\n");
  const playerKeys = new Set(
    draftEntities.filter((e) => e.isPlayer).flatMap((e) => [normalizeKey(e.id), normalizeKey(e.name)])
  );

  return generateSceneDraftFromContext(
    aiConfig,
    campaignName,
    campaignDescription,
    manifest,
    undefined,
    playerKeys,
    instruction
  );
}
