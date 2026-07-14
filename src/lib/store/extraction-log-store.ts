import { promises as fs } from "node:fs";
import path from "node:path";
import { extractionLogEntrySchema, type ExtractionLogEntry } from "@/lib/schema";
import { extractionLogPath } from "./paths";
import { withCampaignLock } from "./mutex";

/** The audit trail for background extraction — every run, applied or not, is recorded here. */
export async function appendExtractionLog(campaignId: string, entry: ExtractionLogEntry): Promise<void> {
  const validated = extractionLogEntrySchema.parse(entry);
  await withCampaignLock(campaignId, async () => {
    const filePath = extractionLogPath(campaignId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.appendFile(filePath, `${JSON.stringify(validated)}\n`, "utf8");
  });
}

export async function listExtractionLog(campaignId: string): Promise<ExtractionLogEntry[]> {
  let raw: string;
  try {
    raw = await fs.readFile(extractionLogPath(campaignId), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => extractionLogEntrySchema.parse(JSON.parse(line)));
}
