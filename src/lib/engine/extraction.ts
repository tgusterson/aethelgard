import {
  clueDeliveryProposalSchema,
  contradictionFlagSchema,
  countdownDeliveryProposalSchema,
  countdownTickProposalSchema,
  entityPatchProposalSchema,
  generateId,
  inventoryChangeProposalSchema,
  knowledgeGrantProposalSchema,
  newEntityProposalSchema,
  nowIso,
  relationshipProposalSchema,
  resolveExtractionConfig,
  type AiConfig,
  type AuditFlag,
  type Entity,
  type ExtractionLogEntry,
  type NewEntityProposal,
} from "@/lib/schema";
import {
  addAuditFlag,
  addKnownBy,
  applyExtractionPatch,
  applyInventoryChange,
  appendExtractionLog,
  appendRelationshipEntry,
  listAuditFlags,
  listEntities,
  markClueStatus,
  markCountdownDelivered,
  readEntity,
  readHiddenSecrets,
  readScene,
  tickCountdown,
} from "@/lib/store";
import { createClient } from "@/lib/ai/client";
import { withCachedSystemPrefix } from "@/lib/ai/prompt-cache";
import { MAX_JSON_RESPONSE_TOKENS, extractValidItems, stripJsonFence } from "./json-response";

const EXTRACTION_SCHEMA_EXAMPLE = {
  entityUpdates: [
    { entityId: "faelen", summary: "optional", tags: ["optional"], fields: { mood: "wary" }, appendToBody: "optional" },
  ],
  newEntities: [
    {
      id: "old-tomas",
      type: "character",
      name: "Old Tomas",
      summary: "one line",
      tags: [],
      fields: {},
    },
  ],
  relationshipEntries: [
    { entityId: "faelen", note: "what happened between them", tags: [] },
    { entityId: "faelen", note: "a beat between Faelen and Avena, not involving the player", tags: [], subjectId: "avena" },
  ],
  clueDeliveries: [{ entityId: "faelen", secretId: "secret-id", clueId: "clue-id", status: "delivered-seen" }],
  countdownTicks: [{ entityId: "faelen", secretId: "secret-id" }],
  countdownDeliveries: [{ entityId: "faelen", secretId: "secret-id" }],
  inventoryChanges: [{ entityId: "faelen", item: { name: "a coil of rope" }, change: "gained" }],
  knowledgeGrants: [{ entityId: "faelen", field: "employer", knower: "avena" }],
  contradictions: [
    {
      description: "what conflicts with canon",
      relatedEntityId: "faelen",
      voidedText: "the false statement, in the scene's own words if possible",
      canonicalText: "what's actually true, per the canon shown above",
    },
  ],
};

export interface ExtractionContext {
  systemPrompt: string;
  turnText: string;
}

/**
 * Builds the extraction prompt for the latest player+GM exchange in a scene. Unlike
 * generation's retrieval, this deliberately includes hidden secrets and clue text — the
 * extraction step needs to judge whether a scene delivered a clue, but that judgment (and
 * the raw secret text) never reaches the player-facing UI.
 */
