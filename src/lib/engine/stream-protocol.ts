/**
 * The wire protocol between the turns route and the client for one buffered GM turn.
 *
 * Before this existed, the route streamed narration tokens as they generated and the client
 * rendered them live, committing whatever had accumulated once the stream closed. Once the
 * continuity critic landed (see critic.ts, wired into turns/route.ts's gate block), the turn
 * actually persisted can be a REGENERATED reply that differs from every token the client watched
 * stream in — and the client had no way to learn the final text at all, so it was showing the
 * player a reply that might not be the one that actually happened.
 *
 * The fix: stop treating the token stream as the thing to render. The HTTP connection stays a
 * stream (long generations still need the open connection to avoid a request timeout, and the
 * existing mid-stream failure notices still ride it), but the CONTENT model changes — tokens are
 * a liveness/progress signal only, never rendered, and the only text the client ever actually
 * commits to the transcript is the final, reviewed payload the server appends once review
 * settles. Text the player has read can never change after the fact; that guarantee is worth
 * more than watching tokens arrive.
 *
 * Sentinels are wrapped in the ASCII record-separator control character (U+001E), doubled, so
 * they can never occur in ordinary narration — no model output, however pathological, legitimately
 * contains raw control characters. `stripSentinels` (applied server-side to every model delta, see
 * turns/route.ts) is the actual enforcement of that, not just a convention that hopes the model
 * never says the words "AETHELGARD-FINAL". Keep the \u escapes exactly as written below — never
 * paste a raw control character into source, where it would be invisible and impossible to diff.
 *
 * Zero dependencies, shared verbatim by both the server (turns/route.ts, via the `@/lib/engine`
 * barrel) and the client (chat-view.tsx, imported by direct submodule path — see the comment above
 * chat-view's narration-filter import for why: that barrel also re-exports server-only modules
 * that pull in Node's fs and would break the client bundle).
 */

export const FINAL_SENTINEL = "AETHELGARD-FINAL";
const STATUS_PREFIX = "AETHELGARD-STATUS:";
const STATUS_SUFFIX = "";

export type TurnStatus = "reviewing" | "revising";

export function statusMarker(status: TurnStatus): string {
  return `${STATUS_PREFIX}${status}${STATUS_SUFFIX}`;
}

// A fresh RegExp per call, deliberately — reused across a `matchAll` and a `replace` in the same
// parse, and a shared global-flagged instance carries `lastIndex` state between uses that's easy
// to get wrong under refactoring. Cheap enough that avoiding that whole class of bug is worth it.
function statusMarkerPattern(): RegExp {
  return new RegExp(`${STATUS_PREFIX}(reviewing|revising)${STATUS_SUFFIX}`, "g");
}

export interface TurnStreamParse {
  /** Text after the LAST final sentinel — the authoritative reply. Undefined if no final
   *  sentinel has arrived (generation still running, or the turn failed before persisting). */
  finalText?: string;
  /** Everything before the first sentinel, statuses stripped — the raw draft accumulation.
   *  Only used as a fallback when the stream ends with no final payload (mid-stream
   *  failure notices live here). */
  draftText: string;
  /** The most recent status marker seen, if any. */
  status?: TurnStatus;
}

/**
 * Always called on the FULL accumulated string built up so far, never on a single raw network
 * chunk in isolation — the client appends every chunk to one growing string and re-parses that
 * whole string on each arrival (see chat-view.tsx), so a marker whose bytes happened to straddle
 * two `read()` calls needs no special handling here at all: by the time this function ever sees
 * it, the chunk that completed it has already been appended, and the marker is whole.
 */
export function parseTurnStream(accumulated: string): TurnStreamParse {
  const statusMatches = [...accumulated.matchAll(statusMarkerPattern())];
  const status = statusMatches.length > 0 ? (statusMatches[statusMatches.length - 1][1] as TurnStatus) : undefined;

  // "Last one wins" for the final payload — the protocol only ever emits one, but a defined
  // answer under a degenerate multi-final input is better than an unspecified one.
  const lastFinalIndex = accumulated.lastIndexOf(FINAL_SENTINEL);
  const finalText =
    lastFinalIndex === -1 ? undefined : stripSentinels(accumulated.slice(lastFinalIndex + FINAL_SENTINEL.length));

  // The raw draft accumulation ends at the FIRST marker of either kind — status or final — since
  // that's the moment the server stopped sending raw narration and started reporting on the
  // review instead.
  const firstStatusIndex = statusMatches.length > 0 ? statusMatches[0].index! : Infinity;
  const firstFinalIndex = accumulated.indexOf(FINAL_SENTINEL);
  const firstMarkerIndex = Math.min(firstStatusIndex, firstFinalIndex === -1 ? Infinity : firstFinalIndex);
  const draftText = stripSentinels(firstMarkerIndex === Infinity ? accumulated : accumulated.slice(0, firstMarkerIndex));

  return { finalText, draftText, status };
}

/** Removes any sentinel/status sequences from text — applied server-side to every model delta so
 *  pathological model output can never inject protocol markers into either the live stream or the
 *  persisted record (see the module doc above). */
export function stripSentinels(text: string): string {
  return text.split(FINAL_SENTINEL).join("").replace(statusMarkerPattern(), "");
}
