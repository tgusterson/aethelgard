import { z } from "zod";

/** Base URL + API key + model name is enough to address any OpenAI-compatible endpoint
 *  (Gemini's compat layer, OpenAI itself, OpenRouter, a local Ollama server, etc). */
export const providerConfigSchema = z.object({
  baseUrl: z.string().min(1),
  apiKey: z.string().min(1),
  model: z.string().min(1),
});
export type ProviderConfig = z.infer<typeof providerConfigSchema>;

export const aiConfigSchema = z.object({
  generation: providerConfigSchema,
  /** If unset, extraction mirrors the generation provider — see resolveExtractionConfig. */
  extraction: providerConfigSchema.optional(),
  /**
   * The continuity critic (see engine/critic.ts). Deliberately opt-in with NO fallback: the
   * critic's entire value is judgment, and judgment is the one job the cheap bookkeeping model
   * demonstrably can't do (the deleted self-contradiction checker: 13 flags, 12 false positives).
   * Silently defaulting it to the generation or extraction model would ship a bad critic that
   * poisons the regeneration loop with false rejections — worse than no critic. Point this at the
   * strongest model available, or leave it unset and the gate stays purely deterministic.
   */
  critic: providerConfigSchema.optional(),
  /** Gemini-specific explicit caching (extra_body.cached_content). No-ops on other providers. */
  cacheEnabled: z.boolean().default(false),
});
export type AiConfig = z.infer<typeof aiConfigSchema>;

export function resolveExtractionConfig(config: AiConfig): ProviderConfig {
  return config.extraction ?? config.generation;
}

/** Undefined means the critic is disabled — see the schema note on why there is no fallback. */
export function resolveCriticConfig(config: AiConfig): ProviderConfig | undefined {
  return config.critic;
}

export const GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
