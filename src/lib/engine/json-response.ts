import type { ZodType } from "zod";

/**
 * Explicit output cap for every background JSON pass. Without one, providers fall back to their own
 * default and silently truncate — and a truncated JSON response is not partially useful, it fails
 * to parse and the entire pass is discarded. This was already happening before anyone noticed: six
 * of Hollow Wick's 146 extraction runs logged `invalid-json` with a payload that was plainly valid
 * JSON cut off mid-object, so those turns lost every entity update they'd earned, in silence. The
 * turns route learned this lesson separately for narration (see MAX_RESPONSE_TOKENS there); these
 * passes never did. Generous — these responses are structured and small, and the cost of the cap
 * being too high is nothing, while the cost of it being too low is invisible data loss.
 */
export const MAX_JSON_RESPONSE_TOKENS = 8192;

/** Strips a ```json ... ``` or ``` ... ``` wrapper if present; returns the input unchanged otherwise. */
export function stripJsonFence(raw: string): string {
  const match = raw.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1] : raw;
}

/**
 * Validates one array field of a model's JSON response against its own item schema, keeping
 * whatever items pass and recording the rest as skipped — one bad proposal no longer discards
 * every other valid proposal in the same response, the way a single whole-object schema.safeParse
 * would.
 */
export function extractValidItems<T>(raw: unknown, key: string, itemSchema: ZodType<T>, skipped: string[]): T[] {
  const container = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const arr = container[key];
  if (!Array.isArray(arr)) return [];

  const valid: T[] = [];
  arr.forEach((item, i) => {
    const parsed = itemSchema.safeParse(item);
    if (parsed.success) {
      valid.push(parsed.data);
    } else {
      skipped.push(`${key}[${i}]: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
  });
  return valid;
}
