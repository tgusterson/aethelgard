import { promises as fs } from "node:fs";
import path from "node:path";
import { rollEntrySchema, type RollEntry } from "@/lib/schema";
import { rollsPath } from "./paths";
import { withCampaignLock } from "./mutex";

/** Every roll is logged unconditionally, regardless of immersive/verbose display mode. */
export async function appendRoll(campaignId: string, roll: RollEntry): Promise<void> {
  const validated = rollEntrySchema.parse(roll);
  await withCampaignLock(campaignId, async () => {
    const filePath = rollsPath(campaignId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.appendFile(filePath, `${JSON.stringify(validated)}\n`, "utf8");
  });
}

export async function listRolls(campaignId: string): Promise<RollEntry[]> {
  let raw: string;
  try {
    raw = await fs.readFile(rollsPath(campaignId), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => rollEntrySchema.parse(JSON.parse(line)));
}
