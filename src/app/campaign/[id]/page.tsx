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

  const scene = await readScene(id, sceneIdForIndex(campaign.activeSceneIndex));

  return (
    <ChatView
      campaignId={campaign.id}
      campaignName={campaign.name}
      sceneTitle={scene?.meta.title ?? `Scene ${campaign.activeSceneIndex + 1}`}
      initialTurns={scene?.turns ?? []}
    />
  );
}
