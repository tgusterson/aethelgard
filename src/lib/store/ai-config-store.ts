import { promises as fs } from "node:fs";
import path from "node:path";
import { aiConfigSchema, GEMINI_OPENAI_BASE_URL, type AiConfig } from "@/lib/schema";

const CONFIG_DIR =
  process.env.AETHELGARD_CONFIG_ROOT ?? path.join(/* turbopackIgnore: true */ process.cwd(), "config");
const AI_CONFIG_PATH = path.join(CONFIG_DIR, "ai.json");

export async function readAiConfig(): Promise<AiConfig | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(AI_CONFIG_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return aiConfigSchema.parse(JSON.parse(raw));
}

export async function writeAiConfig(config: AiConfig): Promise<AiConfig> {
  const validated = aiConfigSchema.parse(config);
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.writeFile(AI_CONFIG_PATH, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  return validated;
}

/**
 * First-run convenience only: seeds config/ai.json from env vars if present and no
 * settings file exists yet. The settings screen is the source of truth after that.
 */
export async function readOrSeedAiConfig(): Promise<AiConfig | undefined> {
  const existing = await readAiConfig();
  if (existing) return existing;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return undefined;

  return aiConfigSchema.parse({
    generation: {
      baseUrl: process.env.AI_BASE_URL ?? GEMINI_OPENAI_BASE_URL,
      apiKey,
      model: process.env.AI_MODEL ?? "gemini-flash-latest",
    },
    cacheEnabled: false,
  });
}
