import { buildCampaignTranscriptDocument, transcriptFilenameStem } from "@/lib/engine";
import { readCampaign } from "@/lib/store";

/** Downloads the entire campaign — every scene, in play order — as one plain-text transcript.
 *  Meant for pasting into another LLM for review, not for re-importing back into the app. */
export async function GET(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/transcript">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const document = await buildCampaignTranscriptDocument(campaignId, campaign);
  const filename = `${transcriptFilenameStem(campaign.name)}-transcript.md`;

  return new Response(document, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
