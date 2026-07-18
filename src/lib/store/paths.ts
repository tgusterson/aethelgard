import path from "node:path";

export const CAMPAIGNS_ROOT =
  process.env.AETHELGARD_CAMPAIGNS_ROOT ??
  path.join(/* turbopackIgnore: true */ process.cwd(), "campaigns");

export const campaignDir = (campaignId: string) => path.join(CAMPAIGNS_ROOT, campaignId);
export const campaignMetaPath = (campaignId: string) => path.join(campaignDir(campaignId), "campaign.yaml");

export const entitiesDir = (campaignId: string) => path.join(campaignDir(campaignId), "entities");
export const entityPath = (campaignId: string, entityId: string) =>
  path.join(entitiesDir(campaignId), `${entityId}.md`);

export const scenesDir = (campaignId: string) => path.join(campaignDir(campaignId), "scenes");

export const stateDir = (campaignId: string) => path.join(campaignDir(campaignId), "state");
export const retractionsPath = (campaignId: string) => path.join(stateDir(campaignId), "retractions.yaml");
export const fearPath = (campaignId: string) => path.join(stateDir(campaignId), "fear.yaml");
export const rollsPath = (campaignId: string) => path.join(stateDir(campaignId), "rolls.jsonl");
export const extractionLogPath = (campaignId: string) => path.join(stateDir(campaignId), "extraction-log.jsonl");
export const turnLogPath = (campaignId: string) => path.join(stateDir(campaignId), "turn-log.jsonl");
export const auditFlagsPath = (campaignId: string) => path.join(stateDir(campaignId), "audit-flags.yaml");
export const pendingSceneDraftPath = (campaignId: string) =>
  path.join(stateDir(campaignId), "pending-scene-draft.yaml");

export const hiddenDir = (campaignId: string) => path.join(stateDir(campaignId), "hidden");
export const hiddenPath = (campaignId: string, entityId: string) =>
  path.join(hiddenDir(campaignId), `${entityId}.yaml`);

export const relationshipsDir = (campaignId: string) => path.join(stateDir(campaignId), "relationships");
export const relationshipPath = (campaignId: string, entityId: string) =>
  path.join(relationshipsDir(campaignId), `${entityId}.yaml`);
