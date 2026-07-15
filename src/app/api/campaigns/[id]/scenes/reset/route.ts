import { deleteScenesFrom, readCampaign, updateCampaign } from "@/lib/store";

/**
 * "Reset to a previous scene": irreversibly deletes every scene at or after `fromIndex` and
 * points the campaign back at the last surviving scene (or a fresh scene 0 if everything was
 * deleted). The client is responsible for confirming with the human first.
 */
export async function POST(request: Request, ctx: RouteContext<"/api/campaigns/[id]/scenes/reset">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const body = await request.json().catch(() => null);
  const fromIndex = typeof body?.fromIndex === "number" ? body.fromIndex : NaN;
  if (!Number.isInteger(fromIndex) || fromIndex < 0) {
    return Response.json({ error: "fromIndex must be a non-negative integer" }, { status: 400 });
  }

  const deleted = await deleteScenesFrom(campaignId, fromIndex);
  const nextActiveIndex = Math.max(0, fromIndex - 1);
  const updated = await updateCampaign(campaignId, { activeSceneIndex: nextActiveIndex });

  return Response.json({ campaign: updated, deletedScenes: deleted });
}
