import { promises as fs } from "node:fs";
import path from "node:path";
import { turnLogEntrySchema, type TurnLogEntry } from "@/lib/schema";
import { turnLogPath } from "./paths";
import { withCampaignLock } from "./mutex";

/** The full generation/review trail for every GM turn — see turn-log.ts's schema doc for why this
 *  exists alongside extraction-log.jsonl and audit-flags.yaml rather than folding into either. */
export async function appendTurnLog(campaignId: string, entry: TurnLogEntry): Promise<void> {
  const validated = turnLogEntrySchema.parse(entry);
  await withCampaignLock(campaignId, async () => {
    const filePath = turnLogPath(campaignId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.appendFile(filePath, `${JSON.stringify(validated)}\n`, "utf8");
  });
}

export async function listTurnLog(campaignId: string): Promise<TurnLogEntry[]> {
  let raw: string;
  try {
    raw = await fs.readFile(turnLogPath(campaignId), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => turnLogEntrySchema.parse(JSON.parse(line)));
}
