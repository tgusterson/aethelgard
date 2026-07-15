import { sceneIdForIndex } from "@/lib/engine";
import { nowIso } from "@/lib/schema";
import { clearPendingSceneDraft, createScene, listScenes, readCampaign, readPendingSceneDraft, updateCampaign } from "@/lib/store";

/**
 * Promotes the pending draft into a real new scene — the only place a scene-draft actually
 * becomes canon, same "propose, human confirms" rule as everywhere else in this app. Creates the
 * scene with the draft as its opening state, makes it the campaign's active scene, and clears the
 * pending draft.
 */
export async function POST(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/scene-draft/accept">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const draft = await readPendingSceneDraft(campaignId);
  if (!draft) {
    return Response.json({ error: "No pending scene draft to accept." }, { status: 400 });
  }

  const scenes = await listScenes(campaignId);
  const nextIndex = scenes.reduce((max, s) => Math.max(max, s.index), -1) + 1;
  const id = sceneIdForIndex(nextIndex);

  const scene = await createScene(campaignId, {
    id,
    index: nextIndex,
    title: draft.purpose || `Scene ${nextIndex + 1}`,
    startedAt: nowIso(),
    state: draft,
  });

  const updated = await updateCampaign(campaignId, { activeSceneIndex: nextIndex });
  await clearPendingSceneDraft(campaignId);

  return Response.json({ scene, campaign: updated });
}
