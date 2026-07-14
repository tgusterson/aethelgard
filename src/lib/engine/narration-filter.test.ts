import { describe, expect, it } from "vitest";
import { stripMetaLeaks } from "./narration-filter";

describe("stripMetaLeaks", () => {
  it("leaves clean prose completely untouched", () => {
    const text =
      "The wind through the collapsed gatehouse carries the scent of wet soot.\n\n" +
      '"Careful," Faelen murmurs, her hand drifting to her belt.';
    expect(stripMetaLeaks(text)).toBe(text);
  });

  it("strips a real leaked block observed live (fake in-narrative tool-call request)", () => {
    const text =
      "You press your palm against the door.\n\n" +
      "***\n\n" +
      "**Character Profile: You**\n" +
      "*Competences: [Undisclosed]*\n\n" +
      "*   **Action:** Attempt to force the burned door to yield.\n" +
      "*   **Difficulty:** 10 (Genuinely challenging)\n" +
      "*   **Lane:** [You need to tell me what your character is good at...]";
    const result = stripMetaLeaks(text);
    expect(result).toBe("You press your palm against the door.");
  });

  it("strips a leaked status block while preserving narration that follows it", () => {
    const text =
      "The tower shudders.\n\n" +
      "***\n" +
      "**Status:**\n" +
      "*   **Faelen:** Outside, attempting to sabotage the tower's structural integrity.\n" +
      "*   **You:** Inside, partially trapped in a doorway.\n\n" +
      "**Action:** You need to brace yourself.\n\n" +
      "*   **Difficulty:** 13 (Very hard)\n" +
      "*   **Lane:** [Still waiting for your character's background.]\n\n" +
      "You don't wait for the ceiling to groan. You throw your shoulder against the threshold.";
    const result = stripMetaLeaks(text);
    expect(result).toBe(
      "The tower shudders.\n\nYou don't wait for the ceiling to groan. You throw your shoulder against the threshold."
    );
  });

  it("does not strip a single bolded word used for narrative emphasis", () => {
    const text = 'The word echoed through the hall: **run**. Nothing else moved.';
    expect(stripMetaLeaks(text)).toBe(text);
  });

  it("never returns an empty string even if the whole response looks like a leak", () => {
    const text = "***\n\n**Status:** nothing but game notes here.";
    expect(stripMetaLeaks(text).length).toBeGreaterThan(0);
  });
});
