import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { ProviderConfig } from "@/lib/schema";

/**
 * OpenAI and DeepSeek (the providers this app has actually run against — see the cost/caching
 * investigation, 2026-07-17) cache repeated prompt prefixes automatically, with no request changes
 * at all. Anthropic models are the one family that need an explicit `cache_control` marker per
 * content block to get the same discount — so this is the one provider-specific opt-in this app's
 * otherwise-uniform OpenAI-compatible client shape (see client.ts) needs. Reached only through a
 * gateway that passes the field through (OpenRouter does, since Anthropic has no OpenAI-compatible
 * endpoint of its own to hit directly with this client) — every other provider silently ignores an
 * unrecognized field, so sending it costs nothing even if this detection is ever wrong.
 */
export function isAnthropicModel(model: string): boolean {
  const m = model.toLowerCase();
  return m.startsWith("anthropic/") || m.includes("claude");
}

/** Anthropic's cache_control extension on a text content part — not part of the OpenAI SDK's own
 *  types, since no other provider's endpoint has a reason to know about it. */
interface CacheControlTextPart {
  type: "text";
  text: string;
  cache_control: { type: "ephemeral" };
}

/**
 * Wraps `text` in a cache breakpoint for Anthropic-family models; returns it unchanged for every
 * other provider. Only meant for content that's stable across consecutive requests to the same
 * conversation (a system prompt, an already-persisted turn) — marking the newest, still-changing
 * message just writes a cache entry that's never read back, paying the ~1.25x write premium for
 * nothing (see shared prompt-caching guidance: this is a prefix match, and the marker should sit at
 * the boundary where content stops changing, not at the end of whatever's biggest).
 */
export function withCacheBreakpoint(text: string, config: ProviderConfig): string | CacheControlTextPart[] {
  if (!isAnthropicModel(config.model)) return text;
  return [{ type: "text", text, cache_control: { type: "ephemeral" } }];
}

/**
 * Marks the leading system message — the large, mostly-stable canon/briefing block every call site
 * in this app builds first (see turns/route.ts, critic.ts, extraction.ts, scene-state.ts,
 * scene-draft.ts, campaign-draft.ts) — as a cache breakpoint, for Anthropic-family models only.
 * No-op for every other provider, and a no-op (returns `messages` unchanged) if the first message
 * isn't a plain-string system message, which should never happen at any current call site but keeps
 * this safe to call unconditionally rather than asserting.
 */
export function withCachedSystemPrefix(
  messages: ChatCompletionMessageParam[],
  config: ProviderConfig
): ChatCompletionMessageParam[] {
  if (!isAnthropicModel(config.model)) return messages;
  const [first, ...rest] = messages;
  if (!first || first.role !== "system" || typeof first.content !== "string") return messages;
  return [{ role: "system", content: withCacheBreakpoint(first.content, config) }, ...rest];
}
