import { createCampaign, createScene, readCampaign, writeEntity } from "@/lib/store";
import { draftEntityProposalSchema, nowIso, sceneStateSchema, slugify } from "@/lib/schema";

async function uniqueCampaignId(name: string): Promise<string> {
  const base = slugify(name);
  let candidate = base;
  let suffix = 2;
  while (await readCampaign(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix++;
  }
  return candidate;
}

/** Creates a campaign and its first scene in one request — the browser-based counterpart to
 * hand-authoring a campaign.yaml and running the import CLI. An optional `entities` array (the
 * shape produced by /api/campaigns/draft, after human review) seeds starter canon in the same
 * request — see campaign-draft.ts for why the LLM is trusted to propose `locked` here even though
 * it never is during live play. An optional `openingScene` (also from /api/campaigns/draft, same
 * review step) seeds the first scene's state — see scene-draft.ts's generateOpeningSceneDraft for
 * why a fresh campaign otherwise starts with the GM's opening beat generated ungrounded. Either
 * one silently no-ops if malformed rather than failing the whole campaign creation over it. */
export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) {
    return Response.json({ error: "name is required" }, { status: 400 });
  }

  const id = await uniqueCampaignId(name);
  const now = nowIso();
  const campaign = await createCampaign({
    id,
    name,
    description: typeof body?.description === "string" ? body.description.trim() : "",
    styleNotes: typeof body?.styleNotes === "string" ? body.styleNotes.trim() : "",
    createdAt: now,
    updatedAt: now,
    immersiveModeDefault: typeof body?.immersiveModeDefault === "boolean" ? body.immersiveModeDefault : true,
    recentSceneWindow: 3,
    activeSceneIndex: 0,
  });

  const parsedOpeningScene = sceneStateSchema.safeParse(body?.openingScene);
  await createScene(id, {
    id: "scene-0000",
    index: 0,
    title: "Scene 1",
    startedAt: now,
    ...(parsedOpeningScene.success ? { state: parsedOpeningScene.data } : {}),
  });

  if (Array.isArray(body?.entities)) {
    for (const raw of body.entities) {
      const parsed = draftEntityProposalSchema.safeParse(raw);
      if (!parsed.success) continue; // Silently skip anything malformed rather than failing the whole campaign.
      const { body: entityBody, ...rest } = parsed.data;
      await writeEntity(id, { ...rest, guarded: [], inventory: [], createdAt: now, updatedAt: now }, entityBody);
    }
  }

  return Response.json({ campaign }, { status: 201 });
}
