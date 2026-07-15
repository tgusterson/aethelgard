import { buildSceneTranscriptDocument, transcriptFilenameStem } from "@/lib/engine";
import { readCampaign, readScene } from "@/lib/store";

/** Downloads a single scene as a plain-text transcript, for pasting into another LLM for review. */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/campaigns/[id]/scenes/[sceneId]/transcript">
) {
  const { id: campaignId, sceneId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const scene = await readScene(campaignId, sceneId);
  if (!scene) {
    return Response.json({ error: `Unknown scene "${sceneId}"` }, { status: 404 });
  }

  const document = buildSceneTranscriptDocument(campaign, scene);
  const filename = `${transcriptFilenameStem(campaign.name)}-scene-${String(scene.meta.index + 1).padStart(2, "0")}.md`;

  return new Response(document, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
