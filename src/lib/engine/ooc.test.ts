import { describe, expect, it } from "vitest";
import { parseOocPrefix, wrapOocText } from "./ooc";

describe("parseOocPrefix", () => {
  it("strips a // prefix and flags the turn as OOC", () => {
    expect(parseOocPrefix("// I am supposed to be Corin")).toEqual({ ooc: true, text: "I am supposed to be Corin" });
  });

  it("strips an ooc: prefix and flags the turn as OOC", () => {
    expect(parseOocPrefix("ooc: hang on, is Faelen still holding the lantern?")).toEqual({
      ooc: true,
      text: "hang on, is Faelen still holding the lantern?",
    });
  });

  it("matches the marker case-insensitively", () => {
    expect(parseOocPrefix("OOC: wait, pause a second")).toEqual({ ooc: true, text: "wait, pause a second" });
    expect(parseOocPrefix("Ooc: one more thing")).toEqual({ ooc: true, text: "one more thing" });
  });

  it("tolerates leading whitespace before the marker", () => {
    expect(parseOocPrefix("   // quick question")).toEqual({ ooc: true, text: "quick question" });
  });

  it("strips the marker even with no space before the rest of the text", () => {
    expect(parseOocPrefix("ooc:no space here")).toEqual({ ooc: true, text: "no space here" });
  });

  // The whole point of anchoring to the start of the message: "ooc:" or "//" occurring mid-word or
  // mid-sentence is just those characters showing up in ordinary prose, not a marker.
  it("does not trigger on ooc: appearing mid-word", () => {
    expect(parseOocPrefix("spooc: nonsense word")).toEqual({ ooc: false, text: "spooc: nonsense word" });
  });

  it("does not trigger on ooc: appearing mid-sentence", () => {
    const text = "Let's talk ooc: about pacing later.";
    expect(parseOocPrefix(text)).toEqual({ ooc: false, text });
  });

  it("does not trigger on an ordinary message with no marker at all", () => {
    const text = "I open the door and step inside.";
    expect(parseOocPrefix(text)).toEqual({ ooc: false, text });
  });

  it("does not trigger on the bare word ooc without a colon", () => {
    const text = "ooc this is not a real marker";
    expect(parseOocPrefix(text)).toEqual({ ooc: false, text });
  });
});

describe("wrapOocText", () => {
  it("wraps the text with the out-of-character instruction", () => {
    expect(wrapOocText("wait, is Faelen still holding the lantern?")).toBe(
      "[Out of character — the player is speaking to you as the GM, not as their character. Do not " +
        "narrate this as an in-fiction action:]\nwait, is Faelen still holding the lantern?"
    );
  });
});
