/**
 * Defense in depth against a weaker model narrating visible game-notes instead of clean prose
 * (observed live: "**Status:**", "**Difficulty:**", "**Lane:**" blocks, sometimes a bare "***"
 * rule). Prompting alone reduces this but doesn't eliminate it. Pure function, safe to import
 * from both the server (before persisting a turn) and the client (before committing the
 * finished turn to the transcript) — see chat-view.tsx and the turns route.
 *
 * Deliberately general rather than a hardcoded keyword list ("Status", "Difficulty", ...): flags
 * any paragraph that's mostly lines starting with a bold "**Label:**" segment, or a bare
 * asterisk rule, since narration is instructed to never use markdown formatting at all — so any
 * paragraph that looks like structured notes is suspect, not just the exact patterns seen so far.
 */

const BOLD_LABEL_LINE = /^\s*(?:[-*]\s+)?\*\*[^*]+\*\*:?\s*/;
const BARE_RULE = /^\*{3,}\s*$/;

// A different leak shape observed live: a single bracketed line of pipe-delimited state, e.g.
// "[T+ 3d 25m | Oakhaven, outside The Iron-Hull | The Hunt (Vaelen) | Thom: steady/guarded]".
// Never an intentional feature — narration prose essentially never wraps a whole line in a single
// pair of brackets with multiple pipe-separated segments, so this is a safe, narrow signal.
const BRACKET_STATE_FOOTER = /^\[[^[\]]*\|[^[\]]*\]$/;

// A plain (no bold label needed) markdown bullet/numbered list line — observed live as a "choose
// your action" menu at the end of a reply, e.g. "- Try to use the blade's light...". The prompt
// explicitly bans this, but that ban alone didn't hold under real narrative pressure, so this
// needs the same deterministic backstop as the other leak shapes.
const LIST_ITEM_LINE = /^\s*(?:[-*•]|\d+[.)])\s+\S/;

export function isLikelyMetaLeak(paragraph: string): boolean {
  const lines = paragraph
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  if (lines.every((l) => BARE_RULE.test(l))) return true;
  if (lines.length === 1 && BRACKET_STATE_FOOTER.test(lines[0])) return true;

  const labelLines = lines.filter((l) => BOLD_LABEL_LINE.test(l));
  if (labelLines.length / lines.length >= 0.5) return true;

  // Require at least 2 list-item lines before treating it as a menu, not a single incidental
  // dash or a numbered reference mid-sentence — narration essentially never has 2+ consecutive
  // list-formatted lines by accident.
  const listLines = lines.filter((l) => LIST_ITEM_LINE.test(l));
  return listLines.length >= 2 && listLines.length / lines.length >= 0.5;
}

export function stripMetaLeaks(text: string): string {
  let cleaned = text
    .split(/\n{2,}/)
    .filter((p) => !isLikelyMetaLeak(p))
    .join("\n\n")
    .trim();

  // The bracketed state footer sometimes rides on the last line of the final paragraph rather
  // than standing alone as its own blank-line-separated block — strip it there too.
  const lines = cleaned.split("\n");
  while (lines.length > 0 && BRACKET_STATE_FOOTER.test(lines[lines.length - 1].trim())) {
    lines.pop();
  }
  cleaned = lines.join("\n").trim();

  // Never return an empty string from a non-empty input — an over-aggressive strip that ate
  // everything is worse than leaving the original text alone.
  return cleaned.length > 0 ? cleaned : text;
}

/**
 * Defense in depth against a model re-narrating text it already wrote earlier in the same reply
 * — observed live after a tool-call round, where the model restated its own pre-roll setup
 * paragraphs verbatim instead of continuing from them. Only strips an EXACT duplicate of an
 * earlier paragraph, never a near-duplicate or paraphrase — legitimate prose essentially never
 * repeats an entire paragraph verbatim, but two paragraphs making a similar point in different
 * words is normal and must never be touched.
 */
export function stripDuplicateParagraphs(text: string): string {
  const paragraphs = text.split(/\n{2,}/);
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const p of paragraphs) {
    const key = p.trim().toLowerCase();
    if (key.length > 0 && seen.has(key)) continue;
    if (key.length > 0) seen.add(key);
    deduped.push(p);
  }
  return deduped.join("\n\n").trim();
}

// Observed live: a provider's tool-calling wire format occasionally leaks its own raw protocol
// tag into the content stream itself (e.g. a stray "</tool_call>" prepended to otherwise-clean
// prose, right around a round that also made a real tool call). These are never legitimate prose
// under any circumstance — strip unconditionally, anywhere in the text, not just at paragraph
// boundaries, since a leaked tag can land mid-line.
const TOOL_CALL_ARTIFACT = /<\/?(?:tool_call|function_call|tool_use)>/gi;

// A worse variant of the same failure, observed live: instead of (or alongside) making a real,
// structured tool call, the model writes the call itself out as visible JSON content — e.g. a
// whole GM turn that's nothing but `{"tool": "roll_duality", "difficulty": 13, "lane": "in-lane"}`.
// The real roll may still have happened via a genuine tool call in an earlier round of the same
// request (see turns/route.ts's round loop) — this is about the text echo, not the mechanic.
// Narrow on purpose (requires the literal "tool":/"name": key up front) since real narration
// essentially never contains a bare JSON object.
const TOOL_CALL_JSON_ECHO =
  /\{\s*"tool"\s*:\s*"[\w-]+"\s*,[^{}]*\}|\{\s*"name"\s*:\s*"[\w-]+"\s*,\s*"arguments"\s*:\s*\{[^{}]*\}\s*\}/g;

export function stripToolCallArtifacts(text: string): string {
  return text.replace(TOOL_CALL_ARTIFACT, "").replace(TOOL_CALL_JSON_ECHO, "").trim();
}

// If every stage above strips its input down to nothing, the original text was never real
// narration to begin with (e.g. a GM turn that was purely a leaked tool-call echo, see
// TOOL_CALL_JSON_ECHO) — persisting or displaying an empty GM turn is worse than telling the
// player plainly that this reply didn't come through and how to recover.
const CLEANING_FAILED_FALLBACK = '*(That reply didn\'t come through cleanly — send "continue" to try again.)*';

/** Single entry point for all narration-cleanup passes — see stripMetaLeaks,
 *  stripDuplicateParagraphs, and stripToolCallArtifacts above for what each specifically guards
 *  against. */
export function cleanNarration(text: string): string {
  const cleaned = stripDuplicateParagraphs(stripMetaLeaks(stripToolCallArtifacts(text)));
  return cleaned.length > 0 || text.trim().length === 0 ? cleaned : CLEANING_FAILED_FALLBACK;
}
