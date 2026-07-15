import type { Campaign, Entity, FearState, RelationshipEntry, Retraction, Scene, SceneState, TurnRole } from "@/lib/schema";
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

/** A countdown that hit zero with nobody told — an authored payoff (see hidden-secret.ts's
 *  `effectOnZero`) that would otherwise sit in the file forever, unfired. */
interface PendingPayoff {
  entityName: string;
  effectOnZero: string;
}

/** How many of an entity's most recent relationship-log entries to show — a running history is
 *  meant to stay short and current, not become a second transcript; see the render note below. */
const RECENT_RELATIONSHIP_ENTRIES = 6;

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

// Matches entity field keys that describe what a character is currently carrying/wearing/wielding
// — e.g. "current_gear", "weapon", "equipment", "armour" — so those specific facts can carry an
// extra, localized anti-hallucination reminder. See usage below for why this needs to be stronger
// than the general rule.
const GEAR_FIELD_PATTERN = /gear|weapon|equip|armou?r/i;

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
  const { retractions } = await readRetractions(campaignId);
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
  const history: ChatMessage[] = (activeScene?.turns ?? []).map((t) => ({
    role: toChatRole(t.role),
    content: t.text,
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

  return {
    systemPrompt: renderSystemPrompt(
      campaign,
      fullEntities,
      manifestEntities,
      retractions,
      fear,
      sceneOpening,
      lastGmWordCount,
      activeScene?.meta.state,
      pendingPayoffs
    ),
    history,
  };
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
): string {
  const lines: string[] = [
    `You are the Game Master for "${campaign.name}", a solo, prose-driven RPG campaign in the style of an interactive novel.`,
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
          "action. You are speaking first here; do not wait for player input before narrating."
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
    "- Plain prose paragraphs only. Never use markdown formatting of any kind in your response — no " +
      "**bold**, no bullet or numbered lists, no headings, no horizontal rules (***/---), no " +
      '"Status:"-style labeled blocks. If a moment feels like it needs a list or a table, describe it in ' +
      "a sentence instead.",
    "- Every line of spoken dialogue gets standard double quotation marks, exactly like a novel. This is a " +
      'hard requirement, not a style preference, and it applies to every single spoken line, not just some ' +
      "of them. Wrong: Word? With what? he snapped. Right: " +
      '"Word? With what?" he snapped. If a character is speaking, their exact words belong inside quotation ' +
      "marks — never write a spoken line as a bare sentence folded into the narration.",
    "- Never end your reply with a bracketed status summary (time elapsed, location, active " +
      "quest, party mood, inventory, or similar), even as a single terse line like " +
      '"[T+3d | Oakhaven | steady/guarded]". That information belongs nowhere in your visible ' +
      "reply — the app tracks it separately. End on prose, not a line of state.",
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
      "only in those general terms, and don't invent specifics that could contradict canon you haven't seen.",
    "- Never end a reply with a bulleted or numbered list of options for the player to choose from — that's " +
      "still a game-manual menu even without bold labels or a heading. If the moment naturally suggests a " +
      "few different things the player might do, let that emerge from the prose itself (what's in view, what " +
      "Faelen or another character suggests, what feels urgent) and end on an open, ungimmicked prompt for " +
      "their action, not an itemized list."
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
    "- Never show your mechanical reasoning as visible text either, even after you've actually called the " +
      "tool — no \"Difficulty: 13\", no \"Lane: adjacent\", no \"Status:\" blocks, no bullet-point character " +
      "sheets, nothing that looks like game notes. The player should only ever see story prose. If you " +
      "catch yourself writing a heading, a bold label, or a bracketed aside about mechanics, delete it " +
      "and narrate the same moment in prose instead.",
    "- This includes the tool call itself: never write out `{\"tool\": \"roll_duality\", ...}` or any " +
      "JSON-shaped text as your reply — that's the same mistake as a bracketed status block, just in a " +
      "different shape, and it's never a substitute for the story. Wrong: replying with " +
      "`{\"tool\": \"roll_duality\", \"difficulty\": 13, \"lane\": \"in-lane\"}` and nothing else. Right: " +
      "actually invoke the tool through the normal function-calling mechanism (never as text), then once " +
      "you have the result, write real prose describing what happened. A reply that's just the call written " +
      "out as JSON, with no narration before or after it, is always wrong — if you're about to type an " +
      "opening curly brace as part of your visible reply, stop and narrate instead.",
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
      lines.push("", heading, entity.summary);
      if (alias) {
        lines.push(
          `COVER IDENTITY ACTIVE — right now this character is "${alias}", NOT ${entity.name}. Anyone not ` +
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
            "knowledge. What they have actually DONE is in the transcript, which is the only record " +
            "of who was standing there when it happened. Before any character references something " +
            "the player did, carries, or was paid for, check the transcript for whether they were " +
            "physically in the room. If they weren't, they don't know — and you may NOT invent an " +
            "off-screen way for them to have found out. No informant who reported it, no men who " +
            "rode out and saw it, no rumour going round the town, no prisoner who talked. Those are " +
            "not clever reconciliations; they are how every character in the world ends up knowing " +
            "everything the player knows, which leaves the player nothing to tell anyone and no " +
            "reason to speak. An NPC discovering they were wrong about the player is a scene. An NPC " +
            "who already knows is a dead end. When in doubt, they have not heard of them."
        );
      }
      const lockedSet = new Set(entity.locked);
      const lockedFields = Object.entries(entity.fields).filter(([k]) => lockedSet.has(k));
      const openFields = Object.entries(entity.fields).filter(([k]) => !lockedSet.has(k));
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
      if (body) lines.push("", body);

      // Scene-scoped observations belong here, not baked into `body` as if they were permanent
      // character traits — live play had extraction write "Mara is highly observant, noting the
      // pendant and the key" straight into her evergreen bio from a single conversation, which
      // then recited itself as established fact in every scene after, including ones she wasn't
      // in. This is that history, rendered honestly as a log of specific past beats rather than
      // folded into what's presented as this character's permanent nature.
      if (recentHistory.length > 0) {
        lines.push("", `Recent history with ${entity.name} (specific past beats, not permanent traits):`);
        for (const rel of recentHistory) lines.push(`- ${rel.note}`);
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

  const hasSceneState =
    sceneState &&
    (sceneState.purpose ||
      sceneState.actors.length > 0 ||
      sceneState.props.length > 0 ||
      sceneState.openThreads.length > 0 ||
      sceneState.events.length > 0);
  if (hasSceneState) {
    lines.push("", "## This scene — what is true right now");
    if (sceneState.purpose) {
      // The end_scene guidance sits on the purpose itself rather than in its own section earlier
      // in the prompt — same reasoning as the gear note above, and as the word-count correction
      // below: a rule stated next to the concrete fact it governs is much harder to drift past
      // than the same rule sitting among a dozen others a thousand words away. Live play had the
      // GM land a perfect curtain — the tower opening to the sky, the antagonist dissolving — and
      // never call the tool, because the guidance was nowhere near the purpose it referred to.
      lines.push(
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
      lines.push("", "What has actually happened in this scene — settled fact, never contradict or rewrite it:");
      for (const event of sceneState.events) lines.push(`- ${event}`);
    }

    // Counts only `present` actors, never the whole roster — corpses and departed characters stay
    // listed (they still matter to the fiction) but must not inflate the headcount. Getting this
    // wrong is the exact bug this whole mechanism exists to prevent, and a confidently-worded
    // wrong number is worse than no number at all: a concrete assertion like this is precisely the
    // kind the model is least likely to drift past.
    const present = sceneState.actors.filter((a) => a.presence === "present");
    const absent = sceneState.actors.filter((a) => a.presence !== "present");

    if (present.length > 0) {
      lines.push(
        "",
        `Who is here — this list is complete. There ${present.length === 1 ? "is exactly 1 person" : `are exactly ${present.length} people`} in this scene besides you. Never introduce a new person without narrating their arrival, and never lose track of one.`
      );
      for (const actor of present) {
        lines.push(`- ${actor.name} — ${actor.status}${actor.where ? ` — ${actor.where}` : ""}`);
      }
    }

    if (absent.length > 0) {
      lines.push(
        "",
        "No longer in the scene — do NOT count these among the people above, and don't have them " +
          "act, speak, or reappear unless something in the fiction actually brings them back:"
      );
      for (const actor of absent) {
        const label = actor.presence === "dead" ? "dead" : "gone";
        lines.push(`- ${actor.name} (${label}) — ${actor.status}${actor.where ? ` — ${actor.where}` : ""}`);
      }
    }

    if (sceneState.props.length > 0) {
      lines.push("", "Where things are:");
      for (const prop of sceneState.props) lines.push(`- ${prop.name} — ${prop.where}`);
    }

    const unresolvedThreads = sceneState.openThreads.filter((t) => !t.resolved);
    if (unresolvedThreads.length > 0) {
      lines.push("", "Questions you have raised and not answered:");
      for (const thread of unresolvedThreads) lines.push(`- ${thread.question}`);
      lines.push("Prefer answering one of these to raising a new one.");
    }
  }

  // Placed last, deliberately — a concrete, personalized correction about the reply the model
  // itself just wrote is a far harder signal to drift past than a generic rule sitting among a
  // dozen others earlier in this prompt, and this is the last thing read before it starts
  // generating.
  // Fires on the 200-word target, not the old 250 "hard cap". That gap was a dead zone where drift
  // accumulated unpunished: live play had four consecutive turns at 210-240 words — over target,
  // under the trigger, so never corrected — which established ~230 as acceptable, and the fifth
  // turn came back at 560 and resolved five story beats in one reply, taking the player's ending
  // away from them. The length rule is an agency protection, not a style preference (see "Keep
  // replies short" above), so it should engage the moment the target slips, not once it's already
  // blown out.
  if (lastGmWordCount !== undefined && lastGmWordCount > 200) {
    const badlyOver = lastGmWordCount > 300;
    lines.push(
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
    lines.push("", "## A cost has come due");
    for (const payoff of pendingPayoffs) {
      lines.push(
        `${payoff.entityName}: ${payoff.effectOnZero}`,
        "This is happening now — work it into this reply, in-fiction, as a real and felt " +
          "consequence, not a status update. Improvise the specific detail and moment; the line " +
          "above is the shape of the cost, not a script to read aloud."
      );
    }
  }

  return lines.join("\n");
}
