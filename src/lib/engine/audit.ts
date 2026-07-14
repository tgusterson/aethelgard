import type { Entity } from "@/lib/schema";

export type BinaryPronounSet = "she/her" | "he/him";

const PRONOUN_WORDS: Record<BinaryPronounSet, string[]> = {
  "she/her": ["she", "her", "hers", "herself"],
  "he/him": ["he", "him", "his", "himself"],
};

/**
 * Recognizes only the two common binary English pronoun sets. Deliberately does not attempt
 * they/them, it/its, or anything else — those have much higher legitimate generic/ambiguous
 * usage in prose, which would make this check noisy rather than useful. An entity with a
 * locked pronoun value that isn't recognized here is simply never checked, not false-flagged.
 */
function parseBinaryPronounSet(value: string): BinaryPronounSet | undefined {
  const tokens = value.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  if (tokens.some((t) => PRONOUN_WORDS["she/her"].includes(t))) return "she/her";
  if (tokens.some((t) => PRONOUN_WORDS["he/him"].includes(t))) return "he/him";
  return undefined;
}

export interface PronounMismatch {
  entityId: string;
  entityName: string;
  expected: BinaryPronounSet;
  foundWord: string;
  snippet: string;
}

/**
 * Narrow, deterministic, best-effort check — not general coreference resolution. For each
 * entity with a locked `pronouns` field that resolves to a binary he/him or she/her set, scans
 * the text for a pronoun from the OTHER set appearing nearest-following a mention of that
 * entity's name (within a proximity window). This is exactly the failure mode observed live: a
 * locked pronoun field sitting right in context, ignored by the model anyway. No LLM call, no
 * attempt at true pronoun resolution — a cheap, high-precision tripwire for one specific,
 * well-defined mistake.
 */
export function checkPronounConsistency(text: string, entities: Entity[]): PronounMismatch[] {
  interface Mention {
    pos: number;
    entity: Entity;
    set: BinaryPronounSet;
  }

  const mentions: Mention[] = [];
  for (const entity of entities) {
    if (!entity.locked.includes("pronouns")) continue;
    const set = parseBinaryPronounSet(String(entity.fields.pronouns ?? ""));
    if (!set) continue;
    const escapedName = entity.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nameRe = new RegExp(`\\b${escapedName}\\b`, "gi");
    for (const m of text.matchAll(nameRe)) {
      mentions.push({ pos: m.index ?? 0, entity, set });
    }
  }
  if (mentions.length === 0) return [];
  mentions.sort((a, b) => a.pos - b.pos);

  const MAX_DISTANCE = 400;
  const pronounRe = /\b(she|her|hers|herself|he|him|his|himself)\b/gi;
  const mismatches: PronounMismatch[] = [];

  for (const m of text.matchAll(pronounRe)) {
    const pos = m.index ?? 0;
    const word = m[0].toLowerCase();
    const foundSet: BinaryPronounSet = PRONOUN_WORDS["she/her"].includes(word) ? "she/her" : "he/him";

    let nearest: Mention | undefined;
    for (const mention of mentions) {
      if (mention.pos > pos) break;
      if (pos - mention.pos > MAX_DISTANCE) continue;
      nearest = mention;
    }
    if (nearest && nearest.set !== foundSet) {
      mismatches.push({
        entityId: nearest.entity.id,
        entityName: nearest.entity.name,
        expected: nearest.set,
        foundWord: word,
        snippet: text.slice(Math.max(0, pos - 40), pos + 20).trim(),
      });
    }
  }

  // One flag per entity per check — a repeated slip in the same scene doesn't need N near-
  // identical retractions.
  const seen = new Set<string>();
  return mismatches.filter((mm) => {
    if (seen.has(mm.entityId)) return false;
    seen.add(mm.entityId);
    return true;
  });
}
