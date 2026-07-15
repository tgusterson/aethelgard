import { promises as fs } from "node:fs";
import { campaignSchema, nowIso, type Campaign } from "@/lib/schema";
import {
  CAMPAIGNS_ROOT,
  campaignDir,
  campaignMetaPath,
  entitiesDir,
  hiddenDir,
  relationshipsDir,
  scenesDir,
  stateDir,
} from "./paths";
import { readYamlFile, writeYamlFile } from "./yaml-file";
import { withCampaignLock } from "./mutex";

export async function readCampaign(campaignId: string): Promise<Campaign | undefined> {
  return readYamlFile(campaignMetaPath(campaignId), campaignSchema);
}

export async function listCampaigns(): Promise<Campaign[]> {
  let dirs: string[];
  try {
    dirs = await fs.readdir(CAMPAIGNS_ROOT);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const campaigns: Campaign[] = [];
  for (const dir of dirs) {
    const campaign = await readCampaign(dir);
    if (campaign) campaigns.push(campaign);
  }
  return campaigns.sort((a, b) => a.name.localeCompare(b.name));
}

export async function createCampaign(campaign: Campaign): Promise<Campaign> {
  const validated = campaignSchema.parse(campaign);
  return withCampaignLock(campaign.id, async () => {
    if (await readCampaign(campaign.id)) {
      throw new Error(`Campaign "${campaign.id}" already exists`);
    }
    for (const dir of [
      campaignDir(campaign.id),
      entitiesDir(campaign.id),
      scenesDir(campaign.id),
      stateDir(campaign.id),
      hiddenDir(campaign.id),
      relationshipsDir(campaign.id),
    ]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await writeYamlFile(campaignMetaPath(campaign.id), campaignSchema, validated);
    return validated;
  });
}

export async function updateCampaign(campaignId: string, patch: Partial<Campaign>): Promise<Campaign> {
  return withCampaignLock(campaignId, async () => {
    const existing = await readCampaign(campaignId);
    if (!existing) throw new Error(`Unknown campaign "${campaignId}"`);
    const next = campaignSchema.parse({ ...existing, ...patch, updatedAt: nowIso() });
    await writeYamlFile(campaignMetaPath(campaignId), campaignSchema, next);
    return next;
  });
}

/** Irreversibly removes the campaign's entire directory — entities, scenes, state, everything.
 *  Callers are responsible for confirming with a human first; this performs no confirmation of
 *  its own. */
export async function deleteCampaign(campaignId: string): Promise<void> {
  await withCampaignLock(campaignId, async () => {
    await fs.rm(campaignDir(campaignId), { recursive: true, force: true });
  });
}
