import {
  campaignDraftSchema,
  draftEntityProposalSchema,
  resolveExtractionConfig,
  type AiConfig,
  type CampaignDraft,
  type DraftEntityProposal,
} from "@/lib/schema";
import { createClient } from "@/lib/ai/client";
import { withCachedSystemPrefix } from "@/lib/ai/prompt-cache";
import { MAX_JSON_RESPONSE_TOKENS } from "./json-response";

/** Strips a ```json ... ``` or ``` ... ``` wrapper if present; returns the input unchanged otherwise. */
function stripJsonFence(raw: string): string {
  const match = raw.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1] : raw;
}

const DRAFT_SCHEMA_EXAMPLE = {
  description: "One or two sentences of flavor text the GM sees every turn.",
  styleNotes: "Tone, content boundaries, pacing — leave empty string if nothing was implied.",
  entities: [
    {
      id: "kaeled",
      type: "character",
      name: "Kaeled",
      summary: "An underground archivist, the player's contact in Oakhaven.",
      surface: "Grey-bearded, ink-stained hands, a stoop from decades hunched over ledgers.",
      tags: ["contact"],
      fields: { appearance: "Grey-bearded, ink-stained hands." },
      locked: [],
      competences: [{ domain: "forgery and codes", lane: "in-lane", grounding: "Trained as a scribe for a decade." }],
      body: "Freeform backstory, personality, secrets — as much as the concept supports.",
      pinned: false,
      isPlayer: false,
    },
  ],
};

interface DraftInput {
  name: string;
  premise: string;
  brainDump: string;
}

interface DraftRevision {
  priorDraft: CampaignDraft;
  feedback: string;
}

function buildDraftPrompt(input: DraftInput, revision?: DraftRevision): string {
  const lines: string[] = [
    "You are helping an author draft the starter canon for a brand-new solo RPG campaign, before " +
      "any play has happened. A human will review every entity you propose and can edit, delete, or " +
      "reject any of it before anything is saved — nothing you write here becomes canon automatically.",
    "",
    `Campaign name: ${input.name}`,
    `Premise: ${input.premise || "(none given — infer a workable premise from the notes below.)"}`,
    "",
    "Author's notes (however much or little detail — expand sparse notes with reasonable, coherent " +
      "invention; don't ignore or flatten detailed ones):",
    input.brainDump || "(none given — invent a small, coherent starting cast and setting from the premise alone.)",
    "",
    "Rules:",
    "- Propose a small, focused starter set: the player character if one is described or implied, the " +
      "handful of characters/locations/items actually load-bearing for the opening of the story — not " +
      "an exhaustive world bible. More can be added once play begins.",
    '- New entity ids must be lowercase-kebab-case derived from the name (e.g. "Old Tomas" -> "old-tomas").',
    '- `type` must be exactly one of: character, item, location, faction, concept. Use `character` for ' +
      "anything with agency, `location` for a place, `concept` only when nothing else fits.",
    "- `locked` should list only genuinely foundational, identity-defining fields on that entity (a " +
      "verbatim item description, a true name, a hard rule of the world) — most fields should stay " +
      "unlocked so the story can develop them through play. Leave it empty rather than over-locking.",
    "- Set `isPlayer: true` on at most one entity — the protagonist, if the notes describe or clearly " +
      "imply one. If no protagonist is described, leave every entity's `isPlayer` false rather than " +
      "inventing one arbitrarily.",
    "- Set `pinned: true` only for entities that belong in every scene's context regardless of where " +
      "the story goes — usually just the player character (already covered by isPlayer) and, if useful, " +
      "one `concept`-type entity summarizing worldbuilding ground rules.",
    "- `description` and `styleNotes` are campaign-level, not entity-level — infer them from the notes " +
      "(tone, content boundaries, pacing) even if not stated explicitly; leave styleNotes as an empty " +
      "string if nothing was implied, rather than inventing generic advice.",
    "- `surface` vs `summary`: `surface` is only what a total stranger could plausibly notice at a " +
      "glance — bearing, obvious gear, scars, manner. `summary` is identity, history, and reputation, " +
      "which a stranger has no way to already know. This distinction matters most for the player " +
      "character: their `summary` (archetype, past, vice, profession) is treated as private in play — " +
      "an NPC who has never met them shouldn't be able to identify their trade or history on sight — so " +
      "give the player a `surface` line whenever their notes support one. Leave `surface` empty for an " +
      "entity if nothing about their appearance is actually established.",
    "- Respond with ONLY a JSON object matching this exact shape, no prose, no markdown fences:",
    JSON.stringify(DRAFT_SCHEMA_EXAMPLE, null, 2),
  ];

  if (revision) {
    lines.push(
      "",
      "## Your previous draft",
      JSON.stringify(revision.priorDraft, null, 2),
      "",
      "## The author's requested changes",
      revision.feedback,
      "",
      "Produce a complete, revised draft in the same shape — not a diff. Keep whatever the author didn't " +
        "ask you to change."
    );
  }

  return lines.join("\n");
}

export interface CampaignDraftResult {
  draft: CampaignDraft;
  skipped: string[];
}

/**
 * What a scoped refine call is allowed to touch — unlike `generateCampaignDraft`'s revision path
 * (which regenerates the whole draft and relies on the model to faithfully carry everything else
 * forward), each of these asks for exactly one piece back, so the caller can merge it in knowing
 * nothing else in the draft was ever sent for the model to accidentally drop or paraphrase.
 */
export type RefineTarget =
  | { kind: "field"; field: "description" | "styleNotes" }
  | { kind: "entity"; entityId: string }
  | { kind: "new-entity" };

