import { relationshipLogSchema, type RelationshipEntry, type RelationshipLog } from "@/lib/schema";
import { relationshipPath } from "./paths";
import { readYamlFile, writeYamlFile } from "./yaml-file";
import { withCampaignLock } from "./mutex";

function empty(entityId: string): RelationshipLog {
  return { entityId, entries: [] };
}

export async function readRelationshipLog(campaignId: string, entityId: string): Promise<RelationshipLog> {
  return (await readYamlFile(relationshipPath(campaignId, entityId), relationshipLogSchema)) ?? empty(entityId);
}

export async function appendRelationshipEntry(
  campaignId: string,
  entityId: string,
  entry: RelationshipEntry
): Promise<RelationshipLog> {
  return withCampaignLock(campaignId, async () => {
    const existing =
      (await readYamlFile(relationshipPath(campaignId, entityId), relationshipLogSchema)) ?? empty(entityId);
    const next: RelationshipLog = { entityId, entries: [...existing.entries, entry] };
    await writeYamlFile(relationshipPath(campaignId, entityId), relationshipLogSchema, next);
    return next;
  });
}
