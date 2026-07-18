import { confirmAuditFlag, dismissAuditFlag, readCampaign } from "@/lib/store";

/**
 * Confirming promotes the flag into a real retraction, or — for a new-entity proposal — writes
 * the entity itself (see audit-flag-store.ts). Either way it's the only path by which an
 * automated check (the deterministic pronoun checker, or extraction's own contradiction/new-cast
 * detection) can ever affect future generation, and only with a human in the loop.
 */
export async function PATCH(
  request: Request,
  ctx: RouteContext<"/api/campaigns/[id]/audit-flags/[flagId]">
) {
  const { id: campaignId, flagId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const body = await request.json().catch(() => null);
  const action = body?.action;
  if (action !== "confirm" && action !== "dismiss") {
    return Response.json({ error: 'action must be "confirm" or "dismiss"' }, { status: 400 });
  }

  const flags = action === "confirm" ? await confirmAuditFlag(campaignId, flagId) : await dismissAuditFlag(campaignId, flagId);
  return Response.json({ flags });
}
