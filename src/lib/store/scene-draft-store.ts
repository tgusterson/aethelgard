import { promises as fs } from "node:fs";
import { sceneStateSchema, type SceneState } from "@/lib/schema";
import { pendingSceneDraftPath } from "./paths";
import { readYamlFile, writeYamlFile } from "./yaml-file";
import { withCampaignLock } from "./mutex";

const pendingSceneDraftFileSchema = sceneStateSchema;

/**
 * A scene-draft awaiting human review at a scene boundary — written after `end_scene` fires (see
 * api/campaigns/[id]/turns/route.ts), read by the review UI, and cleared the moment a human either
 * accepts it (promoting it into a real new scene) or discards it. Same "propose, human confirms"
 * rule as everything else in this app: nothing here is real canon until accepted.
 */
export async function readPendingSceneDraft(campaignId: string): Promise<SceneState | undefined> {
  return readYamlFile(pendingSceneDraftPath(campaignId), pendingSceneDraftFileSchema);
}

export async function writePendingSceneDraft(campaignId: string, draft: SceneState): Promise<void> {
  await withCampaignLock(campaignId, async () => {
    await writeYamlFile(pendingSceneDraftPath(campaignId), pendingSceneDraftFileSchema, draft);
  });
}

export async function clearPendingSceneDraft(campaignId: string): Promise<void> {
  await withCampaignLock(campaignId, async () => {
    await fs.rm(pendingSceneDraftPath(campaignId), { force: true });
  });
}
