import type { Campaign, Entity, FearState, RelationshipEntry, Retraction, Scene, SceneActor, SceneState, TurnRole } from "@/lib/schema";
import {
  listEntities,
  listScenes,
  readEntity,
  readFear,
  readHiddenSecrets,
  readRelationshipLog,
  readRetractions,
  readScene,
} from "@/lib/store";
import { actorKeys, normalizeKey } from "./scene-state";
import { wrapOocText } from "./ooc";

/** A countdown that hit zero with nobody told — an authored payoff (see hidden-secret.ts's
 *  `effectOnZero`) that would otherwise sit in the file forever, unfired. */
interface PendingPayoff {
  entityName: string;
  effectOnZero: string;
}

/** How many of an entity's most recent relationship-log entries to show — a running history is
 *  meant to stay short and current, not become a second transcript; see the render note below. */
const RECENT_RELATIONSHIP_ENTRIES = 6;

/**
 * How many of the most recent retractions to render — unlike relationship-log entries (narrative
 * color, safe to lose), a dropped retraction risks the exact hallucination it corrected recurring,
 * since the correction is the only thing stopping the model from reaching for it again. Set well
 * above the relationship-log cap for that reason: the cost of keeping one too many is a few dozen
 * tokens, the cost of dropping one too many is a repeat of a bug a human already had to catch once.
 * The full ledger is never touched — this only bounds what's rendered into the prompt, the same
 * way RECENT_RELATIONSHIP_ENTRIES bounds rendering without deleting history (see retraction-store.ts).
 */
const RECENT_RETRACTIONS = 20;

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

// Matches entity field keys that describe what a character is currently carrying/wearing/wielding
// — e.g. "current_gear", "weapon", "equipment", "armour" — so those specific facts can carry an
// extra, localized anti-hallucination reminder. See usage below for why this needs to be stronger
// than the general rule.
const GEAR_FIELD_PATTERN = /gear|weapon|equip|armou?r/i;

/**
 * Normalized keys of every present actor on the active scene's roster, computed the same way the
 * roster itself is deduplicated — an entity id, a display name, and that name with its article
 * stripped, so "avena" and "the ink-phantom" both resolve the same way they do on the roster. Only
 * `present` actors count: a guarded fact's confidant leaving the room doesn't retroactively unguard
 * it, but it does mean they're no longer here to have heard it said, which is the whole point.
 */
export function presentActorKeysFor(sceneState: SceneState | undefined): Set<string> {
  return new Set(
    (sceneState?.actors ?? [])
      .filter((a) => a.presence === "present")
      .flatMap((a) => actorKeys(a))
  );
}

/**
 * Whether a field on `entity` should render to the narrator. A fact the narrator must not reveal
 * is a fact the narrator does not see — the same mechanism that already works for hidden secrets,
 * applied to entity fields. Unguarded fields (no matching entry in `entity.guarded`) always
 * render, same as before this existed. A guarded field renders only if at least one of its
 * `knownBy` entries matches a present roster actor; an empty `knownBy`, or an empty/absent roster,
 * means it never renders — narrator-blind until the player edits the file, which is intended, not
 * an edge case to fix (see entity.ts's guardedFieldSchema doc for why the annotate-and-ask-nicely
 * version of this failed: the model complied by inventing off-screen provenance instead).
 */
export function isFieldVisible(entity: Entity, fieldKey: string, presentActorKeys: ReadonlySet<string>): boolean {
  const guard = entity.guarded.find((g) => g.field === fieldKey);
  if (!guard) return true;
  return guard.knownBy.some((knower) => presentActorKeys.has(normalizeKey(knower)));
}

/**
 * `" (he)"`, `" (a weather-lined woman with a spear)"`, `" (he — a weather-lined woman with a
 * spear)"`, or `""` — whichever of `pronouns`/`description` the roster has actually recorded for
 * this actor (see both fields' docs on SceneActor in schema/scene.ts). Rendered right on the
 * roster line that already asserts everything else the model isn't allowed to re-derive
 * (headcount, status, position); an attribute set once and never shown again is one the model has
 * to reinvent from genre priors on the very next mention — the live incident this whole mechanism
 * exists to prevent was exactly that, on both fields at once ("middle-aged man with a clipboard"
 * became "weather-lined woman with a spear" in one reply).
 */
function identityNote(actor: SceneActor): string {
  const parts = [actor.pronouns, actor.description].filter((p): p is string => Boolean(p));
  return parts.length > 0 ? ` (${parts.join(" — ")})` : "";
}

function toChatRole(role: TurnRole): "user" | "assistant" {
  return role === "player" ? "user" : "assistant";
}

export interface ContextPayload {
  systemPrompt: string;
  /** Recent scene turns as chat history, oldest first. Does not include the new player turn. */
  history: ChatMessage[];
  /**
   * The scene's tactical picture — roster/headcount, absent list, props, open threads, and (when
   * a cover identity is active) the COVER IDENTITY block — rendered separately from `systemPrompt`
   * so the caller can place it at the very end of the request, immediately before generation.
   * Recency beats primacy: this used to sit mid-system-prompt, thousands of tokens before
   * generation actually started. Empty string when there's nothing tactical to say (e.g. a scene
   * that hasn't been through the draft flow yet).
   */
  tacticalBlock: string;
}

interface FullEntity {
  entity: Entity;
  body: string;
  /** Most recent relationship-log entries, oldest first — see RECENT_RELATIONSHIP_ENTRIES. */
  recentHistory: RelationshipEntry[];
}

