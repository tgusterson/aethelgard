import { fearStateSchema, nowIso, type FearState } from "@/lib/schema";
import { fearPath } from "./paths";
import { readYamlFile, writeYamlFile } from "./yaml-file";
import { withCampaignLock } from "./mutex";

const EMPTY: FearState = { current: 0, cap: 12, history: [] };

export async function readFear(campaignId: string): Promise<FearState> {
  return (await readYamlFile(fearPath(campaignId), fearStateSchema)) ?? EMPTY;
}

export async function adjustFear(
  campaignId: string,
  delta: number,
  reason: string,
  sceneId?: string
): Promise<FearState> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(fearPath(campaignId), fearStateSchema)) ?? EMPTY;
    const next: FearState = {
      ...existing,
      current: Math.max(0, Math.min(existing.cap, existing.current + delta)),
      history: [...existing.history, { at: nowIso(), delta, reason, sceneId }],
    };
    await writeYamlFile(fearPath(campaignId), fearStateSchema, next);
    return next;
  });
}
