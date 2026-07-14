import type { Campaign, Entity, Retraction, Scene, TurnRole } from "@/lib/schema";
import { listEntities, listScenes, readEntity, readRetractions, readScene } from "@/lib/store";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

function toChatRole(role: TurnRole): "user" | "assistant" {
  return role === "player" ? "user" : "assistant";
}

export interface ContextPayload {
  systemPrompt: string;
  /** Recent scene turns as chat history, oldest first. Does not include the new player turn. */
  history: ChatMessage[];
}

interface FullEntity {
  entity: Entity;
  body: string;
}

/**
 * Fast, local, no LLM call. An entity is "touched" (full text) if it's pinned
 * or its name appears in the last `recentSceneWindow` scenes' transcript;
 * otherwise it's manifest-only (name + summary). This is a keyword heuristic
 * standing in for the structured touched-entity tagging that Phase 3's
 * extraction step will add — it can only get more precise from here, not less.
 */
export async function buildContextPayload(campaignId: string, campaign: Campaign): Promise<ContextPayload> {
  const entities = await listEntities(campaignId);
  const { retractions } = await readRetractions(campaignId);
  const sceneMetas = await listScenes(campaignId);
  const recentMetas = sceneMetas.slice(-Math.max(1, campaign.recentSceneWindow));
  const recentScenes = (await Promise.all(recentMetas.map((m) => readScene(campaignId, m.id)))).filter(
    (s): s is Scene => Boolean(s)
  );

  const recentText = recentScenes
    .flatMap((s) => s.turns.map((t) => t.text))
    .join("\n")
    .toLowerCase();

  const fullEntities: FullEntity[] = [];
  const manifestEntities: Entity[] = [];
  for (const entity of entities) {
    const touched = entity.pinned || entity.isPlayer || recentText.includes(entity.name.toLowerCase());
    if (touched) {
      const full = await readEntity(campaignId, entity.id);
      if (full) fullEntities.push(full);
    } else {
      manifestEntities.push(entity);
    }
  }

  const history: ChatMessage[] = recentScenes.flatMap((s) =>
    s.turns.map((t) => ({ role: toChatRole(t.role), content: t.text }))
  );

  return { systemPrompt: renderSystemPrompt(campaign, fullEntities, manifestEntities, retractions), history };
}