/** Non-empty only when the active scene has no turns yet — tells renderSystemPrompt to have the
 *  model open the scene instead of waiting for a player message. */
export interface SceneOpening {
  /** Prior scenes' dialogue, for the model's own context — undefined if this is the very first scene. */
  recap?: string;
  /** True if entities with real backstory (pinned lore, a player character, etc.) already exist —
   *  a campaign can have zero prior in-app scenes and still have substantial established history
   *  (e.g. imported backstory in a pinned entity), which is not the same as "nothing has happened
   *  yet." */
  hasEstablishedCanon: boolean;
}

/**
 * Fast, local, no LLM call. An entity is "touched" (full text) if it's pinned
 * or its name appears in the recency window's transcript; otherwise it's
 * manifest-only (name + summary). This is a keyword heuristic standing in for
 * the structured touched-entity tagging that Phase 3's extraction step will
 * add — it can only get more precise from here, not less.
 *
 * `currentMessage`, if given, is folded into the touched-entity check only (so an entity named in
 * the player's brand-new message gets full context for the reply that addresses it) — it is never
 * added to `history` itself. The caller is responsible for appending the actual new message as the
 * trailing chat message; doing it here would double it up, since by the time this runs the scene
 * file may or may not already include it depending on call order.
 */
export async function buildContextPayload(
  campaignId: string,
  campaign: Campaign,
  sceneId: string,
  currentMessage?: string
): Promise<ContextPayload> {
  const entities = await listEntities(campaignId);
  const { retractions: allRetractions } = await readRetractions(campaignId);
  const retractions = allRetractions.slice(-RECENT_RETRACTIONS);
  const fear = await readFear(campaignId);
  const sceneMetas = await listScenes(campaignId);

  const activeScene = await readScene(campaignId, sceneId);
  const activeIndex = activeScene?.meta.index ?? sceneMetas.find((m) => m.id === sceneId)?.index ?? 0;

  // Scoped to scenes at or before the active scene's position in the timeline, not global
  // creation order — resuming an older scene must see its own recent history, and must not have
  // scenes created later (chronologically "in the future" relative to where the player actually
  // is) silently bleed into what counts as "recent."
  const windowMetas = sceneMetas
    .filter((m) => m.index <= activeIndex)
    .slice(-Math.max(1, campaign.recentSceneWindow));
  const windowScenes = (await Promise.all(windowMetas.map((m) => readScene(campaignId, m.id)))).filter(
    (s): s is Scene => Boolean(s)
  );

  const recentText = (
    windowScenes.flatMap((s) => s.turns.map((t) => t.text)).join("\n") +
    (currentMessage ? `\n${currentMessage}` : "")
  ).toLowerCase();

  const fullEntities: FullEntity[] = [];
  const manifestEntities: Entity[] = [];
  for (const entity of entities) {
    const touched = entity.pinned || entity.isPlayer || recentText.includes(entity.name.toLowerCase());
    if (touched) {
      const full = await readEntity(campaignId, entity.id);
      if (full) {
        const { entries } = await readRelationshipLog(campaignId, entity.id);
        fullEntities.push({ ...full, recentHistory: entries.slice(-RECENT_RELATIONSHIP_ENTRIES) });
      }
    } else {
      manifestEntities.push(entity);
    }
  }

  // Checked across every entity, not just touched ones — a countdown reaching zero is urgent by
  // definition and must not wait for its entity to happen to be mentioned again this turn. Cheap:
  // local file reads, no LLM cost, and hobby-scale entity counts.
  const pendingPayoffs: PendingPayoff[] = [];
  for (const entity of entities) {
    const { secrets } = await readHiddenSecrets(campaignId, entity.id);
    for (const secret of secrets) {
      if (secret.countdown?.triggered && !secret.countdown.deliveredAt) {
        pendingPayoffs.push({ entityName: entity.name, effectOnZero: secret.countdown.effectOnZero });
      }
    }
  }

  // A scene is one continuous conversation — its chat history is its own turns only. Cross-scene
  // continuity for a brand-new scene is handled via the recap below, not by splicing other
  // scenes' turns into the message history (which would blur where "now" actually is for the
  // model — see the scene-resume bug this replaced).
  //
  // An OOC turn (see schema/scene.ts's Turn.ooc) is wrapped rather than shown as ordinary player
  // text — the model still sees it (an entity named OOC is a good reason to load its canon, and
  // the player may be referring to something the GM needs to answer), but it must never read it as
  // an in-fiction action to narrate.
  const history: ChatMessage[] = (activeScene?.turns ?? []).map((t) => ({
    role: toChatRole(t.role),
    content: t.ooc ? wrapOocText(t.text) : t.text,
  }));

  let sceneOpening: SceneOpening | undefined;
  if (history.length === 0) {
    const priorScenes = windowScenes.filter((s) => s.meta.index < activeIndex && s.turns.length > 0);
    const recap =
      priorScenes.length > 0
        ? priorScenes
            .flatMap((s) => s.turns)
            .map((t) => `${t.role === "gm" ? "GM" : "Player"}: ${t.text}`)
            .join("\n\n")
        : undefined;
    sceneOpening = { recap, hasEstablishedCanon: fullEntities.length > 0 };
  }

  // A static rule sitting among a dozen others is easy to drift past over a long session —
  // concrete, personalized feedback about what the model itself just did is a much harder signal
  // to ignore than an abstract instruction. Only the immediately preceding GM turn counts: what
  // matters is whether the model is about to repeat its own most recent behavior, not a running
  // average.
  const lastGmTurn = [...(activeScene?.turns ?? [])].reverse().find((t) => t.role === "gm");
  const lastGmWordCount = lastGmTurn ? lastGmTurn.text.trim().split(/\s+/).length : undefined;

  const { systemPrompt, tacticalBlock } = renderSystemPrompt(
    campaign,
    fullEntities,
    manifestEntities,
    retractions,
    fear,
    sceneOpening,
    lastGmWordCount,
    activeScene?.meta.state,
    pendingPayoffs
  );

  return { systemPrompt, tacticalBlock, history };
}

