import { refineCampaignDraft, type RefineTarget } from "@/lib/engine";
import { campaignDraftSchema } from "@/lib/schema";
import { readOrSeedAiConfig } from "@/lib/store";

function parseTarget(body: unknown): RefineTarget | null {
  if (typeof body !== "object" || body === null) return null;
  const t = body as Record<string, unknown>;
  if (t.kind === "field" && (t.field === "description" || t.field === "styleNotes")) {
    return { kind: "field", field: t.field };
  }
  if (t.kind === "entity" && typeof t.entityId === "string" && t.entityId) {
    return { kind: "entity", entityId: t.entityId };
  }
  if (t.kind === "new-entity") {
    return { kind: "new-entity" };
  }
  return null;
}

/**
 * Scoped AI assist for exactly one field or entity within an in-progress campaign draft. Unlike
 * POST /api/campaigns/draft's revision path (which regenerates and returns the entire draft),
 * this only ever returns the one piece it was asked for, so the caller can merge it in without
 * risking anything else the author already wrote. Never persists anything.
 */
export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) {
    return Response.json({ error: "name is required" }, { status: 400 });
  }

  const parsedDraft = campaignDraftSchema.safeParse(body?.draft);
  if (!parsedDraft.success) {
    return Response.json({ error: "a valid draft is required" }, { status: 400 });
  }

  const target = parseTarget(body?.target);
  if (!target) {
    return Response.json(
      { error: 'target must be { kind: "field", field }, { kind: "entity", entityId }, or { kind: "new-entity" }' },
      { status: 400 }
    );
  }

  const instruction = typeof body?.instruction === "string" ? body.instruction.trim() : undefined;

  const aiConfig = await readOrSeedAiConfig();
  if (!aiConfig) {
    return Response.json({ error: "AI provider not configured — visit /settings first." }, { status: 400 });
  }

  const outcome = await refineCampaignDraft(aiConfig, name, parsedDraft.data, target, instruction || undefined);
  if (!outcome.ok) {
    return Response.json({ error: outcome.error }, { status: 502 });
  }
  return Response.json({ result: outcome.result });
}
