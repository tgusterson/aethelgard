import type { ReactNode } from "react";

// Renders "*italic*" and "**bold**" as real emphasis instead of showing literal asterisks — the
// GM uses these for genuine literary stress (a single emphasized word, an otherworldly voice
// rendered in bold), not just structural noise, so cleanNarration (see narration-filter.ts)
// deliberately leaves this markdown syntax in the canonical text for this to render rather than
// stripping it.
const EMPHASIS_PATTERN = /\*\*([^*]+)\*\*|\*([^*\n]+)\*/g;

export function renderEmphasis(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  for (const match of text.matchAll(EMPHASIS_PATTERN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) nodes.push(text.slice(lastIndex, index));
    if (match[1] !== undefined) {
      nodes.push(<strong key={key++}>{match[1]}</strong>);
    } else if (match[2] !== undefined) {
      nodes.push(<em key={key++}>{match[2]}</em>);
    }
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}
