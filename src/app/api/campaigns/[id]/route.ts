import { deleteCampaign, readCampaign, updateCampaign } from "@/lib/store";
import type { Campaign } from "@/lib/schema";

/** Campaign-level settings edit — description/style notes, and the "resume point" scene switch. */
export async function PATCH(request: Request, ctx: RouteContext<"/api/campaigns/[id]">) {
  const { id: campaignId } = await ctx.params;

  const existing = await readCampaign(campaignId);
  if (!existing) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return Response.json({ error: "expected a JSON body" }, { status: 400 });
  }
  const b = body as Record<string, unknown>;

  const patch: Partial<Campaign> = {};
  if (typeof b.name === "string" && b.name.trim()) patch.name = b.name.trim();
  if (typeof b.description === "string") patch.description = b.description;
  if (typeof b.styleNotes === "string") patch.styleNotes = b.styleNotes;
  if (typeof b.immersiveModeDefault === "boolean") patch.immersiveModeDefault = b.immersiveModeDefault;
  if (typeof b.recentSceneWindow === "number") patch.recentSceneWindow = b.recentSceneWindow;
  if (typeof b.activeSceneIndex === "number") patch.activeSceneIndex = b.activeSceneIndex;

  const campaign = await updateCampaign(campaignId, patch);
  return Response.json({ campaign });
}

/** Irreversibly deletes the campaign and everything in it. The client is responsible for
 *  confirming with the human first — this performs the deletion unconditionally once called. */
export async function DELETE(_request: Request, ctx: RouteContext<"/api/campaigns/[id]">) {
  const { id: campaignId } = await ctx.params;

  const existing = await readCampaign(campaignId);
  if (!existing) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  await deleteCampaign(campaignId);
  return new Response(null, { status: 204 });
}
