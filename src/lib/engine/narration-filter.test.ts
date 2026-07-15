import { describe, expect, it } from "vitest";
import { cleanNarration, stripDuplicateParagraphs, stripMetaLeaks, stripToolCallArtifacts } from "./narration-filter";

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

  it("strips a bracketed state footer riding on its own paragraph", () => {
    const text =
      "You slip through the gap in the fence, Faelen close behind.\n\n" +
      "[T+ 3d 25m | Oakhaven, outside The Iron-Hull | The Hunt (Vaelen) | Thom: steady/guarded | " +
      "Avena: alert/strained | Sky-Iron sword, Archival Codex, focal crystals]";
    expect(stripMetaLeaks(text)).toBe("You slip through the gap in the fence, Faelen close behind.");
  });

  it("strips a bracketed state footer glued to the last line without a blank-line separator", () => {
    const text =
      "You slip through the gap in the fence, Faelen close behind.\n" +
      "[T+ 3d 25m | Oakhaven | The Hunt (Vaelen) | Thom: steady/guarded]";
    expect(stripMetaLeaks(text)).toBe("You slip through the gap in the fence, Faelen close behind.");
  });

  it("does not strip a normal bracketed aside that isn't a state footer", () => {
    const text = "The note reads simply: [illegible].";
    expect(stripMetaLeaks(text)).toBe(text);
  });

  it("strips a leaked bulleted choice-menu at the end of a reply (observed live, no bold labels)", () => {
    const text =
      "The corridor narrows ahead, the stone slick with condensation.\n\n" +
      "What do you do now?\n" +
      "- Try to use the Mourning Blade's light to sear or seal the mist around the fissure.\n" +
      "- Press the blade into the crack as a makeshift wedge.\n" +
      "- Examine the glowing sigil more closely.\n" +
      "- Call on Faelen's remaining strength to help you hold the gap.";
    expect(stripMetaLeaks(text)).toBe("The corridor narrows ahead, the stone slick with condensation.");
  });

  it("strips a numbered choice-menu the same way", () => {
    const text =
      "You reach the landing.\n\n" +
      "1. Follow the line of markings deeper into the corridor.\n" +
      "2. Examine the basin and its sigils more closely.\n" +
      "3. Ask Faelen to help you read the sequence.";
    expect(stripMetaLeaks(text)).toBe("You reach the landing.");
  });

  it("does not strip a single incidental dash-prefixed line", () => {
    const text = "The path splits ahead — one way leads down, the other up.";
    expect(stripMetaLeaks(text)).toBe(text);
  });
});

describe("stripDuplicateParagraphs", () => {
  it("removes an exact repeated paragraph, keeping only the first occurrence", () => {
    const text =
      "The air near the base of the staircase is thick with the scent of lilies.\n\n" +
      "Faelen is a distant silhouette across the chasm.\n\n" +
      "The air near the base of the staircase is thick with the scent of lilies.\n\n" +
      "Faelen is a distant silhouette across the chasm.\n\n" +
      "You close your eyes and strike the seal.";
    expect(stripDuplicateParagraphs(text)).toBe(
      "The air near the base of the staircase is thick with the scent of lilies.\n\n" +
        "Faelen is a distant silhouette across the chasm.\n\n" +
        "You close your eyes and strike the seal."
    );
  });

  it("leaves two different paragraphs making a similar point completely untouched", () => {
    const text =
      "The tower groans under the strain.\n\n" +
      "The tower shudders again, louder this time, as another support gives way.";
    expect(stripDuplicateParagraphs(text)).toBe(text);
  });

  it("leaves clean, non-repeating prose completely untouched", () => {
    const text = "You step through the doorway.\n\nThe room beyond is empty.";
    expect(stripDuplicateParagraphs(text)).toBe(text);
  });
});

describe("cleanNarration", () => {
  it("applies both the meta-leak filter and duplicate-paragraph filter together", () => {
    const text =
      "You press your palm against the door.\n\n" +
      "You press your palm against the door.\n\n" +
      "***\n\n**Status:** leaked notes.";
    expect(cleanNarration(text)).toBe("You press your palm against the door.");
  });
});

describe("cleanNarration inline emphasis handling", () => {
  // Inline "*italic*"/"**bold**" is legitimate literary emphasis, not a leak — the client renders
  // it (see chat-view.tsx's renderEmphasis), so the canonical record must keep the raw markdown
  // syntax intact rather than stripping it to plain text.
  it("leaves inline bold used for stylistic emphasis untouched (observed live: multi-voice dialogue)", () => {
    const text = 'The seam-mouth opens. **"The seal requires seven. Six have given. One remains."**';
    expect(cleanNarration(text)).toBe(text);
  });

  it("leaves inline italic emphasis untouched", () => {
    const text = "The word echoed through the hall: *run*. Nothing else moved.";
    expect(cleanNarration(text)).toBe(text);
  });

  it("leaves a single word emphasized for stress untouched", () => {
    const text = "If they're smart, they'll wait. If they're *Vaelen's* smart, they won't.";
    expect(cleanNarration(text)).toBe(text);
  });
});

describe("stripToolCallArtifacts", () => {
  it("strips a leaked closing tool_call tag prepended to otherwise-clean prose (observed live)", () => {
    const text = "</tool_call>Your voice cracks against the stone, a sharp command that hangs in the thick air.";
    expect(stripToolCallArtifacts(text)).toBe(
      "Your voice cracks against the stone, a sharp command that hangs in the thick air."
    );
  });

  it("strips an opening tag too, wherever it appears", () => {
    const text = "The door groans open. <tool_call>You step through into the dark.";
    expect(stripToolCallArtifacts(text)).toBe("The door groans open. You step through into the dark.");
  });

  it("leaves clean prose with no artifact completely untouched", () => {
    const text = "You press your palm against the door.";
    expect(stripToolCallArtifacts(text)).toBe(text);
  });

  it("strips a bare tool-call JSON echo (observed live: whole GM turn was just this)", () => {
    const text = '{"tool": "roll_duality", "difficulty": 13, "lane": "in-lane"}';
    expect(stripToolCallArtifacts(text)).toBe("");
  });

  it("strips a tool-call JSON echo embedded alongside real narration", () => {
    const text =
      'You channel the earth energy through the blade. {"tool": "roll_duality", "difficulty": 13, ' +
      '"lane": "in-lane"} The elf staggers back.';
    expect(stripToolCallArtifacts(text)).toBe(
      "You channel the earth energy through the blade.  The elf staggers back."
    );
  });

  it("strips the alternate name/arguments JSON echo shape too", () => {
    const text = '{"name": "roll_duality", "arguments": {"difficulty": 13, "lane": "in-lane"}}';
    expect(stripToolCallArtifacts(text)).toBe("");
  });
});

describe("cleanNarration empty-after-cleaning fallback", () => {
  it("substitutes a retry notice when the entire reply was a leaked tool-call echo", () => {
    const text = '{"tool": "roll_duality", "difficulty": 13, "lane": "in-lane"}';
    expect(cleanNarration(text)).toBe('*(That reply didn\'t come through cleanly — send "continue" to try again.)*');
  });

  it("does not substitute anything for genuinely empty input", () => {
    expect(cleanNarration("")).toBe("");
    expect(cleanNarration("   ")).toBe("");
  });

  it("leaves a normal reply with real narration completely untouched", () => {
    const text = "You press your palm against the door.";
    expect(cleanNarration(text)).toBe(text);
  });
});
