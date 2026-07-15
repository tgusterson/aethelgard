import {
  clueDeliveryProposalSchema,
  contradictionFlagSchema,
  countdownDeliveryProposalSchema,
  countdownTickProposalSchema,
  entityPatchProposalSchema,
  generateId,
  newEntityProposalSchema,
  nowIso,
  relationshipProposalSchema,
  resolveExtractionConfig,
  type AiConfig,
  type Entity,
  type ExtractionLogEntry,
} from "@/lib/schema";
import {
  addAuditFlag,
  applyExtractionPatch,
  appendExtractionLog,
  appendRelationshipEntry,
  listEntities,
  markClueStatus,
  markCountdownDelivered,
  readEntity,
  readHiddenSecrets,
  readScene,
  tickCountdown,
  writeEntity,
} from "@/lib/store";
import { createClient } from "@/lib/ai/client";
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
  relationshipEntries: [{ entityId: "faelen", note: "what happened between them", tags: [] }],
  clueDeliveries: [{ entityId: "faelen", secretId: "secret-id", clueId: "clue-id", status: "delivered-seen" }],
  countdownTicks: [{ entityId: "faelen", secretId: "secret-id" }],
  countdownDeliveries: [{ entityId: "faelen", secretId: "secret-id" }],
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
  const relevantTurns = scene.turns.slice(Math.max(0, gmIndex - 1), gmIndex + 1);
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
      "doing/holding/suffering something, or a snapshot of a moment in this scene: the app tracks " +
      "where people are, what they're doing, and what they're carrying separately and automatically, " +
      "and a body full of stale \"currently\" lines makes an entity read as being in six contradictory " +
      "states at once. If a detail will be untrue in an hour's play, it does not belong here at all.",
    "- `relationshipEntries` is the running history between the player and one specific NPC — this is " +
      "where a scene-specific observation, deduction, or exchange belongs, never in `appendToBody`. " +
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
      "existing entity's id (e.g. append the new detail via `appendToBody`), or a `relationshipEntries` " +
      "note. Only propose a new entity for something genuinely not on the manifest.",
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
    lines.push("", "## Full entity manifest (id — name (type): summary)");
    for (const entity of entities) {
      lines.push(`- ${entity.id} — ${entity.name} (${entity.type}): ${entity.summary}`);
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
      messages: [
        { role: "system", content: context.systemPrompt },
        { role: "user", content: "Produce the JSON now." },
      ],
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
    };
    const counts = {
      entityUpdates: 0,
      newEntities: 0,
      relationshipEntries: 0,
      clueDeliveries: 0,
      countdownTicks: 0,
      countdownDeliveries: 0,
    };

    for (const patch of result.entityUpdates) {
      const existing = await readEntity(campaignId, patch.entityId);
      if (!existing) {
        skipped.push(`entityUpdates: unknown entity "${patch.entityId}"`);
        continue;
      }
      try {
        await applyExtractionPatch(campaignId, patch.entityId, {
          summary: patch.summary,
          tags: patch.tags,
          fields: patch.fields,
          appendToBody: patch.appendToBody,
        });
        counts.entityUpdates++;
      } catch (err) {
        skipped.push(`entityUpdates: ${patch.entityId} — ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (const proposal of result.newEntities) {
      const existing = await readEntity(campaignId, proposal.id);
      if (existing) {
        skipped.push(`newEntities: "${proposal.id}" already exists — use entityUpdates instead`);
        continue;
      }
      const entity: Entity = {
        id: proposal.id,
        type: proposal.type,
        name: proposal.name,
        summary: proposal.summary,
        tags: proposal.tags,
        locked: [],
        fields: proposal.fields,
        competences: [],
        pinned: false,
        isPlayer: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      await writeEntity(campaignId, entity, "");
      counts.newEntities++;
    }

    for (const rel of result.relationshipEntries) {
      const existing = await readEntity(campaignId, rel.entityId);
      if (!existing) {
        skipped.push(`relationshipEntries: unknown entity "${rel.entityId}"`);
        continue;
      }
      await appendRelationshipEntry(campaignId, rel.entityId, {
        id: generateId("rel"),
        at: nowIso(),
        note: rel.note,
        tags: rel.tags,
        sceneId,
      });
      counts.relationshipEntries++;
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
      skipped,
    };
    await appendExtractionLog(campaignId, logEntry);
  } catch (err) {
    await appendExtractionLog(campaignId, {
      at: nowIso(),
      sceneId,
      status: "failed",
      contradictions: [],
      skipped,
      error: err instanceof Error ? err.message : String(err),
    }).catch(() => {
      // If even logging fails, there's nothing more we can safely do here — this must
      // never throw back into the fire-and-forget caller.
    });
  }
}
