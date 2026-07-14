import type { ZodType } from "zod";
import {
  clueDeliveryProposalSchema,
  contradictionFlagSchema,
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
  applyExtractionPatch,
  appendExtractionLog,
  appendRelationshipEntry,
  listEntities,
  markClueStatus,
  readEntity,
  readHiddenSecrets,
  readScene,
  tickCountdown,
  writeEntity,
} from "@/lib/store";
import { createClient } from "@/lib/ai/client";

/** Strips a ```json ... ``` or ``` ... ``` wrapper if present; returns the input unchanged otherwise. */
function stripJsonFence(raw: string): string {
  const match = raw.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1] : raw;
}

/**
 * Validates one array field of the extraction response against its own item schema, keeping
 * whatever items pass and recording the rest as skipped — one bad proposal (e.g. an entity with
 * an out-of-enum `type`) no longer discards every other valid proposal in the same response, the
 * way a single whole-object schema.safeParse used to.
 */
function extractValidItems<T>(raw: unknown, key: string, itemSchema: ZodType<T>, skipped: string[]): T[] {
  const container = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const arr = container[key];
  if (!Array.isArray(arr)) return [];

  const valid: T[] = [];
  arr.forEach((item, i) => {
    const parsed = itemSchema.safeParse(item);
    if (parsed.success) {
      valid.push(parsed.data);
    } else {
      skipped.push(`${key}[${i}]: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
  });
  return valid;
}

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
  contradictions: [{ description: "what conflicts with canon", relatedEntityId: "faelen" }],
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
      "this specific scene. Prefer `appendToBody` or a `relationshipEntries` note for scene-specific " +
      "developments instead.",
    "- Never try to overwrite a field marked LOCKED below with a different value — if the scene text " +
      "seems to conflict with a locked fact, report it under `contradictions` instead. (Locked-field " +
      "writes are dropped automatically regardless, but flagging it is still useful.)",
    "- Only mark a clue delivered if the scene text plausibly delivered it: `delivered-seen` if the " +
      "player would have clearly noticed it, `delivered-missed` if it was present but easy to overlook.",
    '- New entity ids must be lowercase-kebab-case derived from the name (e.g. "Old Tomas" -> "old-tomas").',
    '- A new entity\'s `type` must be exactly one of: character, item, location, faction, concept — there ' +
      "is no \"creature\" or \"other\". Use `character` for anything with agency (a monster, spirit, or " +
      "animate force counts), `location` for a place or spatial feature, and `concept` only when nothing " +
      "else fits. An invalid type discards the entire proposal, not just that entity.",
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
      lines.push(
        `  Countdown [id: ${secret.countdown.id}]: ${secret.countdown.current}/${secret.countdown.startValue} ` +
          `— ticks when: ${secret.countdown.tickTrigger}`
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
      contradictions: extractValidItems(parsedJson, "contradictions", contradictionFlagSchema, skipped),
    };
    const counts = {
      entityUpdates: 0,
      newEntities: 0,
      relationshipEntries: 0,
      clueDeliveries: 0,
      countdownTicks: 0,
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