export async function buildExtractionContext(
  campaignId: string,
  sceneId: string
): Promise<ExtractionContext | undefined> {
  const scene = await readScene(campaignId, sceneId);
  if (!scene || scene.turns.length === 0) return undefined;

  const lastGmOffset = [...scene.turns].reverse().findIndex((t) => t.role === "gm");
  if (lastGmOffset === -1) return undefined;
  const gmIndex = scene.turns.length - 1 - lastGmOffset;
  // OOC turns (see schema/scene.ts's Turn.ooc) are excluded outright rather than asked not to be
  // misread — the old fix here was a prompt rule ("never audit the player's lines") and it failed
  // live: an out-of-character complaint got read as ordinary player text and written into canon as
  // world-fact. An exchange left with only the GM turn (its player turn was OOC) is fine — this
  // pass already handles sparse input.
  const relevantTurns = scene.turns.slice(Math.max(0, gmIndex - 1), gmIndex + 1).filter((t) => !t.ooc);
  const turnText = relevantTurns.map((t) => `${t.role === "gm" ? "GM" : "Player"}: ${t.text}`).join("\n\n");

  const entities = await listEntities(campaignId);
  const lowerTurnText = turnText.toLowerCase();
  const touched = entities.filter((e) => e.pinned || lowerTurnText.includes(e.name.toLowerCase()));

  const lines: string[] = [
    "You are the canon-extraction process for a persistent-memory solo RPG engine.",
    "Read the latest exchange below and propose structured updates so the world files stay in " +
      "sync with what just happened. This runs in the background — the player never sees your output directly.",
    "",
    "Rules:",
    "- Only propose changes actually implied by this exchange. Don't invent unrelated detail.",
    "- `summary` is a general, evergreen one-line identity descriptor shown in the manifest for scenes " +
      "that don't otherwise involve this entity — don't rewrite it to describe what just happened in " +
      "this specific scene.",
    "- `appendToBody` is append-only and permanent: whatever you write there is read back, verbatim, " +
      "in every future prompt about this entity, forever, presented as this character's settled " +
      "nature. Nothing you add later supersedes it. So it is ONLY for durable facts that will still be " +
      "true in a year — where someone is from, a lasting injury, a permanent change in what they " +
      "believe or want. It is NOT for what is happening right now, and it is NOT for something this " +
      "character deduced, noticed, or was told in one specific conversation — that belongs in " +
      "`relationshipEntries` instead (see below), not here. Never append a note phrased \"currently\" " +
      "doing/holding/suffering something, or a snapshot of a moment in this scene: where people are " +
      "and what they're doing is scene state's job, and a durable possession changing hands belongs " +
      "in `inventoryChanges` (see below), not a prose line here — a body full of stale \"currently\" " +
      "lines makes an entity read as being in six contradictory states at once. If a detail will be " +
      "untrue in an hour's play, it does not belong here at all.",
    "- `relationshipEntries` is the running history between two characters — usually the player and " +
      "one specific NPC, which is what an omitted `subjectId` means. Set `subjectId` to another " +
      "manifest entity's id only when the beat is between two OTHER characters and doesn't involve " +
      "the player — two companions' own exchange while the player is elsewhere in the same scene, for " +
      "instance. This is where a scene-specific observation, deduction, or exchange belongs, never in " +
      "`appendToBody`. " +
      "The distinction matters: `appendToBody` presents a fact as this character's permanent nature, " +
      "read back into every future scene as established truth about who they ARE; a relationship " +
      "entry presents it as one specific thing that happened between them and the player, which is " +
      "what it actually is. A live bug from getting this wrong: an NPC's `appendToBody` gained the " +
      "line \"is highly observant, noting the player's injury and a hidden key\" after one " +
      "conversation — and because canon reads as permanent, ambient fact, every later scene had her " +
      "act as if she'd always known it, including ones she wasn't even present for. If she'd made " +
      "that same deduction again in a later scene, having actually met the player again, THAT would " +
      "be a real new relationship entry — the problem was writing a single conversation's specific " +
      "reasoning into the character's permanent nature instead of logging it as the one-time " +
      "exchange it was.",
    "- A fact already stated in the body does not need restating in different words. Before appending, " +
      "check whether the body below already says it; if it does, append nothing. Three near-identical " +
      "sentences about the same contract is not three facts, it's one fact shouted three times, and " +
      "the model reading it back will weight it accordingly.",
    "- A relationship entry records a beat that CHANGED something between them — a commitment made, a " +
      "secret shared, a debt incurred, trust won or broken, a line crossed. Most exchanges change " +
      "nothing and deserve no entry at all: banter, small hospitality, or one long conversation " +
      "unfolding across several turns is ONE beat at its conclusion, not an entry per exchange. A " +
      "live scene logged ten entries for a single cellar conversation — \"shared a bottle of rye\" " +
      "sitting alongside the actual hiring that mattered — and a history padded with pleasantries " +
      "buries the few entries a later scene genuinely needs, since only the most recent handful are " +
      "ever shown back.",
    "- The hidden secrets shown below are for YOUR eyes only — they exist so you can recognize a clue " +
      "when the scene happens to deliver one. The narrator never sees them, deliberately: it is meant " +
      "to discover the truth through play, exactly like the player. So never write a secret's content, " +
      "its mechanics, or a tidy summary of them into `summary`, `fields`, or `appendToBody`. Those are " +
      "public canon and the narrator reads them as established fact. If a secret says an heirloom " +
      "quietly bends luck and its owner believes it's a keepsake, the entity's public body must keep " +
      "saying it's a keepsake — writing \"reacts to supernatural threats\" there hands over the whole " +
      "mystery and it can never be taken back.",
    "- If the PLAYER CHARACTER takes up a false name or cover identity, set their `alias` field to " +
      "the name they are using, and clear it back to an empty string the moment the cover is dropped, " +
      "blown, or no longer in play. This one field is load-bearing: it is rendered directly into the " +
      "player's heading, because their real name is scattered through the prompt dozens of times and " +
      "will otherwise win — a cover set up in narration was blown two turns later by their own " +
      "companion introducing them to Imperial guards by their real name. If the fiction says they're " +
      "using a name that isn't theirs, `alias` must say so before the next reply is written.",
    "- When the narration establishes a character's physical appearance — features, build, or dress " +
      "that reads as characteristic, not a one-scene snapshot — and that character's entity has no " +
      "`appearance` field yet, propose an `entityUpdates` patch adding `fields.appearance` with a " +
      "compact description built from the narration's own wording. Once an entity has an " +
      "`appearance` on file, it is canon: the app fills this field only when it's genuinely empty, " +
      "so a later proposal to change an existing one is simply never applied — the narrator's job is " +
      "to keep matching what's already there, not to keep re-describing the character until " +
      "something new happens to it (an actual disguise, injury, or transformation the fiction " +
      "establishes belongs in `contradictions` or a relationship entry, never a silent field " +
      "overwrite).",
    "- `inventoryChanges` is the durable, structured record of a NOTABLE possession — something that " +
      "is, or plausibly should be, its own tracked item, not passing scenery — changing hands: found, " +
      "given, taken, lost, or destroyed. `change: \"gained\"` when the entity ends the exchange with " +
      "it, `change: \"lost\"` when they no longer have it (given away, taken, destroyed, left behind). " +
      "Match `item` against the entity manifest below the same way you would for `newEntities` — if " +
      "the item already exists as a manifest entity under this or a slightly different name, set " +
      "`item.entityId` to its real id rather than minting a second, duplicate record for the same " +
      "thing. Momentary handling (drawing a weapon they already have, setting something down within " +
      "the same scene) is not a change of possession and does not belong here — only propose this for " +
      "a possession that will still be true next scene.",
    "- `knowledgeGrants` grows who's allowed to hear a GUARDED fact (marked LOCKED or noted as " +
      "narrator-guarded below) said aloud — propose one only when the scene text itself shows that " +
      "fact being told to, or directly witnessed by, a specific present character who wasn't already " +
      "a knower. This only ever ADDS a knower; there is no way to remove one, and you should never try " +
      "to imply a fact stopped being known by someone who once learned it. If the field named isn't " +
      "actually guarded on that entity, the proposal is simply ignored — don't use this to try to " +
      "start guarding a field that isn't already.",
    "- Canon is for who someone IS, never for what happened to them. The narrator is always given " +
      "the recent transcript, so events are already in front of it — with the one thing canon can " +
      "never carry: who was in the room. \"He found a key alone at a streambed\" written into an " +
      "entity body becomes a free-floating fact that every character in the world can read, and the " +
      "observed result is a town guard captain reciting the player's private history back at them " +
      "verbatim. So never append an event, a job taken, a place travelled, a thing found, or a fight " +
      "survived. Append only what a stranger could tell by looking, or what would still describe this " +
      "person a year from now regardless of what happens next: where they're from, a permanent " +
      "scar, a change in what they believe or want. This is strictest for the PLAYER CHARACTER, " +
      "whose file is read in every prompt for every scene: their body must never become a summary " +
      "of the campaign so far.",
    "- Do not canonize the narrator's own scene-dressing back into an entity. A stone described as " +
      "going cold during one fight is atmosphere, not a newly-established property of the stone. " +
      "Appending it makes the narrator read its own improvisation back as canon next turn and lean on " +
      "it harder, which appends more — the observed result is an heirloom with sixteen escalating body " +
      "lines that turned a slow-burn mystery into the loudest object in the campaign. Only record a " +
      "durable change the FICTION established: someone learned a fact, an object changed hands, a " +
      "wound was taken. A recurring atmospheric beat is not an event.",
    "- Never try to overwrite a field marked LOCKED below with a different value — if the scene text " +
      "seems to conflict with a locked fact, report it under `contradictions` instead. (Locked-field " +
      "writes are dropped automatically regardless, but flagging it is still useful.) The same applies " +
      "to any other established fact you're confident about, locked or not — a stated physical detail " +
      "(which arm is injured, an item someone carries, a name) that the scene's own text seems to get " +
      "wrong. For every contradiction, draft the actual fix: `voidedText` is the false statement — quote " +
      "or closely paraphrase the scene's own wording — and `canonicalText` is what's actually true, per " +
      "the canon shown above. A human reviews and confirms every one of these before it takes effect; " +
      "draft them precisely enough that confirming is a one-click action, not a rewrite.",
    "- Only mark a clue delivered if the scene text plausibly delivered it: `delivered-seen` if the " +
      "player would have clearly noticed it, `delivered-missed` if it was present but easy to overlook.",
    "- A countdown at zero (shown below) tells the narrator to deliver its `effectOnZero` — propose " +
      "`countdownDeliveries` only once the scene text actually narrates that cost happening, not " +
      "merely because the countdown is at zero. The narrator is instructed separately and may take a " +
      "reply or two to work it in; report the delivery only when it's actually landed on the page.",
    '- New entity ids must be lowercase-kebab-case derived from the name (e.g. "Old Tomas" -> "old-tomas").',
    '- A new entity\'s `type` must be exactly one of: character, item, location, faction, concept — there ' +
      "is no \"creature\" or \"other\". Use `character` for anything with agency (a monster, spirit, or " +
      "animate force counts), `location` for a place or spatial feature, and `concept` only when nothing " +
      "else fits. An invalid type discards the entire proposal, not just that entity.",
    "- Before proposing a `newEntities` item, check it against the full entity manifest below. If it " +
      "plausibly refers to something that already exists — the same place, item, or character under a " +
      "slightly different name, a more specific name (\"the taproom\" for an existing \"The Iron Hull\"), " +
      "or an alternate spelling — do NOT create a duplicate. Instead use `entityUpdates` against the " +
      "existing entity's id (e.g. append the new detail via `appendToBody`, or propose their real name " +
      "as an `entityUpdates` change to `name`), or a `relationshipEntries` note. This applies with equal " +
      "force when a character finally gives their real name after being tracked under a placeholder — " +
      "\"the woman in the doorway\" turning out to be named Seraphine is the SAME entity newly named, not " +
      "a new character; match by physical description (the manifest's bracketed `[appearance: ...]`, " +
      "when shown) and by role/scene continuity, not by whether the two names look alike. Only propose a " +
      "new entity for someone genuinely not on the manifest under any name.",
    "- If nothing needs to change, return empty arrays for everything — that's a normal, common result.",
    "- Respond with ONLY a JSON object matching this exact shape, no prose, no markdown fences:",
    JSON.stringify(EXTRACTION_SCHEMA_EXAMPLE, null, 2),
  ];

  if (touched.length > 0) {
    lines.push("", "## Current canon for entities in this exchange");
    for (const entity of touched) {
      await appendEntityCanon(lines, campaignId, entity);
    }
  }

  if (entities.length > 0) {
    // Full manifest of every entity that already exists, not just the ones touched this turn —
    // this is what lets the model recognize "the taproom" as the existing "The Iron Hull" instead
    // of proposing a second, duplicate entity for the same place under a different name.
    //
    // `appearance` is included here deliberately, not just summary — live bug (Seraphine/"the woman
    // in the doorway"): an unnamed character got a name-reveal in a later scene, and the manifest's
    // one-line summary alone wasn't enough to connect "Seraphine, sharp-featured, silver chain at
    // her throat" back to an existing entity whose OWN stored name ("The Woman in the Doorway")
    // doesn't appear anywhere in the new scene's text — so she was never "touched" (see the
    // name-text-search above) and her full canon, including the one field that actually identifies
    // her physically, was never shown at all. Appearance is this app's own designated
    // identity-fingerprint field (see guardAppearanceField and its "fill once, then frozen" note
    // below) — surfacing it for every entity, not just touched ones, is what a name reveal actually
    // needs to be matched against.
    lines.push("", "## Full entity manifest (id — name (type): summary [appearance: ...])");
    for (const entity of entities) {
      const appearance = typeof entity.fields.appearance === "string" ? entity.fields.appearance.trim() : "";
      const appearanceSuffix = appearance ? ` [appearance: ${appearance}]` : "";
      lines.push(`- ${entity.id} — ${entity.name} (${entity.type}): ${entity.summary}${appearanceSuffix}`);
    }
  }

  lines.push("", "## Latest exchange", turnText);

  return { systemPrompt: lines.join("\n"), turnText };
}

