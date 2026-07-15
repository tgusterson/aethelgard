// Minimal surface of the Web Speech API this file actually uses — not in TypeScript's default DOM
// lib, and browser support varies (SpeechRecognition: Chrome/Edge only; speechSynthesis: broad).
interface SpeechRecognitionResultLike {
  [index: number]: { transcript: string };
  isFinal: boolean;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: { length: number; [index: number]: SpeechRecognitionResultLike };
}
interface SpeechRecognitionErrorEventLike {
  error: string;
}
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

/** Turns the API's short error codes into something a player can actually act on. */
function describeRecognitionError(code: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return (
        "Microphone access was blocked. If you're on a phone or another device (not the " +
        "computer running the app), this is almost always because the page isn't loaded over " +
        "HTTPS — browsers refuse microphone access on a plain http:// address except on the " +
        "computer's own localhost. Otherwise, check your browser's site permissions for the mic."
      );
    case "no-speech":
      return "No speech was detected — try again and speak right after tapping the mic.";
    case "audio-capture":
      return "No microphone could be found on this device.";
    case "network":
      return "A network error interrupted dictation — try again.";
    default:
      return `Dictation stopped unexpectedly (${code}).`;
  }
}

function getSpeechRecognitionConstructor(): (new () => SpeechRecognitionLike) | undefined {
  if (typeof window === "undefined") return undefined;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export function isSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionConstructor() !== undefined;
}

/**
 * Starts continuous dictation, calling `onTranscript` with the accumulated text so far on every
 * result (interim included, so the caller can show live feedback) — never auto-submits, the
 * caller decides when to send. `onEnd` fires whenever listening stops, with a human-readable
 * `error` message if it stopped because something went wrong rather than the caller stopping it.
 * Returns a stop function; safe to call even if unsupported (no-op).
 */
export function startDictation(onTranscript: (text: string) => void, onEnd: (error?: string) => void): () => void {
  const Ctor = getSpeechRecognitionConstructor();
  if (!Ctor) {
    onEnd("This browser doesn't support speech-to-text (reliable support: Chrome, Edge).");
    return () => {};
  }
  const recognition = new Ctor();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = typeof navigator !== "undefined" ? navigator.language : "en-US";

  let finalText = "";
  let sawError = false;
  recognition.onresult = (event) => {
    let interim = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      if (result.isFinal) finalText += `${result[0].transcript} `;
      else interim += result[0].transcript;
    }
    onTranscript((finalText + interim).trim());
  };
  recognition.onerror = (event) => {
    sawError = true;
    onEnd(describeRecognitionError(event.error));
  };
  // onend always fires after onerror too — only report as an unannounced stop if onerror didn't
  // already explain why, so the caller never gets two conflicting messages for one failure.
  recognition.onend = () => {
    if (!sawError) onEnd();
  };
  try {
    recognition.start();
  } catch {
    onEnd("Could not start dictation — try again.");
    return () => {};
  }
  return () => recognition.stop();
}

export function isSpeechSynthesisSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}

// Reading "**word**" or "*word*" aloud would either vocalize the literal asterisks or sound
// stilted depending on the voice — strip the markdown syntax for speech, same emphasis pattern
// used to render it visually (see render-emphasis.tsx), just consumed differently here.
const EMPHASIS_PATTERN = /\*\*([^*]+)\*\*|\*([^*\n]+)\*/g;

export function stripEmphasisForSpeech(text: string): string {
  return text.replace(EMPHASIS_PATTERN, (_match, bold, italic) => bold ?? italic ?? "");
}

/** `onEnd` fires when this utterance finishes naturally OR is interrupted (cancelled by a new
 *  `speak()` call, or `stopSpeaking()`) — either way, the caller's "currently playing" state
 *  should clear. Safe to omit if the caller doesn't need to track playback state. */
export function speak(text: string, onEnd?: () => void): void {
  if (!isSpeechSynthesisSupported()) {
    onEnd?.();
    return;
  }
  const utterance = new SpeechSynthesisUtterance(stripEmphasisForSpeech(text));
  if (onEnd) {
    utterance.onend = onEnd;
    utterance.onerror = onEnd;
  }
  window.speechSynthesis.speak(utterance);
}

export function stopSpeaking(): void {
  if (!isSpeechSynthesisSupported()) return;
  window.speechSynthesis.cancel();
}
