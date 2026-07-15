import { hiddenSecretFileSchema, nowIso, type HiddenSecret, type HiddenSecretFile, type ClueStatus } from "@/lib/schema";
import { hiddenPath } from "./paths";
import { readYamlFile, writeYamlFile } from "./yaml-file";
import { withCampaignLock } from "./mutex";

function empty(entityId: string): HiddenSecretFile {
  return { entityId, secrets: [] };
}

/** Never surface this to the player-facing view — see the risk note in the file-format spec. */
export async function readHiddenSecrets(campaignId: string, entityId: string): Promise<HiddenSecretFile> {
  return (await readYamlFile(hiddenPath(campaignId, entityId), hiddenSecretFileSchema)) ?? empty(entityId);
}

export async function addHiddenSecret(campaignId: string, secret: HiddenSecret): Promise<HiddenSecretFile> {
  return withCampaignLock(campaignId, async () => {
    const existing =
      (await readYamlFile(hiddenPath(campaignId, secret.entityId), hiddenSecretFileSchema)) ??
      empty(secret.entityId);
    const next: HiddenSecretFile = { entityId: secret.entityId, secrets: [...existing.secrets, secret] };
    await writeYamlFile(hiddenPath(campaignId, secret.entityId), hiddenSecretFileSchema, next);
    return next;
  });
}

/** Advances a secret's countdown by one tick, firing `triggered` at zero. */
export async function tickCountdown(
  campaignId: string,
  entityId: string,
  secretId: string
): Promise<HiddenSecretFile> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(hiddenPath(campaignId, entityId), hiddenSecretFileSchema)) ?? empty(entityId);
    const next: HiddenSecretFile = {
      entityId,
      secrets: existing.secrets.map((s) => {
        if (s.id !== secretId || !s.countdown) return s;
        const current = Math.max(0, s.countdown.current - 1);
        return { ...s, countdown: { ...s.countdown, current, triggered: current === 0 } };
      }),
    };
    await writeYamlFile(hiddenPath(campaignId, entityId), hiddenSecretFileSchema, next);
    return next;
  });
}

/** Marks a triggered countdown's `effectOnZero` as actually narrated — the only thing that stops
 *  retrieval.ts from telling the GM to deliver it again on every subsequent turn. */
export async function markCountdownDelivered(
  campaignId: string,
  entityId: string,
  secretId: string
): Promise<HiddenSecretFile> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(hiddenPath(campaignId, entityId), hiddenSecretFileSchema)) ?? empty(entityId);
    const next: HiddenSecretFile = {
      entityId,
      secrets: existing.secrets.map((s) =>
        s.id !== secretId || !s.countdown ? s : { ...s, countdown: { ...s.countdown, deliveredAt: nowIso() } }
      ),
    };
    await writeYamlFile(hiddenPath(campaignId, entityId), hiddenSecretFileSchema, next);
    return next;
  });
}

export async function markClueStatus(
  campaignId: string,
  entityId: string,
  secretId: string,
  clueId: string,
  status: ClueStatus
): Promise<HiddenSecretFile> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(hiddenPath(campaignId, entityId), hiddenSecretFileSchema)) ?? empty(entityId);
    const next: HiddenSecretFile = {
      entityId,
      secrets: existing.secrets.map((s) =>
        s.id !== secretId
          ? s
          : {
              ...s,
              clues: s.clues.map((c) =>
                c.id !== clueId ? c : { ...c, status, deliveredAt: status === "unseen" ? undefined : nowIso() }
              ),
            }
      ),
    };
    await writeYamlFile(hiddenPath(campaignId, entityId), hiddenSecretFileSchema, next);
    return next;
  });
}

export async function revealSecret(campaignId: string, entityId: string, secretId: string): Promise<HiddenSecretFile> {
  return withCampaignLock(campaignId, async () => {
    const existing = (await readYamlFile(hiddenPath(campaignId, entityId), hiddenSecretFileSchema)) ?? empty(entityId);
    const next: HiddenSecretFile = {
      entityId,
      secrets: existing.secrets.map((s) =>
        s.id !== secretId ? s : { ...s, revealed: true, revealedAt: nowIso() }
      ),
    };
    await writeYamlFile(hiddenPath(campaignId, entityId), hiddenSecretFileSchema, next);
    return next;
  });
}
