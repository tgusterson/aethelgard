import { transcriptFilenameStem } from "@/lib/engine";
import { listTurnLog, readCampaign } from "@/lib/store";

/** Downloads the full generation/review audit trail (see turn-log.ts) as raw JSONL — one entry
 *  per GM turn, including rejected first drafts a retry discarded. Meant for pasting into another
 *  LLM to audit a scene, not for re-importing back into the app. */
export async function GET(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/turn-log">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const entries = await listTurnLog(campaignId);
  const document = entries.map((entry) => JSON.stringify(entry)).join("\n");
  const filename = `${transcriptFilenameStem(campaign.name)}-turn-log.jsonl`;

  return new Response(document, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