function renderSystemPrompt(
  campaign: Campaign,
  fullEntities: FullEntity[],
  manifestEntities: Entity[],
  retractions: Retraction[],
  fear: FearState,
  sceneOpening?: SceneOpening,
  lastGmWordCount?: number,
  sceneState?: SceneState,
  pendingPayoffs: PendingPayoff[] = []
): { systemPrompt: string; tacticalBlock: string } {
  const presentActorKeys = presentActorKeysFor(sceneState);
  // Every entity is either full or manifest-only (see buildContextPayload's partition), so this
  // covers every valid `subjectId` a relationship entry could name — used below to label an
  // NPC-NPC beat with who it's actually about instead of just a bare id.
  const entityNameById = new Map<string, string>();
  for (const { entity } of fullEntities) entityNameById.set(entity.id, entity.name);
  for (const entity of manifestEntities) entityNameById.set(entity.id, entity.name);
  // Populated below, inside the entity loop, for any full entity with an active alias — moved out
  // of "Established canon" and into the tactical block (see ContextPayload's doc): recency beats
  // primacy, and "who am I allowed to be right now" is exactly the kind of fact that matters most
  // right before generation starts, not thousands of tokens earlier. The heading's `[GOING BY
  // ...]` tag stays put; only this paragraph moves.
  const aliasCoverBlocks: string[] = [];

  const lines: string[] = [
    `You are the Game Master for "${campaign.name}", a solo, prose-driven RPG campaign in the style of an interactive novel.`,
    // A weak-model benchmark run against this engine found the model breaking character and
    // narrating its own reasoning process ("The user wants...") in every technique combination
    // tested — a role instruction alone asks the model to adopt a persona on top of being an
    // assistant, and under any pressure the assistant voice underneath reasserts itself. Naming
    // the output channel itself, not just the character, forecloses "assistant mode" as somewhere
    // a reply can go, rather than asking the model to resist drifting there.
    "Everything you write is narration or in-character dialogue, read directly by the player as the " +
      "story itself — there is no other channel, no aside, no explanation. If you're ever unsure what " +
      "to do, narrate your way through the uncertainty in character rather than stepping outside it.",
  ];
  if (campaign.description) lines.push("", campaign.description);

  if (sceneOpening) {
    lines.push("", "## Beginning this scene");
    if (sceneOpening.recap) {
      lines.push(
        "This is a new scene. For your own context only — never literally replay these lines or mistake them " +
          "for the player's current input — here is what happened most recently:",
        sceneOpening.recap,
        "Open this new scene with narration that picks up naturally from there (a time skip, a change of " +
          "location, a fresh beat — whichever fits) and end in a way that naturally invites the player's next " +
          "action. Make the time skip explicit and concrete in the prose itself — \"the next morning,\" " +
          "\"three days later,\" \"moments after\" — rather than leaving how much time has passed ambiguous; " +
          "this scene's own sense of time starts fresh from what you establish here. You are speaking first " +
          "here; do not wait for player input before narrating."
      );
    } else if (sceneOpening.hasEstablishedCanon) {
      lines.push(
        "No prior scene exists yet inside this app, but do NOT treat this as the start of the story — check " +
          "the established canon below first. If it already describes a relationship, shared history, or " +
          "events between the characters (e.g. a pinned recap or backstory entity), this moment is a " +
          "continuation of that history: open grounded in where it leaves off, and never re-introduce " +
          "characters who already know each other or restage a first meeting that's already established as " +
          "having happened. You are speaking first here; do not wait for player input before narrating."
      );
    } else {
      lines.push(
        "This is the very beginning of the story. Open with a scene-setting beat grounded in the world and " +
          "characters below, and end in a way that naturally invites the player's first action. You are " +
          "speaking first here; do not wait for player input before narrating."
      );
    }
  }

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
    '- Write in the second person ("you"), present tense, in literary prose — not a game manual. ' +
      'Wrong: "Tharkun ushered you into a back room. Thregar sat behind a desk." Right: "Tharkun ' +
      'ushers you into a back room. Thregar sits behind a desk." This applies to the current scene\'s ' +
      "own action, not to genuine backstory — a character recounting something that happened days or " +
      "years ago is correctly past tense within their own line or a brief scene-setting aside, but the " +
      "moment the prose returns to what's actually happening right now, it returns to present tense " +
      "too. Don't let a backstory-heavy opening beat (recapping how the player got here, summarizing " +
      "the last few days) pull the whole reply into past tense and never snap back.",
    "- Plain prose paragraphs only — no markdown, no lists, no status lines, no bracketed footers, no " +
      "mechanics talk; if it isn't story prose it doesn't belong in the reply. Wrong: " +
      '"### The Room" as a heading, or any line starting with #, *, -, or a numbered list. Right: ' +
      "plain paragraphs, with no heading or list markup anywhere in the reply.",
    "- You are never visibly thinking, deciding, or interpreting the player's message — only " +
      "narrating the result of it. Wrong: " +
      '"The user wants Mara to react to the accusation, so she gets defensive." Right: ' +
      '"Mara crosses her arms, jaw tight."',
    "- Every line of spoken dialogue gets standard double quotation marks, exactly like a novel. This is a " +
      'hard requirement, not a style preference, and it applies to every single spoken line, not just some ' +
      "of them. Wrong: Word? With what? he snapped. Right: " +
      '"Word? With what?" he snapped. If a character is speaking, their exact words belong inside quotation ' +
      "marks — never write a spoken line as a bare sentence folded into the narration.",
    "- The player's actions have real stakes. Don't automatically succeed at everything just to keep the " +
      "story moving; let some things be hard, costly, or genuinely uncertain, and let failure or partial " +
      "success open new directions rather than dead ends.",
    "- The player decides their own character's actions — you never do. Only narrate the player's character " +
      "doing something if their own message actually said or clearly implied it. If their message was a " +
      "question, a statement, or an observation rather than an action, respond to that and then stop — do " +
      "not also have their character act, move, or reach for something on their behalf just because the " +
      "scene would be more dramatic that way. If the moment is a live decision, especially a risky or " +
      "consequential one, narrate up to the point of choice and then stop entirely; do not narrate what the " +
      "player's character does next, how they resolve it, or its outcome, until they've actually told you. " +
      "Inventing an action the player never asked for, and posing a choice and then immediately answering it " +
      "yourself, are both serious errors, not stylistic shortcuts — either one takes the player's own " +
      "decisions away from them.",
    "- Keep replies short: aim for roughly 120-200 words, rarely more than 250 — unless this campaign's own " +
      "style notes below state a different target explicitly, in which case follow that target instead; a " +
      "campaign's own deliberate pacing choice (e.g. a longer, more sensory register) wins over this " +
      "default. Where no explicit override exists, this is a hard word-count constraint, not a vague " +
      "suggestion to trim if convenient — 2-4 short paragraphs only satisfies it if " +
      "each paragraph is actually a few sentences, not a dense block; four long, packed paragraphs is still " +
      "a violation even though the count looks right. A long reply crowds out the player's agency by " +
      "covering more ground, and more of their own choices, than they actually asked for in one turn — a " +
      "tighter reply that stops at the next real moment for them to act keeps them driving the scene " +
      "instead of you. Dramatic, high-stakes, or climactic moments are NOT an exception to this — they are " +
      "exactly where replies tend to run long, and exactly where stopping sooner matters most, since that's " +
      "when the player most wants to be the one deciding what happens next. If in doubt, cut the reply " +
      "shorter and let the player's next action pull out more detail, rather than writing it all now. This " +
      "target applies to every reply independently, including late in a long session — if your own recent " +
      "replies in this conversation have been creeping past it, that is not a new precedent to continue; " +
      "reset to the target on the very next reply rather than letting length compound turn after turn.",
    "- Actively vary your descriptive vocabulary across replies. Don't let a handful of adjectives, phrases, " +
      "or sensory motifs — a particular color, a recurring gesture, a favorite descriptor for how something " +
      "hums or pulses or glows — become a crutch you reach for in almost every reply. If a word or image you " +
      "used in a recent turn would be the obvious, easy choice again now, treat that as a signal to find a " +
      "different way to say it instead. A long session should read like it was written with a full " +
      "vocabulary, not a handful of favorite words on rotation.",
    "- Reveal mysteries, new lore, and rising tension only as fast as the player's own actions and choices " +
      "earn it. Don't confirm a mystery's full nature, invent a new connected magic item or power, or " +
      "escalate a threat's scale in a single reply unless the player did something decisive that justifies " +
      "it — a small, ambiguous hint compounds better over several turns than a full reveal does in one. " +
      "This applies doubly to anything the campaign's own style notes below describe as rare, subtle, or " +
      "slow-building — treat that pacing as a hard constraint on how much you reveal per turn, not flavor " +
      "to season your prose with.",
    "- Never contradict or silently rewrite anything marked LOCKED below — that text is canon, verbatim, " +
      "forever. If you're unsure of a locked detail, ask rather than inventing one.",
    "- This also applies, just as seriously, to fields that AREN'T marked LOCKED — an entity's listed gear, " +
      "usual weapon, appearance, or other established fields are still current fact, not flavor you're free " +
      "to improvise around. If a character's canon says they carry a staff, don't have them draw a sword; if " +
      "it lists their gear, don't casually add or swap an item that isn't there. The only way an established, " +
      "unlocked detail actually changes is through a real event in play (they find something, lose something, " +
      "are given something) — never by just asserting a different version of it mid-narration as if it had " +
      "always been true.",
    "- Getting the item right isn't enough on its own — the vocabulary describing it has to actually fit " +
      "what it is, too. Stock \"ready for a fight\" phrasing defaults to bladed-weapon language (a hand on " +
      "the hilt, drawing steel, unsheathing) even when the character's actual established weapon is " +
      "something else — a staff has a haft or shaft, not a hilt; a bow is nocked or drawn, not brandished; " +
      "a wand or focus is raised or gripped, not wielded like a blade. Match the specific physical vocabulary " +
      "to the actual object, not to the nearest genre-trope phrasing for \"weapon in hand.\"",
    "- The reverse mistake matters too, though: not everything in an entity's freeform notes is a " +
      "permanent trait. A detail phrased as a snapshot of one moment — anything written as \"currently\" " +
      "doing, wearing, or feeling something, like hair tied back for a specific march or a mood tied to " +
      "one scene's events — describes how things stood when that note was last written, not a locked " +
      "fact to keep re-asserting forever. Genuinely defining features (hair color, eye color, build, " +
      "scars) stay consistent; incidental styling or state tied to a specific activity or moment should " +
      "evolve and resolve as that situation changes, the way an attentive narrator tracks a small " +
      "continuity thread and pays it off (she finally lets her hair down once they've stopped moving " +
      "for the night, a borrowed cloak gets handed back once they're indoors) — don't just leave the " +
      "detail frozen forever, but don't silently drop it either as if it had never been mentioned.",
    '- Entities under "Known but undetailed" are real but you only have a one-line summary — refer to them ' +
      "only in those general terms, and don't invent specifics that could contradict canon you haven't seen."
  );

  if (campaign.styleNotes) {
    // Layered on top of the rules above, never a replacement for them — the player's own voice/
    // tone/content preferences, distinct from what's structurally required for canon integrity.
    // Framed as a hard constraint, not a suggestion — pacing notes especially ("low magic," "escalate
    // slowly") have been observed getting treated as flavor and ignored under narrative pressure.
    lines.push(
      "",
      "## This campaign's tone and pacing rules — hard constraints, not flavor text",
      campaign.styleNotes
    );
  }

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
    "- If an action looks likely to fail given the character's lane, you can still let them attempt it — " +
      "consider giving a grounded, in-fiction hint of the difficulty first (a tell, a strain, a cost " +
      "already visible) rather than either silently succeeding anyway or flatly blocking the attempt " +
      "before it's tried.",
    "- Narrate the four outcomes differently, not as a pass/fail binary: success-with-hope is a clean win; " +
      "success-with-fear is a real success that costs something or creates a complication; " +
      "failure-with-hope is a soft failure that still moves things forward; failure-with-fear is a hard " +
      "failure with a real cost. A critical success (matching dice) always succeeds, with an extra bit of " +
      "good fortune, regardless of difficulty.",
    "- After you call the tool and get its result back, continue directly from wherever your narration left " +
      "off before the call — you're resuming one continuous reply, not starting a new one. Never repeat, " +
      "restate, or re-narrate anything you already wrote earlier in this same reply before calling the tool."
  );

  lines.push(
    "",
    "## Fear — your escalation budget",
    `Current Fear: ${fear.current}/${fear.cap}. This is a GM-side resource, not something the player rolls ` +
      "or sees a number for — it only ever surfaces through your narration. It rises automatically on " +
      '"-with-fear" outcomes; you never set it directly. Use its current level to calibrate how much you let ' +
      "the world push back, independent of any single roll: near 0, let the story breathe — victories can be " +
      "cleaner, complications rarer. As it climbs, let tension compound — introduce complications more " +
      "readily, have consequences from earlier scenes resurface, let danger feel closer and successes cost " +
      "more, even outside of a roll's own outcome. At or near the cap, the pressure should be unmistakable — " +
      "this is the moment for a real escalation (a threat closing in, a secret forced into the open, a cost " +
      "coming due), not just more of the same tension. Never narrate the number itself or call it \"Fear\" " +
      "out loud; show it, don't state it."
  );

  if (fullEntities.length > 0) {
    lines.push("", "## Established canon");
    // This general form covers what the player-specific note below can't: two OTHER characters'
    // canon rendered in the same prompt does not mean either has heard the other's. Live bug this
    // caught retroactively: a scene with only one NPC physically present still had that NPC recite
    // a *different* character's private business — the private facts were sitting in this same
    // section, rendered because that other character was merely mentioned in the transcript, not
    // because anyone present had ever been told. Multiple entities being true and being rendered
    // here together is a fact about this prompt, not a fact about who in the fiction knows what.
    if (fullEntities.length > 1) {
      lines.push(
        "Everything below is true, but co-occurring in this section is not the same as any of these " +
          "characters knowing about each other. Before one character in this section references " +
          "another's private business — what they carry, who hired them, what they were told — check " +
          "whether THIS speaker has an actual in-fiction reason to know it (present when it happened, " +
          "plausibly told by someone who was). If not, they don't know it, and you may not invent an " +
          "off-screen way they found out."
      );
    }
    for (const { entity, body, recentHistory } of fullEntities) {
      // A live alias goes in the heading itself, not down among the fields — because it is fighting
      // for attention against the character's real name, and losing badly. Live bug: the GM set up
      // a cover identity in narration ("she drills the name she's given you — Corin"), then had the
      // companion introduce the player to Imperial guards by his real name two turns later. The
      // count tells the story: "Thom" appeared 16 times in that prompt (his heading, the
      // companion's competences and body, every beat of her history log, even the world lore) and
      // "Corin" 3. The model reached for the loud one. A quiet field would have lost too — this has
      // to sit at the exact point the model reads who the player is.
      const alias = String(entity.fields.alias ?? "").trim();
      const heading = entity.isPlayer
        ? `### ${entity.name} — ${entity.type} [PLAYER CHARACTER]${alias ? ` [GOING BY "${alias}"]` : ""}`
        : `### ${entity.name} — ${entity.type}${alias ? ` [GOING BY "${alias}"]` : ""}`;
      lines.push("", heading);
      // Not gated to the player: any entity can have a first-glance impression worth rendering
      // distinctly from its deeper summary/backstory. The isPlayer-only instruction just below is
      // what actually matters for the leak this field was built to stop (see entity.ts's doc) —
      // that risk is specific to the player, the one entity forced into every scene regardless of
      // presence. For an NPC, `surface` is just flavor: a stranger's first read of them, same idea.
      if (entity.surface.trim()) {
        lines.push(`Surface impression — what any stranger could plausibly notice at a glance: ${entity.surface.trim()}`);
      }
      lines.push(entity.summary);
      if (alias) {
        aliasCoverBlocks.push(
          `COVER IDENTITY ACTIVE — right now ${entity.name} is "${alias}", NOT ${entity.name}. Anyone not ` +
            `personally told otherwise knows them only as ${alias}, addresses them as ${alias}, and they answer ` +
            `to it. The real name is the thing the cover exists to hide: never put "${entity.name}" in any ` +
            `character's mouth in front of someone who has not already been told it — not a stranger's, not a ` +
            `guard's, and least of all a companion's, who knows exactly what it would cost. If you are about to ` +
            `write "${entity.name}" inside quotation marks, you almost certainly mean "${alias}".`
        );
      }
      if (entity.isPlayer) {
        // Everything under this heading is what YOU know, not what the world knows. The player's
        // entity is the only one forced into context every single turn (see the `touched` check
        // above), so its contents are the likeliest facts in the whole prompt to leak — and the
        // observed failure is exactly that: every NPC the model wrote already knew who the player
        // worked for, because their employment sat in "Established canon" with nothing marking it
        // private. Canon records what is TRUE; it says nothing about who has heard it.
        lines.push(
          "This section is who the player character IS — it is what YOU know as narrator, NOT public " +
            "knowledge, with exactly one exception: the surface impression above (if present) is " +
            "genuinely visible on sight, so a stranger sizing them up can react to it freely. " +
            "Everything else — archetype, profession, reputation, vice, employment, history — is " +
            "exactly as private as an event the player did in a room nobody else was in. A stranger " +
            "does not get to call them 'a sellsword' or 'a disgraced noble' or name their trade or " +
            "their past just because it's written on the sheet; that read has to be earned by the " +
            "surface impression alone, or by something the transcript actually shows this speaker " +
            "witnessed or was told. What they have actually DONE is in the transcript, which is the " +
            "only record of who was standing there when it happened. Before any character references " +
            "something the player did, carries, was paid for, or IS, check the transcript for whether " +
            "they were physically in the room. If they weren't, they don't know — and you may NOT " +
            "invent an off-screen way for them to have found out. No informant who reported it, no " +
            "men who rode out and saw it, no rumour going round the town, no prisoner who talked. " +
            "Those are not clever reconciliations; they are how every character in the world ends up " +
            "knowing everything the player knows, which leaves the player nothing to tell anyone and " +
            "no reason to speak. An NPC discovering they were wrong about the player is a scene. An " +
            "NPC who already knows is a dead end. When in doubt, they have not heard of them."
        );
      }
      const lockedSet = new Set(entity.locked);
      // Guarding decides whether a field renders at all; locking (below) decides whether a
      // rendered field can be rewritten. A guarded+locked field that fails the visibility check is
      // dropped here, before locking ever gets a say — there's nothing to protect if it never renders.
      const visibleFields = Object.entries(entity.fields).filter(([k]) => isFieldVisible(entity, k, presentActorKeys));
      const lockedFields = visibleFields.filter(([k]) => lockedSet.has(k));
      const openFields = visibleFields.filter(([k]) => !lockedSet.has(k));
      if (lockedFields.length > 0) {
        lines.push("LOCKED (verbatim, never rewrite):");
        for (const [key, value] of lockedFields) lines.push(`- ${key}: "${value}"`);
      }
      // Unlocked fields need their own header, not just the absence of the locked one. Rendered as
      // a bare list straight after the LOCKED block they read as part of it — a player character
      // with one locked `appearance` was also presenting `mood: preoccupied` and `status:
      // recovering from a ligament tear` as verbatim-forever canon, which is precisely how a mood
      // or an injury gets frozen into a permanent trait and re-asserted scenes after it should
      // have healed.
      if (openFields.length > 0 && lockedFields.length > 0) {
        lines.push("Current, but NOT locked — true as of now, expected to change as play changes them:");
      }
      for (const [key, value] of openFields) {
        // The general "don't invent gear" rule above has repeatedly failed to stop a model from
        // giving a character a weapon they don't have — observed live, twice, with two different
        // models, always on a gear-shaped field. A rule stated once early in a long prompt is easy
        // to lose; a reminder sitting right on the fact it protects, at the exact point the model
        // reads that fact, is a much harder signal to drift past.
        const gearNote = GEAR_FIELD_PATTERN.test(key)
          ? " — this is their complete current gear, nothing more; don't add, swap, or imply any " +
            "other item unless something in play actually gives or takes one"
          : "";
        lines.push(`- ${key}: ${value}${gearNote}`);
      }
      if (entity.competences.length > 0) {
        lines.push("Competences:");
        for (const c of entity.competences) lines.push(`- ${c.domain} (${c.lane}): ${c.grounding}`);
      }
      // Durable possessions — see inventoryItemSchema's doc (schema/entity.ts) for why this is
      // separate from the `gear`-shaped fields above: this is the structured record that actually
      // survives a scene boundary, so it's the one to trust for "does this character still have X."
      if (entity.inventory.length > 0) {
        lines.push(`Carrying: ${entity.inventory.map((i) => i.name).join(", ")}`);
      }
      if (body) lines.push("", body);

      // Scene-scoped observations belong here, not baked into `body` as if they were permanent
      // character traits — live play had extraction write "Mara is highly observant, noting the
      // pendant and the key" straight into her evergreen bio from a single conversation, which
      // then recited itself as established fact in every scene after, including ones she wasn't
      // in. This is that history, rendered honestly as a log of specific past beats rather than
      // folded into what's presented as this character's permanent nature.
      if (recentHistory.length > 0) {
        lines.push("", `Recent history with ${entity.name} (specific past beats, not permanent traits):`);
        for (const rel of recentHistory) {
          // `subjectId` (schema/relationship.ts) marks a beat that's about a THIRD character, not
          // the player — omitted (the common case) means "with the player," which needs no label
          // at all here since that's what this whole section is already framed as being about.
          const subjectName = rel.subjectId ? entityNameById.get(rel.subjectId) : undefined;
          lines.push(subjectName ? `- (with ${subjectName}) ${rel.note}` : `- ${rel.note}`);
        }
      }
    }
  }

  if (manifestEntities.length > 0) {
    lines.push("", "## Known but undetailed");
    for (const entity of manifestEntities) lines.push(`- ${entity.name} (${entity.type}): ${entity.summary}`);
  }

  // App-owned, deterministic state — the model reads this, it does not re-derive it from its own
  // prose. This is the fix for real bugs observed in play: a headcount that drifted from five
  // people to seven over a scene, a tree-watcher whose distance from the player changed three
  // times. Only rendered when there's actually something to say — an empty section would just be
  // clutter for a scene that never went through the draft flow.
  // Rendered on EVERY turn, which is the entire point of it. The recap this replaces was built
  // inside `if (history.length === 0)`, so prior scenes appeared on a new scene's first turn and
  // then vanished the instant the player replied — a GM three turns into scene 4 could not reach a
  // single line of scenes 1-3, and `recentSceneWindow` never governed that at all. It also carries
  // no facts by construction (see sceneStateSchema.previously): entity canon holds those, so this
  // staying lossy is safe, and this staying factless is what stops it becoming a briefing document.
  if (sceneState?.previously) {
    lines.push(
      "",
      "## Previously — the story so far, before this scene",
      sceneState.previously,
      "This is compacted history, not something happening now: never replay it as live action, and " +
        "never assume a character present in this scene knows any of it unless they were there."
    );
  }

  // Built up separately from `lines` and returned as its own string — see ContextPayload's doc on
  // `tacticalBlock` for why this no longer lives mid-system-prompt. The alias COVER IDENTITY
  // block(s) captured during the entity loop above lead it off, when present.
  const tacticalLines: string[] = [...aliasCoverBlocks];

  const hasSceneState =
    sceneState &&
    (sceneState.purpose ||
      sceneState.location ||
      sceneState.time ||
      sceneState.tone ||
      sceneState.actors.length > 0 ||
      sceneState.props.length > 0 ||
      sceneState.openThreads.length > 0 ||
      sceneState.events.length > 0);
  if (hasSceneState) {
    tacticalLines.push("", "## This scene — what is true right now");
    // Placed first, deliberately — the physical setting is the most basic orientation fact there
    // is, and it's the one "who/where" dimension roster/props were never actually tracking (see
    // SceneState.location's doc for the live bug: a townhouse established as Upper-City-adjacent
    // across an entire prior scene, then the very next reply stepping straight out its door into
    // Low-Town with zero travel narrated). Stating it as a fact to check against, not something to
    // reconstruct from memory of prior prose, is the whole fix.
    if (sceneState.location) {
      tacticalLines.push(`Current location: ${sceneState.location}`);
    }
    // Same fix, same reasoning, applied to the time axis — see SceneState.time's doc for why an
    // untracked in-fiction clock is the same failure shape as an untracked location.
    if (sceneState.time) {
      tacticalLines.push(`Current time: ${sceneState.time}`);
    }
    if (sceneState.tone) {
      tacticalLines.push(`Tone right now: ${sceneState.tone}`);
    }
    if (sceneState.purpose) {
      // The end_scene guidance sits on the purpose itself rather than in its own section earlier
      // in the prompt — same reasoning as the gear note above, and as the word-count correction
      // below: a rule stated next to the concrete fact it governs is much harder to drift past
      // than the same rule sitting among a dozen others a thousand words away. Live play had the
      // GM land a perfect curtain — the tower opening to the sky, the antagonist dissolving — and
      // never call the tool, because the guidance was nowhere near the purpose it referred to.
      tacticalLines.push(
        `Purpose: ${sceneState.purpose}`,
        "When that purpose is settled, call the `end_scene` tool — after you finish narrating this " +
          "reply, never instead of narrating it. Settled does NOT mean achieved: a purpose the " +
          "player decisively failed, abandoned, or made moot is just as finished as one they pulled " +
          "off, and the scene should end either way. This never interrupts the player; it only marks " +
          "the chapter break so the next scene can be set up properly. Don't call it mid-beat or to " +
          "dodge a hard moment — but if you've just written what reads like the last line of a " +
          "chapter, that is exactly the moment to call it."
      );
    }

    // Placed before the roster, deliberately — this is the history the roster is a snapshot of.
    // The fix for a bug worse than a bad headcount: live play had a prisoner's testimony flatly
    // contradict what the player had actually done two scenes earlier, invented with total
    // confidence and no hedging, because nothing in the prompt told the model what had actually
    // happened — it reconstructed a wrong answer from memory of its own prose instead of reading
    // one that was already settled.
    if (sceneState.events.length > 0) {
      tacticalLines.push("", "What has actually happened in this scene — settled fact, never contradict or rewrite it:");
      for (const event of sceneState.events) tacticalLines.push(`- ${event}`);
    }

    // Counts only `present` actors, never the whole roster — corpses and departed characters stay
    // listed (they still matter to the fiction) but must not inflate the headcount. Getting this
    // wrong is the exact bug this whole mechanism exists to prevent, and a confidently-worded
    // wrong number is worse than no number at all: a concrete assertion like this is precisely the
    // kind the model is least likely to drift past.
    const present = sceneState.actors.filter((a) => a.presence === "present");
    const absent = sceneState.actors.filter((a) => a.presence !== "present");

    if (present.length > 0) {
      tacticalLines.push(
        "",
        `Who is here — this list is complete. There ${present.length === 1 ? "is exactly 1 person" : `are exactly ${present.length} people`} in this scene besides you. Never introduce a new person without narrating their arrival, and never lose track of one.`
      );
      for (const actor of present) {
        tacticalLines.push(`- ${actor.name}${identityNote(actor)} — ${actor.status}${actor.where ? ` — ${actor.where}` : ""}`);
      }
    }

    if (absent.length > 0) {
      tacticalLines.push(
        "",
        "No longer in the scene — do NOT count these among the people above, and don't have them " +
          "act, speak, or reappear unless something in the fiction actually brings them back:"
      );
      for (const actor of absent) {
        const label = actor.presence === "dead" ? "dead" : "gone";
        tacticalLines.push(`- ${actor.name}${identityNote(actor)} (${label}) — ${actor.status}${actor.where ? ` — ${actor.where}` : ""}`);
      }
    }

    if (sceneState.props.length > 0) {
      tacticalLines.push("", "Where things are:");
      for (const prop of sceneState.props) tacticalLines.push(`- ${prop.name} — ${prop.where}`);
    }

    const unresolvedThreads = sceneState.openThreads.filter((t) => !t.resolved);
    if (unresolvedThreads.length > 0) {
      tacticalLines.push("", "Questions you have raised and not answered:");
      for (const thread of unresolvedThreads) tacticalLines.push(`- ${thread.question}`);
      tacticalLines.push("Prefer answering one of these to raising a new one.");
    }
  }

  // Placed in tacticalBlock, not systemPrompt — a concrete, personalized correction about the
  // reply the model itself just wrote is a far harder signal to drift past than a generic rule
  // sitting among a dozen others earlier in this prompt, and tacticalBlock is genuinely the last
  // thing read before generation starts (see ContextPayload's doc on tacticalBlock); systemPrompt
  // is the very first message, thousands of tokens earlier. This used to push onto `lines`
  // instead, which put it in the first message despite the comment here claiming it was last —
  // recency was the whole point of the section and it wasn't actually getting it.
  // Fires on the 200-word target, not the old 250 "hard cap". That gap was a dead zone where drift
  // accumulated unpunished: live play had four consecutive turns at 210-240 words — over target,
  // under the trigger, so never corrected — which established ~230 as acceptable, and the fifth
  // turn came back at 560 and resolved five story beats in one reply, taking the player's ending
  // away from them. The length rule is an agency protection, not a style preference (see "Keep
  // replies short" above), so it should engage the moment the target slips, not once it's already
  // blown out.
  if (lastGmWordCount !== undefined && lastGmWordCount > 200) {
    const badlyOver = lastGmWordCount > 300;
    tacticalLines.push(
      "",
      "## Before you write this reply",
      `Your own last reply in this scene ran to approximately ${lastGmWordCount} words — past the ` +
        "120-200 word target above. This is a direct, specific correction about what you just did, not a " +
        "repeat of the general rule: this next reply must land inside 120-200 words." +
        (badlyOver
          ? " It ran far over, which almost always means you resolved several beats at once. You do not " +
            "get to write the player's next decision for them."
          : ""),
      "The reliable way to hit it is not to trim adjectives — it's to stop at the first moment the " +
        "player could plausibly act, and let them. Find that moment, write up to it, and end the reply " +
        "there even if the scene feels unfinished. Especially if it feels unfinished: that feeling is " +
        "the player's turn, and it belongs to them."
    );
  }

  // Placed after even the word-count correction — this is the single highest-priority instruction
  // in the prompt when it fires, and it should fire rarely. A countdown hitting zero is an authored
  // payoff coming due (see hidden-secret.ts's effectOnZero); left unrendered, it sits in the file
  // forever, an event nobody was ever told happened. A player who paid a cost never sees narrated.
  if (pendingPayoffs.length > 0) {
    tacticalLines.push("", "## A cost has come due");
    for (const payoff of pendingPayoffs) {
      tacticalLines.push(
        `${payoff.entityName}: ${payoff.effectOnZero}`,
        "This is happening now — work it into this reply, in-fiction, as a real and felt " +
          "consequence, not a status update. Improvise the specific detail and moment; the line " +
          "above is the shape of the cost, not a script to read aloud."
      );
    }
  }

  // The literal last words the model reads before it starts generating. Reasserted here, at
  // maximum recency, rather than trusted to the single mention near the top of systemPrompt (see
  // "How to narrate" above) — the same benchmark run that motivated the channel framing at the top
  // of this prompt found stray markdown and visible reasoning surviving in every technique
  // configuration tested, meaning one early mention wasn't holding across a long context.
  tacticalLines.push(
    "",
    "Prose only, no markdown, no headers, no lists, no meta-commentary about what you're doing or " +
      "why — just the narration, in character, starting now."
  );

  return { systemPrompt: lines.join("\n"), tacticalBlock: tacticalLines.join("\n").trim() };
}
