import OpenAI from "openai";
import type { ProviderConfig } from "@/lib/schema";

/**
 * Base URL + API key + model name addresses any OpenAI-compatible endpoint —
 * Gemini's compat layer, OpenAI itself, OpenRouter, a local Ollama server.
 * Switching providers is editing the config, never this file.
 */
export function createClient(config: ProviderConfig): OpenAI {
  return new OpenAI({ baseURL: config.baseUrl, apiKey: config.apiKey });
}
