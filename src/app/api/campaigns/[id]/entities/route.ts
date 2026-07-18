import { entityTypeSchema, nowIso, slugify, type Entity } from "@/lib/schema";
import { listEntities, readCampaign, readEntity, writeEntity } from "@/lib/store";

/** Full entity list (metadata only, no body) — backs the browser-based "Cast & World" manager. */
export async function GET(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/entities">) {
  const { id: campaignId } = await ctx.params;
  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }
  const entities = await listEntities(campaignId);
  return Response.json({ entities });
}

async function uniqueEntityId(campaignId: string, name: string): Promise<string> {
  const base = slugify(name);
  let candidate = base;
  let suffix = 2;
  while (await readEntity(campaignId, candidate)) {
    candidate = `${base}-${suffix}`;
    suffix++;
  }
  return candidate;
}

/** Creates a new entity through the UI form — the human-authored counterpart to extraction's
 * `newEntities` proposals, so it writes directly via `writeEntity`, not `applyExtractionPatch`. */
export async function POST(request: Request, ctx: RouteContext<"/api/campaigns/[id]/entities">) {
  const { id: campaignId } = await ctx.params;
  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const body = await request.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const summary = typeof body?.summary === "string" ? body.summary.trim() : "";
  if (!name) {
    return Response.json({ error: "name is required" }, { status: 400 });
  }
  if (!summary) {
    return Response.json({ error: "a one-line summary is required" }, { status: 400 });
  }
  const typeResult = entityTypeSchema.safeParse(body?.type);
  if (!typeResult.success) {
    return Response.json({ error: "type must be one of character, item, location, faction, concept" }, { status: 400 });
  }

  const id = await uniqueEntityId(campaignId, name);
  const now = nowIso();
  const entity: Entity = {
    id,
    type: typeResult.data,
    name,
    summary,
    surface: typeof body?.surface === "string" ? body.surface.trim() : "",
    tags: Array.isArray(body?.tags) ? body.tags.filter((t: unknown) => typeof t === "string") : [],
    locked: Array.isArray(body?.locked) ? body.locked.filter((k: unknown) => typeof k === "string") : [],
    guarded: [],
    inventory: [],
    fields: typeof body?.fields === "object" && body.fields !== null ? body.fields : {},
    competences: Array.isArray(body?.competences) ? body.competences : [],
    pinned: typeof body?.pinned === "boolean" ? body.pinned : false,
    isPlayer: typeof body?.isPlayer === "boolean" ? body.isPlayer : false,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await writeEntity(campaignId, entity, typeof body?.body === "string" ? body.body.trim() : "");
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : "invalid entity" }, { status: 400 });
  }
  return Response.json({ entity }, { status: 201 });
}
