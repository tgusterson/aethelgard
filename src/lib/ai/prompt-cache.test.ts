import { describe, expect, it } from "vitest";
import { isAnthropicModel, withCacheBreakpoint, withCachedSystemPrefix } from "./prompt-cache";

const anthropicViaOpenRouter = { baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", model: "anthropic/claude-sonnet-5" };
const deepseek = { baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", model: "deepseek/deepseek-v4-flash" };

describe("isAnthropicModel", () => {
  it("matches OpenRouter's anthropic/ prefix and bare claude names, case-insensitively", () => {
    expect(isAnthropicModel("anthropic/claude-sonnet-5")).toBe(true);
    expect(isAnthropicModel("Claude-Opus-4-8")).toBe(true);
    expect(isAnthropicModel("ANTHROPIC/claude-haiku-4-5")).toBe(true);
  });

  it("does not match other providers, including ones sharing a host with Anthropic traffic", () => {
    expect(isAnthropicModel("deepseek/deepseek-v4-flash")).toBe(false);
    expect(isAnthropicModel("openai/gpt-5")).toBe(false);
    expect(isAnthropicModel("google/gemini-3.1-flash-lite")).toBe(false);
  });
});

describe("withCacheBreakpoint", () => {
  it("returns the text unchanged for a non-Anthropic provider", () => {
    expect(withCacheBreakpoint("some canon text", deepseek)).toBe("some canon text");
  });

  it("wraps the text in an ephemeral cache_control content part for an Anthropic model", () => {
    const result = withCacheBreakpoint("some canon text", anthropicViaOpenRouter);
    expect(result).toEqual([{ type: "text", text: "some canon text", cache_control: { type: "ephemeral" } }]);
  });
});

describe("withCachedSystemPrefix", () => {
  it("leaves messages untouched for a non-Anthropic provider", () => {
    const messages = [
      { role: "system" as const, content: "briefing" },
      { role: "user" as const, content: "hello" },
    ];
    expect(withCachedSystemPrefix(messages, deepseek)).toEqual(messages);
  });

  it("marks only the leading system message for an Anthropic model, leaving the rest untouched", () => {
    const messages = [
      { role: "system" as const, content: "briefing" },
      { role: "user" as const, content: "hello" },
      { role: "assistant" as const, content: "hi there" },
    ];
    const result = withCachedSystemPrefix(messages, anthropicViaOpenRouter);
    expect(result[0]).toEqual({
      role: "system",
      content: [{ type: "text", text: "briefing", cache_control: { type: "ephemeral" } }],
    });
    expect(result[1]).toEqual(messages[1]);
    expect(result[2]).toEqual(messages[2]);
  });

  it("is a no-op if the first message isn't a plain-string system message (defensive)", () => {
    const messages = [{ role: "user" as const, content: "hello" }];
    expect(withCachedSystemPrefix(messages, anthropicViaOpenRouter)).toEqual(messages);
  });

  it("is a no-op on an empty message array", () => {
    expect(withCachedSystemPrefix([], anthropicViaOpenRouter)).toEqual([]);
  });
});
