import { promises as fs } from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import {
  nowIso,
  sceneMetaSchema,
  turnSchema,
  type Scene,
  type SceneMeta,
  type SceneState,
  type Turn,
} from "@/lib/schema";
import { scenesDir } from "./paths";
import { withCampaignLock } from "./mutex";

function sceneFileName(meta: SceneMeta): string {
  const slug = meta.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return `${String(meta.index).padStart(4, "0")}-${slug || meta.id}.md`;
}

// "Player (OOC)" is its own header, not a role plus a separate marker — this is a plain-text
// transcript meant to be human-readable in Obsidian (see the architecture brief), and a turn's
// OOC-ness has to survive the round trip through disk the same way `role` and `text` already do.
// `role` alone can't carry it (there's no equivalent "GM (OOC)"), so it rides on the header text.
function serializeTurns(turns: Turn[]): string {
  return turns
    .map((t) => {
      const label = t.role === "gm" ? "GM" : t.ooc ? "Player (OOC)" : "Player";
      return `## ${label}\n\n${t.text.trim()}`;
    })
    .join("\n\n");
}

/** Splits the `## GM` / `## Player` / `## Player (OOC)` transcript convention back into turns. */
function parseTurns(body: string): Turn[] {
  const sections = body.split(/^##\s+(GM|Player(?: \(OOC\))?)\s*$/m);
  const turns: Turn[] = [];
  for (let i = 1; i < sections.length; i += 2) {
    const text = sections[i + 1]?.trim() ?? "";
    if (!text) continue;
    const header = sections[i];
    turns.push(
      turnSchema.parse({ role: header.startsWith("GM") ? "gm" : "player", text, ooc: header.includes("(OOC)") })
    );
  }
  return turns;
}

/** Unlocked. Scans scene files for the one whose frontmatter id matches. */
async function findSceneFile(campaignId: string, sceneId: string): Promise<string | undefined> {
  let files: string[];
  try {
    files = await fs.readdir(scenesDir(campaignId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    const raw = await fs.readFile(path.join(scenesDir(campaignId), file), "utf8");
    if (matter(raw).data?.id === sceneId) return file;
  }
  return undefined;
}

export async function readScene(campaignId: string, sceneId: string): Promise<Scene | undefined> {
  const file = await findSceneFile(campaignId, sceneId);
  if (!file) return undefined;
  const raw = await fs.readFile(path.join(scenesDir(campaignId), file), "utf8");
  const parsed = matter(raw);
  return { meta: sceneMetaSchema.parse(parsed.data), turns: parseTurns(parsed.content) };
}

export async function listScenes(campaignId: string): Promise<SceneMeta[]> {
  let files: string[];
  try {
    files = await fs.readdir(scenesDir(campaignId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const metas: SceneMeta[] = [];
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    const raw = await fs.readFile(path.join(scenesDir(campaignId), file), "utf8");
    metas.push(sceneMetaSchema.parse(matter(raw).data));
  }
  return metas.sort((a, b) => a.index - b.index);
}

export async function createScene(
  campaignId: string,
  // `state` is optional here even though it's required on `SceneMeta` itself — the schema fills
  // in the empty default at parse time below, and most callers (an ordinary new scene) have no
  // draft to seed it with.
  meta: Omit<SceneMeta, "extraction" | "state"> & { state?: SceneState },
  turns: Turn[] = []
): Promise<Scene> {
  const validatedMeta = sceneMetaSchema.parse({ ...meta, extraction: "pending" });
  const validatedTurns = turns.map((t) => turnSchema.parse(t));
  await withCampaignLock(campaignId, async () => {
    await fs.mkdir(scenesDir(campaignId), { recursive: true });
    const content = matter.stringify(serializeTurns(validatedTurns), validatedMeta);
    await fs.writeFile(path.join(scenesDir(campaignId), sceneFileName(validatedMeta)), content, "utf8");
  });
  return { meta: validatedMeta, turns: validatedTurns };
}

export async function appendTurn(campaignId: string, sceneId: string, turn: Turn): Promise<Scene> {
  return withCampaignLock(campaignId, async () => {
    const file = await findSceneFile(campaignId, sceneId);
    if (!file) throw new Error(`Unknown scene "${sceneId}"`);
    const filePath = path.join(scenesDir(campaignId), file);
    const parsed = matter(await fs.readFile(filePath, "utf8"));
    const meta = sceneMetaSchema.parse(parsed.data);
    const turns = [...parseTurns(parsed.content), turnSchema.parse(turn)];
    await fs.writeFile(filePath, matter.stringify(serializeTurns(turns), meta), "utf8");
    return { meta, turns };
  });
}

/** Marks the scene fully flushed to disk — extraction must not read a scene until this is set. */
export async function commitScene(campaignId: string, sceneId: string): Promise<Scene> {
  return withCampaignLock(campaignId, async () => {
    const file = await findSceneFile(campaignId, sceneId);
    if (!file) throw new Error(`Unknown scene "${sceneId}"`);
    const filePath = path.join(scenesDir(campaignId), file);
    const parsed = matter(await fs.readFile(filePath, "utf8"));
    const meta = sceneMetaSchema.parse({ ...parsed.data, committedAt: nowIso() });
    const turns = parseTurns(parsed.content);
    await fs.writeFile(filePath, matter.stringify(serializeTurns(turns), meta), "utf8");
    return { meta, turns };
  });
}

/** Irreversibly deletes every scene at or after `fromIndex` — the backing operation for "reset to
 *  a previous scene" in the UI. Callers are responsible for confirming with a human first and for
 *  pointing `activeSceneIndex` somewhere sane afterward (see the scenes/reset route). */
export async function deleteScenesFrom(campaignId: string, fromIndex: number): Promise<number> {
  return withCampaignLock(campaignId, async () => {
    let files: string[];
    try {
      files = await fs.readdir(scenesDir(campaignId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }
    let deleted = 0;
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const filePath = path.join(scenesDir(campaignId), file);
      const raw = await fs.readFile(filePath, "utf8");
      const meta = sceneMetaSchema.safeParse(matter(raw).data);
      if (meta.success && meta.data.index >= fromIndex) {
        await fs.unlink(filePath);
        deleted++;
      }
    }
    return deleted;
  });
}

/**
 * Shallow-merges the result of `update` into the scene's current state — each key it returns
 * fully replaces that field (e.g. a returned `actors` array replaces the old one wholesale).
 *
 * Takes a reducer rather than a plain patch deliberately. Callers that upsert into an existing
 * array (extraction's actor/prop/thread patches) have to compute the replacement from the current
 * state, and computing that *outside* the lock is a lost-update race: extraction reads the scene,
 * spends seconds in an LLM call, then writes — so two overlapping runs would both merge into the
 * same stale base and the later write would silently drop the earlier one's changes. Passing a
 * reducer keeps the read, the merge, and the write inside one lock acquisition, while leaving the
 * merge logic itself in the engine layer where it belongs (and independently testable).
 */
export async function updateSceneState(
  campaignId: string,
  sceneId: string,
  update: (current: SceneState) => Partial<SceneState>
): Promise<Scene> {
  return withCampaignLock(campaignId, async () => {
    const file = await findSceneFile(campaignId, sceneId);
    if (!file) throw new Error(`Unknown scene "${sceneId}"`);
    const filePath = path.join(scenesDir(campaignId), file);
    const parsed = matter(await fs.readFile(filePath, "utf8"));
    const existingMeta = sceneMetaSchema.parse(parsed.data);
    const meta = sceneMetaSchema.parse({
      ...existingMeta,
      state: { ...existingMeta.state, ...update(existingMeta.state) },
    });
    const turns = parseTurns(parsed.content);
    await fs.writeFile(filePath, matter.stringify(serializeTurns(turns), meta), "utf8");
    return { meta, turns };
  });
}

export async function setExtractionStatus(
  campaignId: string,
  sceneId: string,
  status: SceneMeta["extraction"]
): Promise<Scene> {
  return withCampaignLock(campaignId, async () => {
    const file = await findSceneFile(campaignId, sceneId);
    if (!file) throw new Error(`Unknown scene "${sceneId}"`);
    const filePath = path.join(scenesDir(campaignId), file);
    const parsed = matter(await fs.readFile(filePath, "utf8"));
    const meta = sceneMetaSchema.parse({ ...parsed.data, extraction: status });
    const turns = parseTurns(parsed.content);
    await fs.writeFile(filePath, matter.stringify(serializeTurns(turns), meta), "utf8");
    return { meta, turns };
  });
}
