import { z } from "zod";
import { auditFlagSchema, generateId, nowIso, retractionLedgerSchema, type AuditFlag, type Retraction } from "@/lib/schema";
import { auditFlagsPath, retractionsPath } from "./paths";
import { readYamlFile, writeYamlFile } from "./yaml-file";
import { withCampaignLock } from "./mutex";

const auditFlagFileSchema = z.object({ flags: z.array(auditFlagSchema).default([]) });
type AuditFlagFile = z.infer<typeof auditFlagFileSchema>;

const EMPTY: AuditFlagFile = { flags: [] };

export async function listAuditFlags(campaignId: string): Promise<AuditFlag[]> {
  const file = (await readYamlFile(auditFlagsPath(campaignId), auditFlagFileSchema)) ?? EMPTY;
  return file.flags;
}

export async function addAuditFlag(campaignId: string, flag: AuditFlag): Promise<AuditFlag[]> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(auditFlagsPath(campaignId), auditFlagFileSchema)) ?? EMPTY;
    const next: AuditFlagFile = { flags: [...existing.flags, flag] };
    await writeYamlFile(auditFlagsPath(campaignId), auditFlagFileSchema, next);
    return next.flags;
  });
}

export async function dismissAuditFlag(campaignId: string, flagId: string): Promise<AuditFlag[]> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(auditFlagsPath(campaignId), auditFlagFileSchema)) ?? EMPTY;
    const next: AuditFlagFile = {
      flags: existing.flags.map((f) => (f.id === flagId ? { ...f, status: "dismissed" as const } : f)),
    };
    await writeYamlFile(auditFlagsPath(campaignId), auditFlagFileSchema, next);
    return next.flags;
  });
}

function retractionFromFlag(flag: AuditFlag): Retraction {
  const base = { id: generateId("retraction"), createdAt: nowIso() };
  switch (flag.kind) {
    case "pronoun-mismatch":
      return {
        ...base,
        entityId: flag.entityId,
        voidedText: `${flag.entityName} was referred to as "${flag.foundWord}"`,
        canonicalText: `${flag.entityName}'s pronouns are ${flag.expected} — "${flag.foundWord}" was a mistake.`,
        note: `Confirmed from an auto-flagged pronoun mismatch. Context: "...${flag.snippet}..."`,
      };
    case "canon-contradiction":
      return {
        ...base,
        entityId: flag.entityId,
        voidedText: flag.voidedText,
        canonicalText: flag.canonicalText,
        note: `Confirmed from an auto-flagged canon contradiction: ${flag.description}`,
      };
  }
}

/**
 * The only way a flag can affect future generation: a human confirms it's a real mistake, which
 * promotes it into an actual retraction. Neither the deterministic pronoun check nor extraction's
 * own contradiction-detection ever gets write access to the retraction ledger directly — see the
 * note on auditFlagSchema for why. Writes both files under one lock acquisition (retraction-
 * store's addRetraction isn't reused here, since calling it would take a second, nested lock —
 * see mutex.ts's non-reentrancy note).
 */
export async function confirmAuditFlag(campaignId: string, flagId: string): Promise<AuditFlag[]> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(auditFlagsPath(campaignId), auditFlagFileSchema)) ?? EMPTY;
    const flag = existing.flags.find((f) => f.id === flagId);
    if (!flag) return existing.flags;

    const retraction = retractionFromFlag(flag);
    const existingRetractions = (await readYamlFile(retractionsPath(campaignId), retractionLedgerSchema)) ?? {
      retractions: [],
    };
    await writeYamlFile(retractionsPath(campaignId), retractionLedgerSchema, {
      retractions: [...existingRetractions.retractions, retraction],
    });

    const next: AuditFlagFile = {
      flags: existing.flags.map((f) => (f.id === flagId ? { ...f, status: "confirmed" as const } : f)),
    };
    await writeYamlFile(auditFlagsPath(campaignId), auditFlagFileSchema, next);
    return next.flags;
  });
}
