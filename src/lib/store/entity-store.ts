import { promises as fs } from "node:fs";
import matter from "gray-matter";
import { entitySchema, nowIso, type Entity, type Competence } from "@/lib/schema";
import { entitiesDir, entityPath } from "./paths";
import { withCampaignLock } from "./mutex";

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

/** Full overwrite. Reserved for human-initiated edits (e.g. deliberately changing a locked field). */
export async function writeEntity(campaignId: string, entity: Entity, body: string): Promise<void> {
  const validated = entitySchema.parse(entity);
  await withCampaignLock(campaignId, async () => {
    await fs.mkdir(entitiesDir(campaignId), { recursive: true });
    await fs.writeFile(entityPath(campaignId, entity.id), serializeEntity(validated, body), "utf8");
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
