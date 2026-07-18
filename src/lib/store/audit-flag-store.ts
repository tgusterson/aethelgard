import { z } from "zod";
import { auditFlagSchema, generateId, nowIso, retractionLedgerSchema, type AuditFlag, type Entity, type Retraction } from "@/lib/schema";
import { auditFlagsPath, retractionsPath } from "./paths";
import { readYamlFile, writeYamlFile } from "./yaml-file";
import { withCampaignLock } from "./mutex";
import { writeEntityUnlocked } from "./entity-store";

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

/** Every flag kind except the one that doesn't produce a retraction — see `confirmAuditFlag`,
 *  which branches to `entityFromFlag` before this function ever sees a new-entity proposal. */
type RetractableFlag = Exclude<AuditFlag, { kind: "new-entity-proposal" }>;

function entityFromFlag(flag: Extract<AuditFlag, { kind: "new-entity-proposal" }>): Entity {
  const now = nowIso();
  return {
    id: flag.entityId,
    type: flag.entityType,
    name: flag.name,
    summary: flag.summary,
    tags: flag.tags,
    locked: [],
    guarded: [],
    inventory: [],
    surface: "",
    fields: flag.fields,
    competences: [],
    pinned: false,
    isPlayer: false,
    createdAt: now,
    updatedAt: now,
  };
}

function retractionFromFlag(flag: RetractableFlag): Retraction {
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
    case "coherence-violation": {
      // Prefer the first violation's verbatim quotes when the check that found it has them
      // (currently: only the critic — see CoherenceViolation's doc in coherence-gate.ts). Live
      // bug this fixes: falling back to `detail`/`snippet` unconditionally produced a retraction
      // that voided an entire multi-paragraph reply and "corrected" it with the critic's own
      // analysis prose ("The draft says X, but it was established that Y — ...") — which then
      // gets fed to the narrator verbatim as if it were a narrative fact, not commentary about
      // one. The quoted pair is narrow and actually narration-shaped; `detail` never was.
      const [first] = flag.violations;
      const hasQuotes = first?.conflicting && first?.established;
      return {
        ...base,
        entityId: undefined,
        voidedText: hasQuotes ? first.conflicting! : flag.snippet,
        canonicalText: hasQuotes ? first.established! : flag.violations.map((v) => v.detail).join(" "),
        note:
          `Confirmed from an auto-flagged coherence-gate violation that survived one regeneration retry: ` +
          flag.violations.map((v) => v.rule).join(", "),
      };
    }
  }
}

/**
 * The only way a flag can affect future generation: a human confirms it. For every kind except
 * new-entity-proposal, that promotes the flag into an actual retraction — neither the
 * deterministic pronoun check nor extraction's own contradiction-detection ever gets write access
 * to the retraction ledger directly (see the note on auditFlagSchema for why). A new-entity
 * proposal instead writes a real entity file via `writeEntityUnlocked` — there's nothing to
 * retract on a character's first appearance, only a decision to keep them or let them stay prose.
 * Both branches write under one lock acquisition (retraction-store's addRetraction and
 * entity-store's writeEntity aren't reused here, since calling either would take a second, nested
 * lock — see mutex.ts's non-reentrancy note).
 */
export async function confirmAuditFlag(campaignId: string, flagId: string): Promise<AuditFlag[]> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(auditFlagsPath(campaignId), auditFlagFileSchema)) ?? EMPTY;
    const flag = existing.flags.find((f) => f.id === flagId);
    if (!flag) return existing.flags;

    if (flag.kind === "new-entity-proposal") {
      await writeEntityUnlocked(campaignId, entityFromFlag(flag), "");
    } else {
      const retraction = retractionFromFlag(flag);
      const existingRetractions = (await readYamlFile(retractionsPath(campaignId), retractionLedgerSchema)) ?? {
        retractions: [],
      };
      await writeYamlFile(retractionsPath(campaignId), retractionLedgerSchema, {
        retractions: [...existingRetractions.retractions, retraction],
      });
    }

    const next: AuditFlagFile = {
      flags: existing.flags.map((f) => (f.id === flagId ? { ...f, status: "confirmed" as const } : f)),
    };
    await writeYamlFile(auditFlagsPath(campaignId), auditFlagFileSchema, next);
    return next.flags;
  });
}
