import { describe, expect, it } from "vitest";
import { FINAL_SENTINEL, parseTurnStream, statusMarker, stripSentinels } from "./stream-protocol";

describe("parseTurnStream", () => {
  it("returns everything as draftText when no markers have arrived yet", () => {
    const parsed = parseTurnStream("The road ahead is a darkening vein of grey mud");
    expect(parsed.draftText).toBe("The road ahead is a darkening vein of grey mud");
    expect(parsed.finalText).toBeUndefined();
    expect(parsed.status).toBeUndefined();
  });

  it("extracts finalText as the tail after the sentinel, and draftText as everything before it", () => {
    const accumulated = "Her hand drifts to the hilt" + FINAL_SENTINEL + "Her hand rests on the hilt.";
    const parsed = parseTurnStream(accumulated);
    expect(parsed.finalText).toBe("Her hand rests on the hilt.");
    expect(parsed.draftText).toBe("Her hand drifts to the hilt");
  });

  // The protocol only ever emits one final sentinel per turn — this is about having a defined
  // answer under a degenerate input, not a shape the route should ever actually produce.
  it("takes the text after the LAST final sentinel when more than one appears", () => {
    const accumulated = "draft" + FINAL_SENTINEL + "wrong" + FINAL_SENTINEL + "right";
    const parsed = parseTurnStream(accumulated);
    expect(parsed.finalText).toBe("right");
    // draftText is unaffected by which final "wins" — it only ever depends on the FIRST marker.
    expect(parsed.draftText).toBe("draft");
  });

  it("sets status from a status marker and excludes it from draftText", () => {
    const accumulated = "The lantern flickers" + statusMarker("reviewing");
    const parsed = parseTurnStream(accumulated);
    expect(parsed.status).toBe("reviewing");
    expect(parsed.draftText).toBe("The lantern flickers");
    expect(parsed.finalText).toBeUndefined();
  });

  it("reports the most recently seen status when both reviewing and revising have appeared", () => {
    const accumulated = "draft" + statusMarker("reviewing") + statusMarker("revising");
    const parsed = parseTurnStream(accumulated);
    expect(parsed.status).toBe("revising");
  });

  // The full shape a real gate-violation turn produces: draft tokens, a reviewing status, a
  // revising status once the retry starts, then the final sentinel and the reviewed payload.
  // Neither status marker should ever leak into draftText or finalText.
  it("never leaks a status marker into draftText or finalText", () => {
    const accumulated =
      "A stranger steps from the shadows" +
      statusMarker("reviewing") +
      statusMarker("revising") +
      FINAL_SENTINEL +
      "A figure steps from the shadows.";
    const parsed = parseTurnStream(accumulated);
    expect(parsed.draftText).toBe("A stranger steps from the shadows");
    expect(parsed.finalText).toBe("A figure steps from the shadows.");
    expect(parsed.draftText).not.toContain("AETHELGARD-STATUS");
    expect(parsed.finalText).not.toContain("AETHELGARD-STATUS");
    expect(parsed.status).toBe("revising");
  });

  it("round-trips a bare status marker with no other content", () => {
    const parsed = parseTurnStream(statusMarker("reviewing"));
    expect(parsed.status).toBe("reviewing");
    expect(parsed.draftText).toBe("");
    expect(parsed.finalText).toBeUndefined();
  });

  // parseTurnStream is always called on the full accumulated string built up so far, never on a
  // single raw network chunk — so a marker whose bytes straddled two chunk arrivals needs no
  // special handling: by the time this runs, the chunk that completed it is already appended, and
  // the marker is whole in the string being parsed. This test is the documentation of that
  // invariant, not a test of chunk-splitting logic that doesn't exist in this module.
  it("parses correctly regardless of how the string was assembled, since it only ever sees the whole thing", () => {
    const chunks = ["The gate guard", " checks your papers", FINAL_SENTINEL, "The gate guard checks your papers."];
    let accumulated = "";
    let parsed = parseTurnStream(accumulated);
    for (const chunk of chunks) {
      accumulated += chunk;
      parsed = parseTurnStream(accumulated);
    }
    expect(parsed.finalText).toBe("The gate guard checks your papers.");
  });
});

describe("stripSentinels", () => {
  it("removes a final sentinel and a status marker, leaving everything else byte-identical", () => {
    const text =
      "Before the marker. " + statusMarker("reviewing") + "Between markers. " + FINAL_SENTINEL + " After the sentinel.";
    expect(stripSentinels(text)).toBe("Before the marker. Between markers.  After the sentinel.");
  });

  it("leaves ordinary text with no markers completely untouched", () => {
    const text = "The corridor narrows, torchlight guttering against the stone.";
    expect(stripSentinels(text)).toBe(text);
  });

  it("removes every occurrence when a marker appears more than once", () => {
    const text = statusMarker("reviewing") + "middle" + statusMarker("reviewing");
    expect(stripSentinels(text)).toBe("middle");
  });
});
