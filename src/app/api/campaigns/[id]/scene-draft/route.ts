import { generateSceneDraft } from "@/lib/engine";
import {
  clearPendingSceneDraft,
  listScenes,
  readCampaign,
  readOrSeedAiConfig,
  readPendingSceneDraft,
  writePendingSceneDraft,
} from "@/lib/store";

/** Fetches the pending scene draft awaiting review at the current scene boundary, if any — see
 *  scene-draft-store.ts. `draft: null` means there's nothing to review right now. */
export async function GET(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/scene-draft">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const draft = (await readPendingSceneDraft(campaignId)) ?? null;
  return Response.json({ draft });
}

/** Regenerates the pending draft from scratch (discarding whatever was there before), grounded in
 *  the campaign's most recent scene. Never touches the actual scene list — only accept does that. */
export async function POST(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/scene-draft">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const aiConfig = await readOrSeedAiConfig();
  if (!aiConfig) {
    return Response.json({ error: "AI provider not configured — visit /settings first." }, { status: 400 });
  }

  const scenes = await listScenes(campaignId);
  const priorSceneId = scenes.length > 0 ? scenes[scenes.length - 1].id : undefined;

  const outcome = await generateSceneDraft(aiConfig, campaignId, campaign, priorSceneId);
  if (!outcome.ok) {
    return Response.json({ error: outcome.error }, { status: 502 });
  }

  await writePendingSceneDraft(campaignId, outcome.result.draft);
  return Response.json({ draft: outcome.result.draft, skipped: outcome.result.skipped });
}

/** Discards the pending draft without creating a scene — the player falls back to the existing
 *  blank "+ New scene" flow. */
export async function DELETE(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/scene-draft">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  await clearPendingSceneDraft(campaignId);
  return Response.json({ ok: true });
}
