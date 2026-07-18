/**
 * Structural fix for a real live bug: an out-of-character player message ("OOC: I am supposed to
 * be Corin") was stored as an ordinary player turn, flowed straight into extraction and
 * scene-state prompts, and got written into canon as a world-fact. The old fix was a prompt rule
 * ("never audit the player's lines") and it failed — a rule is something the model can misread or
 * ignore, not something the pipeline can be built not to see. This makes OOC a fact the app tracks
 * structurally: `Turn.ooc` (see schema/scene.ts) is set once, at the moment a message is stored,
 * and every downstream consumer reads that flag instead of re-guessing from raw text every time.
 *
 * Zero dependencies, safe to import from both the server (the turns route, at write time) and the
 * client (chat-view.tsx, for its own optimistic echo of the player's just-sent message) — see
 * narration-filter.ts for the precedent on why that matters.
 */

export interface OocParseResult {
  /** True when the raw text opened with an OOC marker. */
  ooc: boolean;
  /** The text with the marker (and any whitespace right after it) stripped. Identical to the
   *  input when `ooc` is false — never touched otherwise. */
  text: string;
}

// Anchored to the very start of the message (after stripping only leading whitespace) — "ooc:" or
// "//" appearing mid-sentence or as part of a longer word ("spooc: nonsense", "let's talk ooc:
// later") is not a marker, just those characters occurring in ordinary prose, and must never
// trigger. Case-insensitive so "OOC:", "Ooc:", and "ooc:" are all the same marker.
const OOC_PREFIX = /^(\/\/|ooc:)\s*/i;

export function parseOocPrefix(rawText: string): OocParseResult {
  const trimmedStart = rawText.replace(/^\s+/, "");
  const match = OOC_PREFIX.exec(trimmedStart);
  if (!match) return { ooc: false, text: rawText };
  return { ooc: true, text: trimmedStart.slice(match[0].length) };
}

/** How an OOC player turn's content renders in the narrator's own chat history — wrapped so the
 *  model reads it as the player talking to the GM, not as an in-fiction action to narrate. Used
 *  both for historical turns (buildContextPayload's history mapping) and for the current turn's
 *  trailing message when it's the OOC one (see turns/route.ts) — the live bug was specifically
 *  about the triggering message itself reaching the narrator unwrapped. */
export function wrapOocText(text: string): string {
  return (
    "[Out of character — the player is speaking to you as the GM, not as their character. Do not " +
    "narrate this as an in-fiction action:]\n" +
    text
  );
}
