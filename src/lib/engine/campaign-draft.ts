import {
  campaignDraftSchema,
  draftEntityProposalSchema,
  resolveExtractionConfig,
  type AiConfig,
  type CampaignDraft,
  type DraftEntityProposal,
} from "@/lib/schema";
import { createClient } from "@/lib/ai/client";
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
    messages: [
      { role: "system", content: buildDraftPrompt(input, revision) },
      { role: "user", content: "Produce the JSON now." },
    ],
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
