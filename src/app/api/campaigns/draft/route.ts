import { generateCampaignDraft, generateOpeningSceneDraft } from "@/lib/engine";
import { campaignDraftSchema, type CampaignDraft } from "@/lib/schema";
import { readOrSeedAiConfig } from "@/lib/store";

/** Generates (body has no `priorDraft`) or revises (body has `priorDraft` + `feedback`) a
 *  campaign draft — see campaign-draft.ts. Never persists anything; that only happens if the
 *  human accepts the draft via POST /api/campaigns. */
export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) {
    return Response.json({ error: "name is required" }, { status: 400 });
  }
  const premise = typeof body?.premise === "string" ? body.premise.trim() : "";
  const brainDump = typeof body?.brainDump === "string" ? body.brainDump.trim() : "";

  let revision: { priorDraft: CampaignDraft; feedback: string } | undefined;
  if (body?.priorDraft) {
    const parsedPriorDraft = campaignDraftSchema.safeParse(body.priorDraft);
    const feedback = typeof body?.feedback === "string" ? body.feedback.trim() : "";
    if (!parsedPriorDraft.success || !feedback) {
      return Response.json({ error: "priorDraft and non-empty feedback are both required to request changes" }, { status: 400 });
    }
    revision = { priorDraft: parsedPriorDraft.data, feedback };
  }

  const aiConfig = await readOrSeedAiConfig();
  if (!aiConfig) {
    return Response.json({ error: "AI provider not configured — visit /settings first." }, { status: 400 });
  }

  const outcome = await generateCampaignDraft(aiConfig, { name, premise, brainDump }, revision);
  if (!outcome.ok) {
    return Response.json({ error: outcome.error }, { status: 502 });
  }

  // Best-effort, non-fatal: a brand-new campaign otherwise starts with empty scene state (see
  // scene-draft.ts) — the GM's very first beat generated exactly as ungrounded as the bug this
  // whole mechanism exists to fix. A failure here shouldn't block the campaign draft itself; the
  // reviewer just sees no opening-scene proposal and can still accept or start play empty.
  const sceneOutcome = await generateOpeningSceneDraft(
    aiConfig,
    name,
    outcome.result.draft.description || premise,
    outcome.result.draft.entities
  );

  return Response.json({
    draft: outcome.result.draft,
    skipped: outcome.result.skipped,
    openingScene: sceneOutcome.ok ? sceneOutcome.result.draft : null,
  });
}