async function appendEntityCanon(lines: string[], campaignId: string, entity: Entity): Promise<void> {
  const full = await readEntity(campaignId, entity.id);
  if (!full) return;

  lines.push("", `### ${entity.name} (id: ${entity.id}, type: ${entity.type})`, full.entity.summary);
  const lockedSet = new Set(full.entity.locked);
  if (lockedSet.size > 0) {
    lines.push(`LOCKED fields (never propose changing these): ${[...lockedSet].join(", ")}`);
  }
  for (const [key, value] of Object.entries(full.entity.fields)) {
    lines.push(`- ${key}${lockedSet.has(key) ? " [LOCKED]" : ""}: ${JSON.stringify(value)}`);
  }

  const hidden = await readHiddenSecrets(campaignId, entity.id);
  for (const secret of hidden.secrets) {
    lines.push("", `Hidden secret [id: ${secret.id}]${secret.revealed ? " (already revealed)" : ""}: ${secret.text}`);
    if (secret.countdown) {
      const status =
        secret.countdown.current > 0
          ? ""
          : secret.countdown.deliveredAt
            ? " — at zero, already delivered, nothing further to propose"
            : " — AT ZERO, effect not yet delivered";
      lines.push(
        `  Countdown [id: ${secret.countdown.id}]: ${secret.countdown.current}/${secret.countdown.startValue} ` +
          `— ticks when: ${secret.countdown.tickTrigger}${status}`
      );
    }
    for (const clue of secret.clues) {
      if (clue.status === "unseen") {
        lines.push(`  Clue [id: ${clue.id}] (not yet delivered): ${clue.text}`);
      }
    }
  }
}

