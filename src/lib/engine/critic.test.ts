import { describe, expect, it } from "vitest";
import { buildCriticMessages, parseCriticResponse } from "./critic";

describe("buildCriticMessages", () => {
  const narratorMessages = [
    { role: "system", content: "You are the Game Master for Aethelgard.\n## Established canon\nElara: pale, colorless eyes." },
    { role: "user", content: "I look at Elara." },
    { role: "assistant", content: "Her pale, nearly colorless eyes track you." },
    { role: "assistant", content: null }, // a tool-calling round with no prose
    { role: "tool", content: '{"outcome":"success-with-hope","total":17}' },
    { role: "system", content: "## This scene — what is true right now\nWho is here: Elara." },
  ];

  it("renders one system prompt and one user review document, never a replayed conversation", () => {
    const messages = buildCriticMessages(narratorMessages, "Her green, gold-flecked eyes meet yours.");
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("system");
    expect(messages[1].role).toBe("user");
  });

  it("keeps every section in the review: briefing (all system messages), transcript, tool results, and the draft", () => {
    const review = buildCriticMessages(narratorMessages, "Her green, gold-flecked eyes meet yours.")[1].content;
    expect(review).toContain("Established canon");
    expect(review).toContain("Who is here: Elara."); // the second system message (tactical block) lands in the briefing too
    expect(review).toContain("Player: I look at Elara.");
    expect(review).toContain("GM: Her pale, nearly colorless eyes track you.");
    expect(review).toContain('[game system — tool result: {"outcome":"success-with-hope","total":17}]');
    expect(review).toContain("## The draft reply under review");
    expect(review).toContain("Her green, gold-flecked eyes meet yours.");
  });

  it("skips content-free messages instead of rendering empty labels", () => {
    const review = buildCriticMessages(narratorMessages, "draft")[1].content;
    expect(review).not.toContain("GM: \n");
    expect(review).not.toMatch(/GM:\s*$/m);
  });

  it("instructs judgment, not co-writing: the system prompt demands quotes on both sides and allows an empty answer", () => {
    const system = buildCriticMessages(narratorMessages, "draft")[0].content;
    expect(system).toContain("QUOTE both sides");
    expect(system).toContain("an empty list is the");
    expect(system).toContain("Pedantry is a failure mode");
    expect(system).toContain("never audit the player");
    expect(system).toContain("lying");
  });

  // Live bug: Seraphine used "Aldric Forrester" (another established character's identity) to
  // name-drop a real mystery once, then casually reused it two turns later as if it were simply
  // the player's name — the critic's contradiction list had nothing covering a wrong-name address
  // at all, since it only ever checked facts (eye colour, headcounts, knowledge), never identity.
  it("covers the player being addressed by another established character's name as a contradiction", () => {
    const system = buildCriticMessages(narratorMessages, "draft")[0].content;
    expect(system).toContain("alias they're currently, deliberately using");
    expect(system).toContain("casually reused it two lines later");
  });
});

describe("parseCriticResponse", () => {
  it("maps reported contradictions to gate violations with both quotes in the detail", () => {
    const raw = JSON.stringify({
      contradictions: [
        {
          established: "pale, nearly colorless eyes",
          conflicting: "green, gold-flecked eyes",
          why: "Elara's established eye colour changed with no cause.",
        },
      ],
    });
    const violations = parseCriticResponse(raw);
    expect(violations).toHaveLength(1);
    expect(violations[0].rule).toBe("narrative-contradiction");
    expect(violations[0].detail).toContain("pale, nearly colorless eyes");
    expect(violations[0].detail).toContain("green, gold-flecked eyes");
    expect(violations[0].detail).toContain("no cause");

    // The raw verbatim quotes are kept alongside `detail`, not just folded into its prose — a
    // retraction built straight from `detail` reads like critic commentary, not a narrative fact
    // (see audit-flag-store.ts's retractionFromFlag, which prefers these when present).
    expect(violations[0].conflicting).toBe("green, gold-flecked eyes");
    expect(violations[0].established).toBe("pale, nearly colorless eyes");
  });

  it("returns no violations for a clean review", () => {
    expect(parseCriticResponse('{"contradictions": []}')).toEqual([]);
  });

  it("tolerates a fenced JSON response", () => {
    const raw = '```json\n{"contradictions": [{"established": "a", "conflicting": "b", "why": "c"}]}\n```';
    expect(parseCriticResponse(raw)).toHaveLength(1);
  });

  it("fails open — malformed JSON, wrong shape, and empty responses all mean no opinion", () => {
    expect(parseCriticResponse("The draft looks fine to me!")).toEqual([]);
    expect(parseCriticResponse('{"contradictions": [{"established": "quote with no partner"}]}')).toEqual([]);
    expect(parseCriticResponse("")).toEqual([]);
  });

  it("caps the report at three contradictions, keeping the first (most serious) ones", () => {
    const raw = JSON.stringify({
      contradictions: [1, 2, 3, 4, 5].map((i) => ({ established: `e${i}`, conflicting: `c${i}`, why: `w${i}` })),
    });
    const violations = parseCriticResponse(raw);
    expect(violations).toHaveLength(3);
    expect(violations[0].detail).toContain("e1");
    expect(violations[2].detail).toContain("e3");
  });
});
