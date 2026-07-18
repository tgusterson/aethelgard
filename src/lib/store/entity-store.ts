import { promises as fs } from "node:fs";
import matter from "gray-matter";
import { entitySchema, nowIso, type Entity, type Competence, type InventoryItem } from "@/lib/schema";
import { entitiesDir, entityPath, hiddenPath, relationshipPath } from "./paths";
import { withCampaignLock } from "./mutex";

/** Local to this file deliberately — an equivalent identity-key helper already exists in
 *  engine/scene-state.ts, but the store layer must not depend on the engine layer (the import
 *  direction everywhere else in this app is engine -> store, never the reverse). A 2-line pure
 *  function is cheaper to duplicate than to invert that dependency for. Used both for inventory
 *  item identity and for comparing `knownBy` names case/punctuation-insensitively. */
function normalizeKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Every key one inventory item might be matched under — its entity id (if it has one) and its
 *  name — mirroring the identity-matching this app already does for scene actors/props, so
 *  "sir-barthan" and "Sir Barthan" collapse to the same item instead of forking into two entries. */
function inventoryItemKeys(item: { entityId?: string; name: string }): string[] {
  const keys = [normalizeKey(item.name)];
  if (item.entityId) keys.push(normalizeKey(item.entityId));
  return [...new Set(keys.filter(Boolean))];
}