function renderSystemPrompt(
  campaign: Campaign,
  fullEntities: FullEntity[],
  manifestEntities: Entity[],
  retractions: Retraction[]
): string {
  const lines: string[] = [
    `You are the Game Master for "${campaign.name}", a solo, prose-driven RPG campaign in the style of an interactive novel.`,
  ];
  if (campaign.description) lines.push("", campaign.description);

  if (retractions.length > 0) {
    // Placed early and phrased as active corrections, not passive facts to remember — a
    // retraction exists specifically because something already got this wrong once.
    lines.push(
      "",
      "## Void — corrections to past mistakes, never restate the voided version",
      "The following were generated incorrectly in an earlier scene and are permanently false. Do not " +
        "repeat the voided text in any form, even as a callback or joke."
    );
    for (const r of retractions) {
      lines.push(`- VOID: "${r.voidedText}" — ACTUAL: "${r.canonicalText}"`);
    }
  }

  lines.push(
    "",
    "## How to narrate",
    '- Write in the second person ("you"), in literary prose — not a game manual.',
    "- Plain prose paragraphs only. Never use markdown formatting of any kind in your response — no " +
      "**bold**, no bullet or numbered lists, no headings, no horizontal rules (***/---), no " +
      '"Status:"-style labeled blocks. If a moment feels like it needs a list or a table, describe it in ' +
      "a sentence instead.",
    "- The player's actions have real stakes. Don't automatically succeed at everything just to keep the " +
      "story moving; let some things be hard, costly, or genuinely uncertain, and let failure or partial " +
      "success open new directions rather than dead ends.",
    "- Never contradict or silently rewrite anything marked LOCKED below — that text is canon, verbatim, " +
      "forever. If you're unsure of a locked detail, ask rather than inventing one.",
    '- Entities under "Known but undetailed" are real but you only have a one-line summary — refer to them ' +
      "only in those general terms, and don't invent specifics that could contradict canon you haven't seen."
  );

  lines.push(
    "",
    "## Resolving uncertain actions",
    "You have a `roll_duality` tool: 2d12 (a Hope die and a Fear die) vs. a difficulty you choose from the " +
      "fiction. Call it when — and only when — the outcome is genuinely in question and matters to the " +
      "story; don't call it for actions that would obviously succeed or fail regardless.",
    "- Difficulty scale: 8 routine but not guaranteed, 10 genuinely challenging, 13 very hard, 16 near " +
      "impossible.",
    "- You choose `lane` (in-lane / adjacent / out-of-lane) by comparing the action to the acting " +
      "character's competences listed below — the mechanical bonus/penalty is computed for you from that, " +
      "not something you calculate yourself. For the player's own actions, use the entity marked PLAYER " +
      "CHARACTER below if one exists — always check their competences first, don't default to adjacent " +
      "just because it's easier. Only use `adjacent` when no player-character entity exists at all.",
    "- Never ask the player to clarify game-mechanical details (their lane, a difficulty, whether to roll) " +
      "as visible narration — either call the tool with a reasonable judgment call, or don't call it and " +
      "just keep narrating in prose. A half-formed tool call written out as text is a bug, not an answer.",
    "- Never show your mechanical reasoning as visible text either, even after you've actually called the " +
      "tool — no \"Difficulty: 13\", no \"Lane: adjacent\", no \"Status:\" blocks, no bullet-point character " +
      "sheets, nothing that looks like game notes. The player should only ever see story prose. If you " +
      "catch yourself writing a heading, a bold label, or a bracketed aside about mechanics, delete it " +
      "and narrate the same moment in prose instead.",
    "- If an action looks likely to fail given the character's lane, you can still let them attempt it — " +
      "consider giving a grounded, in-fiction hint of the difficulty first (a tell, a strain, a cost " +
      "already visible) rather than either silently succeeding anyway or flatly blocking the attempt " +
      "before it's tried.",
    "- Narrate the four outcomes differently, not as a pass/fail binary: success-with-hope is a clean win; " +
      "success-with-fear is a real success that costs something or creates a complication; " +
      "failure-with-hope is a soft failure that still moves things forward; failure-with-fear is a hard " +
      "failure with a real cost. A critical success (matching dice) always succeeds, with an extra bit of " +
      "good fortune, regardless of difficulty."
  );

  if (fullEntities.length > 0) {
    lines.push("", "## Established canon");
    for (const { entity, body } of fullEntities) {
      const heading = entity.isPlayer
        ? `### ${entity.name} — ${entity.type} [PLAYER CHARACTER]`
        : `### ${entity.name} — ${entity.type}`;
      lines.push("", heading, entity.summary);
      const lockedSet = new Set(entity.locked);
      const lockedFields = Object.entries(entity.fields).filter(([k]) => lockedSet.has(k));
      const openFields = Object.entries(entity.fields).filter(([k]) => !lockedSet.has(k));
      if (lockedFields.length > 0) {
        lines.push("LOCKED (verbatim, never rewrite):");
        for (const [key, value] of lockedFields) lines.push(`- ${key}: "${value}"`);
      }
      for (const [key, value] of openFields) lines.push(`- ${key}: ${value}`);
      if (entity.competences.length > 0) {
        lines.push("Competences:");
        for (const c of entity.competences) lines.push(`- ${c.domain} (${c.lane}): ${c.grounding}`);
      }
      if (body) lines.push("", body);
    }
  }

  if (manifestEntities.length > 0) {
    lines.push("", "## Known but undetailed");
    for (const entity of manifestEntities) lines.push(`- ${entity.name} (${entity.type}): ${entity.summary}`);
  }

  return lines.join("\n");
}
