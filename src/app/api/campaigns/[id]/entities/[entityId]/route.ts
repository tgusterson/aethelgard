import { entityTypeSchema, nowIso, type Entity } from "@/lib/schema";
import { deleteEntity, readCampaign, readEntity, writeEntity } from "@/lib/store";

export async function GET(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/entities/[entityId]">) {
  const { id: campaignId, entityId } = await ctx.params;
  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }
  const result = await readEntity(campaignId, entityId);
  if (!result) {
    return Response.json({ error: `Unknown entity "${entityId}"` }, { status: 404 });
  }
  return Response.json(result);
}

/** Full overwrite via `writeEntity` — a deliberate, human-initiated edit made through the UI form,
 * the same tier of trust as hand-editing the markdown file directly. Not extraction's patch path,
 * so it's allowed to touch locked fields (and the `locked` list itself). */
export async function PATCH(request: Request, ctx: RouteContext<"/api/campaigns/[id]/entities/[entityId]">) {
  const { id: campaignId, entityId } = await ctx.params;
  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }
  const existing = await readEntity(campaignId, entityId);
  if (!existing) {
    return Response.json({ error: `Unknown entity "${entityId}"` }, { status: 404 });
  }

  const body = await request.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : existing.entity.name;
  const summary = typeof body?.summary === "string" ? body.summary.trim() : existing.entity.summary;
  if (!name) {
    return Response.json({ error: "name is required" }, { status: 400 });
  }
  if (!summary) {
    return Response.json({ error: "a one-line summary is required" }, { status: 400 });
  }
  const type = entityTypeSchema.safeParse(body?.type).success ? body.type : existing.entity.type;

  const entity: Entity = {
    ...existing.entity,
    type,
    name,
    summary,
    surface: typeof body?.surface === "string" ? body.surface.trim() : existing.entity.surface,
    tags: Array.isArray(body?.tags) ? body.tags.filter((t: unknown) => typeof t === "string") : existing.entity.tags,
    locked: Array.isArray(body?.locked)
      ? body.locked.filter((k: unknown) => typeof k === "string")
      : existing.entity.locked,
    fields: typeof body?.fields === "object" && body.fields !== null ? body.fields : existing.entity.fields,
    competences: Array.isArray(body?.competences) ? body.competences : existing.entity.competences,
    // Same human-edit trust tier as everything else in this route — the app's own `inventoryChanges`
    // mechanism (extraction.ts) applies auto-approved deltas, but a human editing this form directly
    // is allowed to set the list wholesale, same as competences/fields.
    inventory: Array.isArray(body?.inventory) ? body.inventory : existing.entity.inventory,
    pinned: typeof body?.pinned === "boolean" ? body.pinned : existing.entity.pinned,
    isPlayer: typeof body?.isPlayer === "boolean" ? body.isPlayer : existing.entity.isPlayer,
    updatedAt: nowIso(),
  };
  const nextBody = typeof body?.body === "string" ? body.body.trim() : existing.body;

  try {
    await writeEntity(campaignId, entity, nextBody);
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : "invalid entity" }, { status: 400 });
  }
  return Response.json({ entity, body: nextBody });
}

/** Permanent — see entity-store.ts's `deleteEntity` for what this does and doesn't clean up. */
export async function DELETE(_request: Request, ctx: RouteContext<"/api/campaigns/[id]/entities/[entityId]">) {
  const { id: campaignId, entityId } = await ctx.params;
  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }
  const existing = await readEntity(campaignId, entityId);
  if (!existing) {
    return Response.json({ error: `Unknown entity "${entityId}"` }, { status: 404 });
  }
  // The one entity whose disappearance ripples everywhere at once (retrieval, the alias tripwire,
  // headcount math all key off it) — never a click someone actually means, so it's blocked here
  // rather than left to "well, most of the app treats it as optional." Uncheck "player character"
  // first if this is genuinely intended.
  if (existing.entity.isPlayer) {
    return Response.json({ error: "Cannot delete the player character entity. Unmark it as the player character first." }, { status: 400 });
  }

  await deleteEntity(campaignId, entityId);
  return new Response(null, { status: 204 });
}