/**
 * Appearance is canon the moment it's written, and stays that way — fill once, then frozen. Live
 * bug (castle-desire campaign): a major character was introduced with "pale, nearly colorless
 * eyes" and a silk courtier's dress; extraction recorded her rank and personality but never wrote
 * an `appearance` field, so four scenes later the narrator re-invented her with "green,
 * gold-flecked eyes" and creaking gauntlets — and nothing could catch it, because canon never held
 * her appearance at all to check against. The fix has two halves: capture it the first time it's
 * established (the prompt rule above, in `buildExtractionContext`), and once it's there, refuse to
 * let a later proposal quietly rewrite it. This is the second half — the guard, in code, not just
 * the prompt asking nicely (the same lesson `locked` fields and guarded fields already encode
 * elsewhere in this app: a fact the model must not touch is a fact the code doesn't let it touch).
 *
 * Pure and narrow: it only ever inspects and rewrites the `appearance` key on `proposedFields`.
 * Every other field on the same patch passes through completely untouched regardless of what this
 * returns, wired thinly at the one call site in `runExtraction`.
 */
export function guardAppearanceField(
  existingAppearance: unknown,
  proposedFields: Record<string, unknown> | undefined
): { fields: Record<string, unknown> | undefined; blocked?: { previous: string; proposed: string } } {
  if (!proposedFields || !("appearance" in proposedFields)) return { fields: proposedFields };

  const isEmpty =
    existingAppearance === undefined ||
    existingAppearance === null ||
    (typeof existingAppearance === "string" && existingAppearance.trim() === "");
  if (isEmpty) return { fields: proposedFields };

  // Canon already holds a value. A proposal that merely restates it is a no-op, not a change
  // attempt — only a genuine attempted CHANGE gets blocked and flagged; re-sending the same fact
  // is harmless and shouldn't generate review noise.
  const proposed = proposedFields.appearance;
  if (proposed === existingAppearance) return { fields: proposedFields };

  const rest = Object.fromEntries(Object.entries(proposedFields).filter(([key]) => key !== "appearance"));
  return { fields: rest, blocked: { previous: String(existingAppearance), proposed: String(proposed) } };
}

