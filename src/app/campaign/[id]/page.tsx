import { notFound } from "next/navigation";
import { sceneIdForIndex } from "@/lib/engine";
import { readCampaign, readScene } from "@/lib/store";
import { ChatView } from "./chat-view";

// Scene/entity files change on disk outside the build — always read fresh, never prerender.
export const dynamic = "force-dynamic";

export default async function CampaignPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const campaign = await readCampaign(id);
  if (!campaign) notFound();

  const sceneId = sceneIdForIndex(campaign.activeSceneIndex);
  const scene = await readScene(id, sceneId);

  return (
    <ChatView
      campaignId={campaign.id}
      campaignName={campaign.name}
      sceneId={sceneId}
      sceneTitle={scene?.meta.title ?? `Scene ${campaign.activeSceneIndex + 1}`}
      initialTurns={scene?.turns ?? []}
      immersiveModeDefault={campaign.immersiveModeDefault}
    />
  );
}
