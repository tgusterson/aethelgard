import { describe, expect, it } from "vitest";
import { checkPronounConsistency } from "./audit";
import type { Entity } from "@/lib/schema";

function makeEntity(overrides: Partial<Entity> & Pick<Entity, "id" | "name">): Entity {
  return {
    type: "character",
    summary: "",
    tags: [],
    locked: [],
    guarded: [],
    inventory: [],
    surface: "",
    fields: {},
    competences: [],
    pinned: false,
    isPlayer: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const faelen = makeEntity({
  id: "faelen",
  name: "Faelen",
  locked: ["pronouns"],
  fields: { pronouns: "she/her" },
});

describe("checkPronounConsistency", () => {
  it("finds nothing when pronouns match", () => {
    const text = "Faelen stops. She frowns, and her hand drifts to the plumb-line at her belt.";
    expect(checkPronounConsistency(text, [faelen])).toEqual([]);
  });

  it("flags a mismatched pronoun near the entity's name", () => {
    const text = "Faelen draws a sharp breath. His voice is low as he steadies himself.";
    const result = checkPronounConsistency(text, [faelen]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ entityId: "faelen", entityName: "Faelen", expected: "she/her" });
    expect(["his", "he", "himself"]).toContain(result[0].foundWord);
  });

  it("attributes pronouns to the right entity when scenes give each their own sentence", () => {
    const aldric = makeEntity({
      id: "aldric",
      name: "Aldric",
      locked: ["pronouns"],
      fields: { pronouns: "he/him" },
    });
    const text =
      "Faelen studies the wall, tracing the crack with one finger. She doesn't look up. " +
      "Aldric watches the door instead. He keeps his sword loose in its sheath, ready.";
    const result = checkPronounConsistency(text, [faelen, aldric]);
    expect(result).toEqual([]); // "She" nearest to Faelen's sentence, "He"/"his" nearest to Aldric's
  });

  it("known limitation: two names in one sentence followed by a pronoun can mis-attribute", () => {
    // "Nearest preceding mention" has no concept of grammatical subject, so when two names
    // appear back-to-back in the same sentence, a pronoun right after picks whichever was named
    // last — even if a fluent reader would clearly read it as referring to the first. This is
    // the honest boundary of a narrow, deterministic heuristic, not general coreference
    // resolution — documented here so it isn't a surprise later, not silently worked around.
    const aldric = makeEntity({
      id: "aldric",
      name: "Aldric",
      locked: ["pronouns"],
      fields: { pronouns: "he/him" },
    });
    const text = "Faelen studies the wall while Aldric watches the door. She traces the crack with one finger.";
    const result = checkPronounConsistency(text, [faelen, aldric]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ entityId: "aldric", expected: "he/him", foundWord: "she" });
  });

  it("only flags entities with a locked pronoun field", () => {
    const unlocked = makeEntity({ id: "unlocked", name: "Someone", fields: { pronouns: "she/her" } });
    const text = "Someone watches from the doorway. He says nothing.";
    expect(checkPronounConsistency(text, [unlocked])).toEqual([]);
  });

  it("never checks they/them or unrecognized pronoun values, even if locked", () => {
    const neutral = makeEntity({
      id: "neutral",
      name: "Ren",
      locked: ["pronouns"],
      fields: { pronouns: "they/them" },
    });
    const text = "Ren nods. He steps back into the dark.";
    expect(checkPronounConsistency(text, [neutral])).toEqual([]);
  });

  it("ignores a pronoun with no name mention within range", () => {
    const text = "He walked for a long time before anything else happened, and much later Faelen arrived.";
    // "He" appears with no preceding named mention at all — nothing to attribute it to.
    expect(checkPronounConsistency(text, [faelen])).toEqual([]);
  });

  it("de-duplicates repeated mismatches for the same entity into a single flag", () => {
    const text = "Faelen frowns. He mutters. He turns. His hand tightens. He walks away.";
    const result = checkPronounConsistency(text, [faelen]);
    expect(result).toHaveLength(1);
  });
});