async function rmIfExists(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function serializeEntity(entity: Entity, body: string): string {
  return matter.stringify(body, entity);
}

/** Unlocked read — safe to call freely, including from within another store's locked section. */
export async function readEntity(
  campaignId: string,
  entityId: string
): Promise<{ entity: Entity; body: string } | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(entityPath(campaignId, entityId), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const parsed = matter(raw);
  return { entity: entitySchema.parse(parsed.data), body: parsed.content.trim() };
}

export async function listEntities(campaignId: string): Promise<Entity[]> {
  let files: string[];
  try {
    files = await fs.readdir(entitiesDir(campaignId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const entities: Entity[] = [];
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    const result = await readEntity(campaignId, file.slice(0, -3));
    if (result) entities.push(result.entity);
  }
  return entities.sort((a, b) => a.name.localeCompare(b.name));
}

/** Unlocked — only for callers that already hold the campaign lock (see mutex.ts's
 *  non-reentrancy note), e.g. audit-flag-store.ts confirming a new-entity proposal. */
export async function writeEntityUnlocked(campaignId: string, entity: Entity, body: string): Promise<void> {
  const validated = entitySchema.parse(entity);
  await fs.mkdir(entitiesDir(campaignId), { recursive: true });
  await fs.writeFile(entityPath(campaignId, entity.id), serializeEntity(validated, body), "utf8");
}

/** Full overwrite. Reserved for human-initiated edits (e.g. deliberately changing a locked field). */
export async function writeEntity(campaignId: string, entity: Entity, body: string): Promise<void> {
  await withCampaignLock(campaignId, () => writeEntityUnlocked(campaignId, entity, body));
}

/**
 * Human-initiated, permanent deletion — the same trust tier as `writeEntity`, and the one command
 * in this app's canon model with no undo (a retraction voids text; it never removes a file). Meant
 * for genuine mistakes — a duplicate entity created before a later scene revealed they were the
 * same character as one already on file, an accidental "+ New entity" click — not for a character
 * who's simply left the story, who should stay on file with an updated status instead.
 *
 * Also removes the entity's own per-entity state files (relationship log, hidden secrets) so
 * deleting doesn't leave orphaned state nobody can ever reach again. Deliberately does NOT touch
 * anything that already treats history as a permanent record: audit flags and retractions that
 * reference this id stay exactly as they were, same as a retraction is never un-recorded once
 * confirmed. Scene state actors are matched by name, not by entity id, so they're unaffected
 * either way. A no-op if the entity doesn't already exist, matching every other store function's
 * graceful-missing-file handling.
 */
export async function deleteEntity(campaignId: string, entityId: string): Promise<void> {
  return withCampaignLock(campaignId, async () => {
    await rmIfExists(entityPath(campaignId, entityId));
    await rmIfExists(relationshipPath(campaignId, entityId));
    await rmIfExists(hiddenPath(campaignId, entityId));
  });
}

export class LockedFieldError extends Error {
  constructor(entityId: string, public readonly keys: string[]) {
    super(
      `Refused to modify locked field(s) [${keys.join(", ")}] on entity "${entityId}". ` +
        `Locked fields require an explicit human edit via writeEntity, not an extraction patch.`
    );
    this.name = "LockedFieldError";
  }
}

export interface EntityPatch {
  summary?: string;
  tags?: string[];
  fields?: Record<string, unknown>;
  competences?: Competence[];
  /** Appended to the freeform body. Extraction may only add notes, never rewrite existing prose. */
  appendToBody?: string;
}

/**
 * The only write path extraction is allowed to use. Any patch key listed in
 * the entity's `locked` array is dropped before writing — this is the actual
 * enforcement of field-level canon locks, not just a prompted convention.
 * Pass `rejectOnLockedAttempt: true` to fail loudly instead (useful for the
 * contradiction/AUDIT check, which wants to flag the attempt, not swallow it).
 */
export async function applyExtractionPatch(
  campaignId: string,
  entityId: string,
  patch: EntityPatch,
  options: { rejectOnLockedAttempt?: boolean } = {}
): Promise<Entity> {
  return withCampaignLock(campaignId, async () => {
    const existing = await readEntity(campaignId, entityId);
    if (!existing) throw new Error(`Cannot patch unknown entity "${entityId}"`);
    const { entity, body } = existing;
    const lockedSet = new Set(entity.locked);

    const attemptedLockedKeys = Object.keys(patch.fields ?? {}).filter((k) => lockedSet.has(k));
    if (attemptedLockedKeys.length > 0 && options.rejectOnLockedAttempt) {
      throw new LockedFieldError(entityId, attemptedLockedKeys);
    }

    const nextFields = { ...entity.fields };
    for (const [key, value] of Object.entries(patch.fields ?? {})) {
      if (lockedSet.has(key)) continue;
      nextFields[key] = value;
    }

    const nextEntity: Entity = {
      ...entity,
      summary: patch.summary ?? entity.summary,
      tags: patch.tags ?? entity.tags,
      fields: nextFields,
      competences: patch.competences ?? entity.competences,
      updatedAt: nowIso(),
    };
    const nextBody = patch.appendToBody ? `${body}\n\n${patch.appendToBody}`.trim() : body;

    const validated = entitySchema.parse(nextEntity);
    await fs.mkdir(entitiesDir(campaignId), { recursive: true });
    await fs.writeFile(entityPath(campaignId, entityId), serializeEntity(validated, nextBody), "utf8");
    return validated;
  });
}

/**
 * The only write path for `Entity.inventory` — see `inventoryItemSchema`'s doc (schema/entity.ts)
 * for why this exists as discrete gain/lose deltas rather than a `fields`-style full-list patch.
 * `gained` upserts (matched by `inventoryItemKeys`; a re-proposed item already on file is a no-op,
 * not a duplicate); `lost` removes the matching entry, or no-ops if it was never there. Returns
 * `undefined` if the entity doesn't exist, matching this file's other graceful-missing handling.
 */
export async function applyInventoryChange(
  campaignId: string,
  entityId: string,
  item: Pick<InventoryItem, "entityId" | "name">,
  change: "gained" | "lost"
): Promise<Entity | undefined> {
  return withCampaignLock(campaignId, async () => {
    const existing = await readEntity(campaignId, entityId);
    if (!existing) return undefined;
    const { entity, body } = existing;

    const itemKeys = new Set(inventoryItemKeys(item));
    const alreadyPresent = entity.inventory.some((held) => inventoryItemKeys(held).some((k) => itemKeys.has(k)));

    let nextInventory: InventoryItem[];
    if (change === "gained") {
      // Built with a conditional spread, not `{ entityId: item.entityId, ... }` — an object-literal
      // assignment sets the key even when the value is `undefined` (present-but-undefined, not
      // absent), and the YAML writer this entity is persisted through throws on exactly that shape
      // (same fix as `ratchetActors` in scene-state.ts, for the same reason).
      nextInventory = alreadyPresent
        ? entity.inventory
        : [...entity.inventory, { ...(item.entityId !== undefined ? { entityId: item.entityId } : {}), name: item.name, note: "" }];
    } else {
      nextInventory = entity.inventory.filter((held) => !inventoryItemKeys(held).some((k) => itemKeys.has(k)));
    }

    if (nextInventory === entity.inventory) return entity;

    const validated = entitySchema.parse({ ...entity, inventory: nextInventory, updatedAt: nowIso() });
    await fs.mkdir(entitiesDir(campaignId), { recursive: true });
    await fs.writeFile(entityPath(campaignId, entityId), serializeEntity(validated, body), "utf8");
    return validated;
  });
}

/**
 * Grows a guarded field's `knownBy` list — see `knowledgeGrantProposalSchema`'s doc
 * (schema/extraction.ts) for why this only ever adds, never removes. Returns `undefined` (a no-op)
 * if the entity doesn't exist or `field` isn't currently guarded on it — guarding a field in the
 * first place stays a human-only decision; this only ever grows an already-guarded list.
 */
export async function addKnownBy(
  campaignId: string,
  entityId: string,
  field: string,
  knower: string
): Promise<Entity | undefined> {
  return withCampaignLock(campaignId, async () => {
    const existing = await readEntity(campaignId, entityId);
    if (!existing) return undefined;
    const { entity, body } = existing;

    const guardIndex = entity.guarded.findIndex((g) => g.field === field);
    if (guardIndex === -1) return undefined;

    const guard = entity.guarded[guardIndex];
    const alreadyKnown = guard.knownBy.some((k) => normalizeKey(k) === normalizeKey(knower));
    if (alreadyKnown) return entity;

    const nextGuarded = entity.guarded.map((g, i) => (i === guardIndex ? { ...g, knownBy: [...g.knownBy, knower] } : g));
    const validated = entitySchema.parse({ ...entity, guarded: nextGuarded, updatedAt: nowIso() });
    await fs.mkdir(entitiesDir(campaignId), { recursive: true });
    await fs.writeFile(entityPath(campaignId, entityId), serializeEntity(validated, body), "utf8");
    return validated;
  });
}
