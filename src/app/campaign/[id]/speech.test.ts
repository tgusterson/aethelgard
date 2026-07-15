import { describe, expect, it } from "vitest";
import {
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  speak,
  startDictation,
  stopSpeaking,
  stripEmphasisForSpeech,
} from "./speech";

describe("stripEmphasisForSpeech", () => {
  it("strips bold markers, keeping the words", () => {
    expect(stripEmphasisForSpeech('The seam-mouth opens. **"The seal requires seven."**')).toBe(
      'The seam-mouth opens. "The seal requires seven."'
    );
  });

  it("strips italic markers, keeping the words", () => {
    expect(stripEmphasisForSpeech("If they're *Vaelen's* smart, they won't.")).toBe(
      "If they're Vaelen's smart, they won't."
    );
  });

  it("leaves plain prose with no emphasis untouched", () => {
    const text = "You press your palm against the door.";
    expect(stripEmphasisForSpeech(text)).toBe(text);
  });
});

describe("feature detection and no-op safety in a non-browser environment", () => {
  it("reports both speech APIs as unsupported when there's no window", () => {
    expect(isSpeechRecognitionSupported()).toBe(false);
    expect(isSpeechSynthesisSupported()).toBe(false);
  });

  it("speak() and stopSpeaking() no-op safely rather than throwing", () => {
    expect(() => speak("hello")).not.toThrow();
    expect(() => stopSpeaking()).not.toThrow();
  });

  it("speak()'s onEnd still fires immediately when unsupported, so callers don't hang waiting", () => {
    let ended = false;
    speak("hello", () => {
      ended = true;
    });
    expect(ended).toBe(true);
  });

  it("startDictation() reports why it couldn't start, rather than failing silently", () => {
    let reportedError: string | undefined;
    const stop = startDictation(
      () => {
        throw new Error("onTranscript should never fire without browser support");
      },
      (error) => {
        reportedError = error;
      }
    );
    expect(reportedError).toBeTruthy();
    expect(() => stop()).not.toThrow();
  });
});