export type RefineDraftResult =
  | { kind: "field"; value: string }
  | { kind: "entity" | "new-entity"; entity: DraftEntityProposal };

function uniqueDraftEntityId(base: string, existing: DraftEntityProposal[]): string {
  const ids = new Set(existing.map((e) => e.id));
  if (!ids.has(base)) return base;
  let i = 2;
  while (ids.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

function buildRefinePrompt(name: string, draft: CampaignDraft, target: RefineTarget, instruction?: string): string {
  const lines: string[] = [
    `Campaign name: ${name}`,
    "Full current draft, for context only. Everything in it except what your job is described as " +
      "below stays exactly as shown — you are not regenerating the draft, only the one piece asked for:",
    JSON.stringify(draft, null, 2),
    "",
    instruction
      ? `The author's specific instruction: ${instruction}`
      : "The author gave no specific instruction beyond the request below — use your judgment.",
    "",
  ];

  if (target.kind === "field") {
    const label = target.field === "description" ? "campaign premise/description" : "style notes";
    lines.push(
      `Your ONLY job: rewrite or flesh out the ${label} (the "${target.field}" field above).`,
      `Respond with ONLY a JSON object of this exact shape: { "value": "the revised ${target.field} text" }`,
      "No prose, no markdown fences, nothing else in the object."
    );
  } else if (target.kind === "entity") {
    const entity = draft.entities.find((e) => e.id === target.entityId);
    lines.push(
      `Your ONLY job: revise or flesh out this ONE entity (id "${target.entityId}") — every other entity ` +
        "and every other field in the draft above is unaffected by this call; do not echo them back.",
      entity ? JSON.stringify(entity, null, 2) : "(not found above — treat this as a fresh entity with this id.)",
      "",
      'Respond with ONLY a JSON object of this exact shape: { "entity": <the full revised entity, same ' +
        'shape as entities in the draft above> }. Keep its "id" exactly as given above.'
    );
  } else {
    lines.push(
      "Your ONLY job: propose ONE new entity that fits naturally alongside the draft above and doesn't " +
        "duplicate anyone already in it.",
      'Respond with ONLY a JSON object of this exact shape: { "entity": <one new entity, same shape as ' +
        'entities in the draft above> }. `id` must be a new lowercase-kebab-case slug not already used above.'
    );
  }

  return lines.join("\n");
}

/**
 * Scoped AI assist for exactly one field or entity in an in-progress campaign draft — the fix for
 * `generateCampaignDraft`'s revision path silently dropping/paraphrasing whatever the author didn't
 * ask about. Never touches storage, same as `generateCampaignDraft`.
 */
export async function refineCampaignDraft(
  aiConfig: AiConfig,
  name: string,
  draft: CampaignDraft,
  target: RefineTarget,
  instruction?: string
): Promise<{ ok: true; result: RefineDraftResult } | { ok: false; error: string }> {
  const config = resolveExtractionConfig(aiConfig);
  const client = createClient(config);

  const completion = await client.chat.completions.create({
    model: config.model,
    response_format: { type: "json_object" },
    max_tokens: MAX_JSON_RESPONSE_TOKENS,
    messages: withCachedSystemPrefix(
      [
        { role: "system", content: buildRefinePrompt(name, draft, target, instruction) },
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

  if (target.kind === "field") {
    if (typeof container.value !== "string") {
      return { ok: false, error: `Model did not return a "value" string: ${raw}` };
    }
    return { ok: true, result: { kind: "field", value: container.value } };
  }

  const parsedEntity = draftEntityProposalSchema.safeParse(container.entity);
  if (!parsedEntity.success) {
    return { ok: false, error: `Model did not return a valid entity: ${parsedEntity.error.issues[0]?.message ?? "invalid"}` };
  }

  const entity =
    target.kind === "entity"
      ? { ...parsedEntity.data, id: target.entityId } // never let the model rename/orphan the entity being edited
      : { ...parsedEntity.data, id: uniqueDraftEntityId(parsedEntity.data.id, draft.entities) };

  return { ok: true, result: { kind: target.kind, entity } };
}

/**
 * Generates (or revises, when `revision` is given) a proposed campaign draft — starter entities
 * plus description/styleNotes — via the extraction-tier model, since this is a structured-JSON
 * authoring task, not narrative prose. Never touches storage; the caller persists only after a
 * human accepts (see /api/campaigns' `entities` handling).
 */
export async function generateCampaignDraft(
  aiConfig: AiConfig,
  input: DraftInput,
  revision?: DraftRevision
): Promise<{ ok: true; result: CampaignDraftResult } | { ok: false; error: string }> {
  const config = resolveExtractionConfig(aiConfig);
  const client = createClient(config);

  const completion = await client.chat.completions.create({
    model: config.model,
    response_format: { type: "json_object" },
    max_tokens: MAX_JSON_RESPONSE_TOKENS,
    messages: withCachedSystemPrefix(
      [
        { role: "system", content: buildDraftPrompt(input, revision) },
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
  const entities: DraftEntityProposal[] = Array.isArray(container.entities)
    ? container.entities.flatMap((item, i) => {
        const parsed = draftEntityProposalSchema.safeParse(item);
        if (parsed.success) return [parsed.data];
        skipped.push(`entities[${i}]: ${parsed.error.issues[0]?.message ?? "invalid"}`);
        return [];
      })
    : [];

  const draft = campaignDraftSchema.parse({
    description: typeof container.description === "string" ? container.description : "",
    styleNotes: typeof container.styleNotes === "string" ? container.styleNotes : "",
    entities,
  });

  return { ok: true, result: { draft, skipped } };
}
