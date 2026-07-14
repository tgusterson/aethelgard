import { listAuditFlags, listExtractionLog, listRolls, listScenes, readCampaign, readRetractions } from "@/lib/store";

/**
 * The data source for both the session log panel and the client's per-turn roll correlation
 * (compare roll counts before/after a turn rather than hacking the streaming protocol).
 * Hobby-scale campaigns (dozens–low hundreds of entities/rolls) — fetching the full log each
 * time is simpler than a paginated/incremental API and fast enough not to matter.
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/log">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const [scenes, rolls, extractionLog, auditFlags, retractionLedger] = await Promise.all([
    listScenes(campaignId),
    listRolls(campaignId),
    listExtractionLog(campaignId),
    listAuditFlags(campaignId),
    readRetractions(campaignId),
  ]);

  return Response.json({ scenes, rolls, extractionLog, auditFlags, retractions: retractionLedger.retractions });
}
