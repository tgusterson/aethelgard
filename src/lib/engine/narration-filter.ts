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

export function isLikelyMetaLeak(paragraph: string): boolean {
  const lines = paragraph
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  if (lines.every((l) => BARE_RULE.test(l))) return true;

  const labelLines = lines.filter((l) => BOLD_LABEL_LINE.test(l));
  return labelLines.length / lines.length >= 0.5;
}

export function stripMetaLeaks(text: string): string {
  const cleaned = text
    .split(/\n{2,}/)
    .filter((p) => !isLikelyMetaLeak(p))
    .join("\n\n")
    .trim();
  // Never return an empty string from a non-empty input — an over-aggressive strip that ate
  // everything is worse than leaving the original text alone.
  return cleaned.length > 0 ? cleaned : text;
}
