import { generateOpeningSceneDraft } from "@/lib/engine";
import { campaignDraftSchema } from "@/lib/schema";
import { readOrSeedAiConfig } from "@/lib/store";

/**
 * Regenerates the opening-scene proposal shown alongside a campaign draft, using the draft's
 * current (possibly hand-edited) description and entities as grounding — same "propose, human
 * confirms" pattern as /api/campaigns/draft/refine, just for scene state instead of draft fields.
 * Never persists anything.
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

  const instruction = typeof body?.instruction === "string" ? body.instruction.trim() : undefined;

  const aiConfig = await readOrSeedAiConfig();
  if (!aiConfig) {
    return Response.json({ error: "AI provider not configured — visit /settings first." }, { status: 400 });
  }

  const outcome = await generateOpeningSceneDraft(
    aiConfig,
    name,
    parsedDraft.data.description,
    parsedDraft.data.entities,
    instruction || undefined
  );
  if (!outcome.ok) {
    return Response.json({ error: outcome.error }, { status: 502 });
  }
  return Response.json({ result: outcome.result });
}
