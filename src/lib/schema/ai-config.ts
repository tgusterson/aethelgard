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
  /** Gemini-specific explicit caching (extra_body.cached_content). No-ops on other providers. */
  cacheEnabled: z.boolean().default(false),
});
export type AiConfig = z.infer<typeof aiConfigSchema>;

export function resolveExtractionConfig(config: AiConfig): ProviderConfig {
  return config.extraction ?? config.generation;
}

export const GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
