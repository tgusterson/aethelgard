import { retractionLedgerSchema, type Retraction, type RetractionLedger } from "@/lib/schema";
import { retractionsPath } from "./paths";
import { readYamlFile, writeYamlFile } from "./yaml-file";
import { withCampaignLock } from "./mutex";

const EMPTY: RetractionLedger = { retractions: [] };

export async function readRetractions(campaignId: string): Promise<RetractionLedger> {
  return (await readYamlFile(retractionsPath(campaignId), retractionLedgerSchema)) ?? EMPTY;
}

export async function addRetraction(campaignId: string, retraction: Retraction): Promise<RetractionLedger> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(retractionsPath(campaignId), retractionLedgerSchema)) ?? EMPTY;
    const next: RetractionLedger = { retractions: [...existing.retractions, retraction] };
    await writeYamlFile(retractionsPath(campaignId), retractionLedgerSchema, next);
    return next;
  });
}
