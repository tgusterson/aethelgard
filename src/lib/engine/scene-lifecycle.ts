import { nowIso, type Campaign, type Scene } from "@/lib/schema";
import { createScene, readScene } from "@/lib/store";

export function sceneIdForIndex(index: number): string {
  return `scene-${String(index).padStart(4, "0")}`;
}

/** Lazily creates the campaign's currently-active scene on first turn. */
export async function getOrCreateActiveScene(campaignId: string, campaign: Campaign): Promise<Scene> {
  const id = sceneIdForIndex(campaign.activeSceneIndex);
  const existing = await readScene(campaignId, id);
  if (existing) return existing;
  return createScene(campaignId, {
    id,
    index: campaign.activeSceneIndex,
    title: `Scene ${campaign.activeSceneIndex + 1}`,
    startedAt: nowIso(),
  });
}
