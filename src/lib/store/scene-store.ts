import { promises as fs } from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { nowIso, sceneMetaSchema, turnSchema, type Scene, type SceneMeta, type Turn } from "@/lib/schema";
import { scenesDir } from "./paths";
import { withCampaignLock } from "./mutex";

function sceneFileName(meta: SceneMeta): string {
  const slug = meta.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return `${String(meta.index).padStart(4, "0")}-${slug || meta.id}.md`;
}

function serializeTurns(turns: Turn[]): string {
  return turns.map((t) => `## ${t.role === "gm" ? "GM" : "Player"}\n\n${t.text.trim()}`).join("\n\n");
}

/** Splits the `## GM` / `## Player` transcript convention back into turns. */
function parseTurns(body: string): Turn[] {
  const sections = body.split(/^##\s+(GM|Player)\s*$/m);
  const turns: Turn[] = [];
  for (let i = 1; i < sections.length; i += 2) {
    const text = sections[i + 1]?.trim() ?? "";
    if (!text) continue;
    turns.push(turnSchema.parse({ role: sections[i] === "GM" ? "gm" : "player", text }));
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

export async function createScene(campaignId: string, meta: Omit<SceneMeta, "extraction">, turns: Turn[] = []): Promise<Scene> {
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