/**
 * Fire-and-forget from the turn route: diffs the latest exchange against canon and applies
 * safe, lock-respecting updates. Never throws — every outcome (including "nothing to do",
 * malformed JSON, or an upstream failure) is recorded to the extraction log instead, so a
 * failure here can never surface as a player-facing error or block the next turn.
 */
export async function runExtraction(campaignId: string, sceneId: string, aiConfig: AiConfig): Promise<void> {
  const skipped: string[] = [];
  try {
    const context = await buildExtractionContext(campaignId, sceneId);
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
      // Models occasionally wrap JSON in a markdown code fence despite being told not to —
      // strip it defensively before giving up, rather than failing on an easily-recoverable case.
      parsedJson = JSON.parse(stripJsonFence(raw));
    } catch {
      await appendExtractionLog(campaignId, {
        at: nowIso(),
        sceneId,
        status: "invalid-json",
        contradictions: [],
        newEntityProposals: [],
        skipped: [],
        // Local hobby-scale JSONL file, not a size-constrained system — log the whole thing so
        // a failure is actually diagnosable later, rather than a useless truncated fragment.
        error: `Model did not return valid JSON: ${raw}`,
      });
      return;
    }

    const result = {
      entityUpdates: extractValidItems(parsedJson, "entityUpdates", entityPatchProposalSchema, skipped),
      newEntities: extractValidItems(parsedJson, "newEntities", newEntityProposalSchema, skipped),
      relationshipEntries: extractValidItems(parsedJson, "relationshipEntries", relationshipProposalSchema, skipped),
      clueDeliveries: extractValidItems(parsedJson, "clueDeliveries", clueDeliveryProposalSchema, skipped),
      countdownTicks: extractValidItems(parsedJson, "countdownTicks", countdownTickProposalSchema, skipped),
      countdownDeliveries: extractValidItems(parsedJson, "countdownDeliveries", countdownDeliveryProposalSchema, skipped),
      contradictions: extractValidItems(parsedJson, "contradictions", contradictionFlagSchema, skipped),
      inventoryChanges: extractValidItems(parsedJson, "inventoryChanges", inventoryChangeProposalSchema, skipped),
      knowledgeGrants: extractValidItems(parsedJson, "knowledgeGrants", knowledgeGrantProposalSchema, skipped),
    };
    const counts = {
      entityUpdates: 0,
      relationshipEntries: 0,
      clueDeliveries: 0,
      countdownTicks: 0,
      countdownDeliveries: 0,
      inventoryChanges: 0,
      knowledgeGrants: 0,
    };

    for (const patch of result.entityUpdates) {
      const existing = await readEntity(campaignId, patch.entityId);
      if (!existing) {
        skipped.push(`entityUpdates: unknown entity "${patch.entityId}"`);
        continue;
      }

      const { fields: guardedFields, blocked } = guardAppearanceField(existing.entity.fields.appearance, patch.fields);
      if (blocked) {
        // Same treatment as any other self-reported contradiction (see `result.contradictions`
        // below): drafted precisely enough for a human to confirm in one click, never applied
        // automatically. `canonicalText` is what's actually on file; `voidedText` is the rejected
        // proposal, in case the human agrees the entity's appearance genuinely needs updating —
        // that's a deliberate edit at that point, not extraction quietly overwriting canon.
        await addAuditFlag(campaignId, {
          id: generateId("flag"),
          at: nowIso(),
          sceneId,
          kind: "canon-contradiction",
          entityId: patch.entityId,
          description:
            `${existing.entity.name}'s appearance is already established on file — a proposed change ` +
            "was not applied automatically; appearance fills once and is then frozen.",
          voidedText: blocked.proposed,
          canonicalText: blocked.previous,
          status: "open",
        });
      }

      try {
        await applyExtractionPatch(campaignId, patch.entityId, {
          summary: patch.summary,
          tags: patch.tags,
          fields: guardedFields,
          appendToBody: patch.appendToBody,
        });
        counts.entityUpdates++;
      } catch (err) {
        skipped.push(`entityUpdates: ${patch.entityId} — ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Extraction runs again every turn, and a character who hasn't been confirmed or dismissed yet
    // keeps reappearing in the transcript — without this, that produced a fresh flag for the same
    // proposed id on every single turn the player left it pending, stacking up duplicate prompts
    // for one character. Scoped to `open` only: once dismissed, a proposal is a settled "no" (see
    // audit-flag-store.ts) and the character stays prose-only until something re-proposes them
    // fresh; a `confirmed` flag means the entity already exists, which `readEntity` below already
    // catches on its own.
    const openProposalIds = new Set(
      (await listAuditFlags(campaignId))
        .filter((f): f is Extract<AuditFlag, { kind: "new-entity-proposal" }> => f.kind === "new-entity-proposal" && f.status === "open")
        .map((f) => f.entityId)
    );

    const newEntityProposals: NewEntityProposal[] = [];
    for (const proposal of result.newEntities) {
      const existing = await readEntity(campaignId, proposal.id);
      if (existing) {
        skipped.push(`newEntities: "${proposal.id}" already exists — use entityUpdates instead`);
        continue;
      }
      if (openProposalIds.has(proposal.id)) {
        skipped.push(`newEntities: "${proposal.id}" already has an open proposal awaiting confirmation`);
        continue;
      }
      // Same rule as every other automated proposal in this file: a brand-new cast member never
      // becomes durable canon unsupervised — a hallucinated backstory, or a duplicate of someone
      // already improvised in prose, would otherwise sit there permanently. The proposal is
      // persisted as an actionable flag (see audit-flag-store.ts's new-entity-proposal kind);
      // confirming writes the entity, dismissing lets the character stay prose-only.
      await addAuditFlag(campaignId, {
        id: generateId("flag"),
        at: nowIso(),
        sceneId,
        kind: "new-entity-proposal",
        entityId: proposal.id,
        entityType: proposal.type,
        name: proposal.name,
        summary: proposal.summary,
        tags: proposal.tags,
        fields: proposal.fields,
        status: "open",
      });
      openProposalIds.add(proposal.id); // guards against the same batch proposing one id twice
      newEntityProposals.push(proposal);
    }

    for (const rel of result.relationshipEntries) {
      const existing = await readEntity(campaignId, rel.entityId);
      if (!existing) {
        skipped.push(`relationshipEntries: unknown entity "${rel.entityId}"`);
        continue;
      }
      // `subjectId` is who the beat is ABOUT (omitted means the player) — verified against real
      // canon rather than trusted blindly, since an id-shaped typo here would otherwise silently
      // attribute a beat to the wrong character forever. Dropping just the tag (not the whole
      // entry) on a miss keeps the actual narrative beat from being lost over a bad id.
      let subjectId = rel.subjectId;
      if (subjectId && !(await readEntity(campaignId, subjectId))) {
        skipped.push(`relationshipEntries: unknown subjectId "${subjectId}" on entry for "${rel.entityId}"`);
        subjectId = undefined;
      }
      await appendRelationshipEntry(campaignId, rel.entityId, {
        id: generateId("rel"),
        at: nowIso(),
        note: rel.note,
        tags: rel.tags,
        sceneId,
        subjectId,
      });
      counts.relationshipEntries++;
    }

    for (const change of result.inventoryChanges) {
      const existing = await readEntity(campaignId, change.entityId);
      if (!existing) {
        skipped.push(`inventoryChanges: unknown entity "${change.entityId}"`);
        continue;
      }
      await applyInventoryChange(campaignId, change.entityId, change.item, change.change);
      counts.inventoryChanges++;
    }

    for (const grant of result.knowledgeGrants) {
      const existing = await readEntity(campaignId, grant.entityId);
      if (!existing) {
        skipped.push(`knowledgeGrants: unknown entity "${grant.entityId}"`);
        continue;
      }
      const granted = await addKnownBy(campaignId, grant.entityId, grant.field, grant.knower);
      if (granted) {
        counts.knowledgeGrants++;
      } else {
        skipped.push(`knowledgeGrants: field "${grant.field}" on "${grant.entityId}" isn't guarded — nothing to grow`);
      }
    }

    for (const delivery of result.clueDeliveries) {
      const hidden = await readHiddenSecrets(campaignId, delivery.entityId);
      const secret = hidden.secrets.find((s) => s.id === delivery.secretId);
      const clue = secret?.clues.find((c) => c.id === delivery.clueId);
      if (!secret || !clue) {
        skipped.push(`clueDeliveries: unknown secret/clue "${delivery.secretId}/${delivery.clueId}"`);
        continue;
      }
      await markClueStatus(campaignId, delivery.entityId, delivery.secretId, delivery.clueId, delivery.status);
      counts.clueDeliveries++;
    }

    for (const tick of result.countdownTicks) {
      const hidden = await readHiddenSecrets(campaignId, tick.entityId);
      const secret = hidden.secrets.find((s) => s.id === tick.secretId);
      if (!secret?.countdown) {
        skipped.push(`countdownTicks: unknown secret/countdown "${tick.secretId}"`);
        continue;
      }
      await tickCountdown(campaignId, tick.entityId, tick.secretId);
      counts.countdownTicks++;
    }

    for (const delivery of result.countdownDeliveries) {
      const hidden = await readHiddenSecrets(campaignId, delivery.entityId);
      const secret = hidden.secrets.find((s) => s.id === delivery.secretId);
      if (!secret?.countdown || secret.countdown.current > 0) {
        skipped.push(`countdownDeliveries: unknown or not-yet-triggered countdown "${delivery.secretId}"`);
        continue;
      }
      await markCountdownDelivered(campaignId, delivery.entityId, delivery.secretId);
      counts.countdownDeliveries++;
    }

    // Never applied automatically — same rule as everything else in this file. Persisted as an
    // actionable flag (not just logged) so it shows up in the same "Flagged for review" list as
    // pronoun mismatches, with a one-click confirm that promotes it into a real retraction.
    for (const contradiction of result.contradictions) {
      await addAuditFlag(campaignId, {
        id: generateId("flag"),
        at: nowIso(),
        sceneId,
        kind: "canon-contradiction",
        entityId: contradiction.relatedEntityId,
        description: contradiction.description,
        voidedText: contradiction.voidedText,
        canonicalText: contradiction.canonicalText,
        status: "open",
      });
    }

    const logEntry: ExtractionLogEntry = {
      at: nowIso(),
      sceneId,
      status: "applied",
      appliedCounts: counts,
      contradictions: result.contradictions,
      newEntityProposals,
      skipped,
    };
    await appendExtractionLog(campaignId, logEntry);
  } catch (err) {
    await appendExtractionLog(campaignId, {
      at: nowIso(),
      sceneId,
      status: "failed",
      contradictions: [],
      newEntityProposals: [],
      skipped,
      error: err instanceof Error ? err.message : String(err),
    }).catch(() => {
      // If even logging fails, there's nothing more we can safely do here — this must
      // never throw back into the fire-and-forget caller.
    });
  }
}
