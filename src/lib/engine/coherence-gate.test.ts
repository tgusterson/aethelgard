import { describe, expect, it } from "vitest";
import { checkCoherence } from "./coherence-gate";
import type { Entity, SceneActor, SceneState } from "@/lib/schema";

function playerEntity(overrides: Partial<Entity> = {}): Entity {
  return {
    id: "thom",
    type: "character",
    name: "Thom",
    summary: "A wanderer.",
    tags: [],
    locked: [],
    guarded: [],
    inventory: [],
    surface: "",
    fields: {},
    competences: [],
    pinned: true,
    isPlayer: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function actor(overrides: Partial<SceneActor> & Pick<SceneActor, "name" | "presence">): SceneActor {
  return { status: "", where: "", ...overrides };
}

function sceneState(overrides: Partial<SceneState> = {}): SceneState {
  return {
    purpose: "",
    location: "",
    time: "",
    tone: "",
    actors: [],
    props: [],
    openThreads: [],
    events: [],
    previously: "",
    ...overrides,
  };
}

describe("checkCoherence — alias tripwire", () => {
  it("flags the real name spoken in quoted dialogue when a non-confidant is present", () => {
    const violations = checkCoherence('"Thom, get down!" she shouts.', {
      sceneState: sceneState({ actors: [actor({ name: "a guard", presence: "present" })] }),
      playerEntity: playerEntity({ fields: { alias: "Corin" } }),
    });

    expect(violations).toContainEqual(
      expect.objectContaining({ rule: "alias-tripwire" })
    );
  });

  it("does not flag the real name in narration outside quotes", () => {
    const violations = checkCoherence("Thom feels the pull of the ley-line as Corin walks on.", {
      sceneState: sceneState({ actors: [actor({ name: "a guard", presence: "present" })] }),
      playerEntity: playerEntity({ fields: { alias: "Corin" } }),
    });

    expect(violations.filter((v) => v.rule === "alias-tripwire")).toHaveLength(0);
  });

  it("does not flag anything when the player has no active alias", () => {
    const violations = checkCoherence('"Thom, get down!" she shouts.', {
      sceneState: sceneState({ actors: [actor({ name: "a guard", presence: "present" })] }),
      playerEntity: playerEntity({ fields: {} }),
    });

    expect(violations.filter((v) => v.rule === "alias-tripwire")).toHaveLength(0);
  });

  it("does not flag the real name spoken alone, with nobody present on the roster", () => {
    const violations = checkCoherence('"I never should have told you my name was Thom," you think.', {
      sceneState: sceneState({ actors: [] }),
      playerEntity: playerEntity({ fields: { alias: "Corin" } }),
    });

    expect(violations.filter((v) => v.rule === "alias-tripwire")).toHaveLength(0);
  });

  // The distinction that matters: the real name spoken alone in a safehouse is fine, the same
  // words at a checkpoint are the catastrophe — a companion coached to keep the cover intact is a
  // confidant and doesn't trip this, a guard who was never told does.
  it("does not flag the real name when every present actor is a confidant of the alias", () => {
    const violations = checkCoherence('"Careful, Thom," Avena murmurs.', {
      sceneState: sceneState({ actors: [actor({ entityId: "avena", name: "Avena", presence: "present" })] }),
      playerEntity: playerEntity({
        fields: { alias: "Corin" },
        guarded: [{ field: "alias", knownBy: ["avena"] }],
        inventory: [],
        surface: "",
      }),
    });

    expect(violations.filter((v) => v.rule === "alias-tripwire")).toHaveLength(0);
  });

  it("flags the real name when a confidant AND a non-confidant are both present", () => {
    const violations = checkCoherence('"Careful, Thom," Avena murmurs.', {
      sceneState: sceneState({
        actors: [
          actor({ entityId: "avena", name: "Avena", presence: "present" }),
          actor({ name: "a checkpoint guard", presence: "present" }),
        ],
      }),
      playerEntity: playerEntity({
        fields: { alias: "Corin" },
        guarded: [{ field: "alias", knownBy: ["avena"] }],
        inventory: [],
        surface: "",
      }),
    });

    expect(violations).toContainEqual(expect.objectContaining({ rule: "alias-tripwire" }));
  });
});

describe("checkCoherence — headcount inflation", () => {
  it("flags a headcount word that exceeds present-roster-plus-player", () => {
    const violations = checkCoherence("Six men fan out across the yard, blades drawn.", {
      sceneState: sceneState({
        actors: [
          actor({ name: "a raider", presence: "present" }),
          actor({ name: "another raider", presence: "present" }),
        ],
      }),
      playerEntity: undefined,
    });

    expect(violations).toContainEqual(
      expect.objectContaining({ rule: "headcount-inflation", detail: expect.stringContaining("Six men") })
    );
  });

  it("flags a digit-form headcount that exceeds the cap", () => {
    const violations = checkCoherence("9 guards emerge from the treeline.", {
      sceneState: sceneState({ actors: [actor({ name: "a scout", presence: "present" })] }),
      playerEntity: undefined,
    });

    expect(violations).toContainEqual(expect.objectContaining({ rule: "headcount-inflation" }));
  });

  it("does not flag a headcount at or under the cap", () => {
    const violations = checkCoherence("Five men stand guard at the gate.", {
      sceneState: sceneState({
        actors: Array.from({ length: 5 }, (_, i) => actor({ name: `guard-${i}`, presence: "present" })),
      }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "headcount-inflation")).toHaveLength(0);
  });

  // Prose legitimately narrows focus to a subset of a larger established group — under-counting
  // is never the bug the headcount fix exists to prevent.
  it("does not flag under-counting relative to the roster", () => {
    const violations = checkCoherence("Two of them break off toward the tree line.", {
      sceneState: sceneState({
        actors: Array.from({ length: 6 }, (_, i) => actor({ name: `guard-${i}`, presence: "present" })),
      }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "headcount-inflation")).toHaveLength(0);
  });

  it("skips entirely when the scene has no tracked roster at all", () => {
    const violations = checkCoherence("Twelve men storm the gate at once.", {
      sceneState: sceneState({ actors: [] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "headcount-inflation")).toHaveLength(0);
  });

  it("skips entirely when there is no scene state at all", () => {
    const violations = checkCoherence("Twelve men storm the gate at once.", {
      sceneState: undefined,
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "headcount-inflation")).toHaveLength(0);
  });
});

describe("checkCoherence — non-present speaker", () => {
  it("flags a departed actor attributed dialogue after the quote (\"…,\" X says)", () => {
    const violations = checkCoherence('"I never left," Joren says.', {
      sceneState: sceneState({ actors: [actor({ name: "Joren", presence: "departed" })] }),
      playerEntity: undefined,
    });

    expect(violations).toContainEqual(expect.objectContaining({ rule: "non-present-speaker" }));
  });

  it("flags a dead actor attributed dialogue before the quote (X says, \"…\")", () => {
    const violations = checkCoherence('Mara says, "You should have run."', {
      sceneState: sceneState({ actors: [actor({ name: "Mara", presence: "dead" })] }),
      playerEntity: undefined,
    });

    expect(violations).toContainEqual(expect.objectContaining({ rule: "non-present-speaker" }));
  });

  it("does not flag a present actor's dialogue", () => {
    const violations = checkCoherence('"I never left," Joren says.', {
      sceneState: sceneState({ actors: [actor({ name: "Joren", presence: "present" })] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "non-present-speaker")).toHaveLength(0);
  });

  // The whole point: merely being mentioned inside someone ELSE's quoted line must never trip
  // this — the check is attribution shape, not proximity of the name to a quote mark.
  it("does not flag the departed being mentioned inside someone else's dialogue", () => {
    const violations = checkCoherence('"Joren always talked too much," Mara says.', {
      sceneState: sceneState({
        actors: [actor({ name: "Joren", presence: "departed" }), actor({ name: "Mara", presence: "present" })],
      }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "non-present-speaker")).toHaveLength(0);
  });

  it("does not flag the departed's name appearing only in plain narration, far from any quote", () => {
    const violations = checkCoherence("Joren's tracks led north into the trees before they vanished entirely.", {
      sceneState: sceneState({ actors: [actor({ name: "Joren", presence: "departed" })] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "non-present-speaker")).toHaveLength(0);
  });

  it("does nothing when the roster has no departed or dead actors", () => {
    const violations = checkCoherence('"I never left," Joren says.', {
      sceneState: sceneState({ actors: [] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "non-present-speaker")).toHaveLength(0);
  });
});

describe("checkCoherence — pronoun reintroduction", () => {
  // The exact live incident: an unnamed gate guard was established as a man ("The human taps his
  // quill. 'Well?'"), then re-introduced one reply later as a woman — pronoun flipped, clipboard
  // became a spear. The roster recorded `pronouns: "he"` at first observation; this is the model
  // contradicting that recorded fact in the very next mention.
  it("flags the exact live incident — an em-dash appositive contradicting the recorded pronoun", () => {
    const violations = checkCoherence(
      "The human guard — a woman, weather-lined, hand resting on a spear shaft — waves you through.",
      {
        sceneState: sceneState({
          actors: [actor({ name: "the human guard", presence: "present", pronouns: "he" })],
        }),
        playerEntity: undefined,
      }
    );

    expect(violations).toContainEqual(
      expect.objectContaining({
        rule: "pronoun-reintroduction",
        detail: expect.stringContaining("the human guard"),
      })
    );
    expect(violations.find((v) => v.rule === "pronoun-reintroduction")?.detail).toContain("he");
  });

  it("flags the comma connector shape", () => {
    const violations = checkCoherence('The innkeeper, a man, waves you toward the fire.', {
      sceneState: sceneState({ actors: [actor({ name: "the innkeeper", presence: "present", pronouns: "she" })] }),
      playerEntity: undefined,
    });

    expect(violations).toContainEqual(expect.objectContaining({ rule: "pronoun-reintroduction" }));
  });

  it("flags the opening-paren connector shape", () => {
    const violations = checkCoherence("The scribe (a woman) looks up from the ledger.", {
      sceneState: sceneState({ actors: [actor({ name: "the scribe", presence: "present", pronouns: "he" })] }),
      playerEntity: undefined,
    });

    expect(violations).toContainEqual(expect.objectContaining({ rule: "pronoun-reintroduction" }));
  });

  it("flags the leading-article name variant — roster holds the article, the reply drops it", () => {
    const violations = checkCoherence("Human guard — a woman — checks your papers.", {
      sceneState: sceneState({
        actors: [actor({ name: "the human guard", presence: "present", pronouns: "he" })],
      }),
      playerEntity: undefined,
    });

    expect(violations).toContainEqual(expect.objectContaining({ rule: "pronoun-reintroduction" }));
  });

  it("flags an adjective between the article and the noun", () => {
    const violations = checkCoherence("The gate guard — a weather-lined woman — grunts a greeting.", {
      sceneState: sceneState({ actors: [actor({ name: "the gate guard", presence: "present", pronouns: "he" })] }),
      playerEntity: undefined,
    });

    expect(violations).toContainEqual(expect.objectContaining({ rule: "pronoun-reintroduction" }));
  });

  // The point of this whole suite: the deleted free-text checker died of false positives (12 of 13
  // flags, no subject binding). These are the shapes that must never trip this narrower check.
  it("does not flag a gendered appositive on a character not on the roster", () => {
    const violations = checkCoherence("The blacksmith — a woman — hammers at the forge.", {
      sceneState: sceneState({ actors: [actor({ name: "the human guard", presence: "present", pronouns: "he" })] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "pronoun-reintroduction")).toHaveLength(0);
  });

  it("does not flag bare pronouns anywhere in the prose — general pronoun binding is out of scope", () => {
    const violations = checkCoherence("She waves you through without a word. He was expecting you.", {
      sceneState: sceneState({ actors: [actor({ name: "the human guard", presence: "present", pronouns: "he" })] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "pronoun-reintroduction")).toHaveLength(0);
  });

  it("does not flag an appositive that agrees with the recorded pronoun", () => {
    const violations = checkCoherence("The human guard — a man, bored — waves you through.", {
      sceneState: sceneState({ actors: [actor({ name: "the human guard", presence: "present", pronouns: "he" })] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "pronoun-reintroduction")).toHaveLength(0);
  });

  it("does not flag an actor with no pronouns recorded", () => {
    const violations = checkCoherence("The human guard — a woman, weather-lined — waves you through.", {
      sceneState: sceneState({ actors: [actor({ name: "the human guard", presence: "present" })] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "pronoun-reintroduction")).toHaveLength(0);
  });

  it("does not flag the actor's name appearing near a gendered noun without the appositive connector", () => {
    const violations = checkCoherence("The human guard waved the woman through the gate.", {
      sceneState: sceneState({ actors: [actor({ name: "the human guard", presence: "present", pronouns: "he" })] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "pronoun-reintroduction")).toHaveLength(0);
  });

  it("never flags an actor recorded as they — they contradicts nothing", () => {
    const violations = checkCoherence("The courier — a woman, breathless — hands you the letter.", {
      sceneState: sceneState({ actors: [actor({ name: "the courier", presence: "present", pronouns: "they" })] }),
      playerEntity: undefined,
    });

    expect(violations.filter((v) => v.rule === "pronoun-reintroduction")).toHaveLength(0);
  });

  it("checks actors of any presence, not just present ones — a departed actor can still be re-described on return", () => {
    const violations = checkCoherence("Joren — a woman now, somehow — steps back into the firelight.", {
      sceneState: sceneState({ actors: [actor({ name: "Joren", presence: "departed", pronouns: "he" })] }),
      playerEntity: undefined,
    });

    expect(violations).toContainEqual(expect.objectContaining({ rule: "pronoun-reintroduction" }));
  });
});

// Live bug (deepseek-v4-flash via OpenRouter): a coherence-gate retry twice degenerated into a
// raw chat-template control token instead of real narration — once trailing a paragraph of
// otherwise-plausible prose, once as the entire reply. This check exists to catch that class of
// output regardless of scene state, so the turns route can fall back to the original draft
// instead of persisting garbage.
describe("checkCoherence — leaked template tokens", () => {
  it("flags a trailing DeepSeek-style end-of-sentence token", () => {
    const violations = checkCoherence(
      "The night settles around you like a familiar coat.<｜end▁of▁sentence｜>",
      { sceneState: undefined, playerEntity: undefined }
    );
    expect(violations).toContainEqual(expect.objectContaining({ rule: "leaked-template-token" }));
  });

  it("flags a ChatML-style special token", () => {
    const violations = checkCoherence("The door creaks open.<|im_end|>", {
      sceneState: undefined,
      playerEntity: undefined,
    });
    expect(violations).toContainEqual(expect.objectContaining({ rule: "leaked-template-token" }));
  });

  it("does not flag ordinary prose that happens to use pipe characters or angle brackets", () => {
    const violations = checkCoherence('He scrawled "3 < 5, always" in the margin, twice.', {
      sceneState: undefined,
      playerEntity: undefined,
    });
    expect(violations.filter((v) => v.rule === "leaked-template-token")).toHaveLength(0);
  });
});

describe("checkCoherence — mechanics leak", () => {
  it("flags 'Fear die' leaking into in-fiction narration", () => {
    const violations = checkCoherence(
      "The Fear die that landed beside your success hums in the back of your mind.",
      { sceneState: undefined, playerEntity: undefined }
    );
    expect(violations).toContainEqual(expect.objectContaining({ rule: "mechanics-leak" }));
  });

  it("flags 'Hope die' and 'Duality dice' the same way, case-insensitively", () => {
    const hope = checkCoherence("A hope die settles warm against your palm.", {
      sceneState: undefined,
      playerEntity: undefined,
    });
    expect(hope).toContainEqual(expect.objectContaining({ rule: "mechanics-leak" }));

    const duality = checkCoherence("You can feel the DUALITY DICE still humming.", {
      sceneState: undefined,
      playerEntity: undefined,
    });
    expect(duality).toContainEqual(expect.objectContaining({ rule: "mechanics-leak" }));
  });

  it("flags the GM-facing outcome labels (success-with-fear, etc.)", () => {
    const violations = checkCoherence("This lands as a clean success-with-hope.", {
      sceneState: undefined,
      playerEntity: undefined,
    });
    expect(violations).toContainEqual(expect.objectContaining({ rule: "mechanics-leak" }));
  });

  it("does not flag ordinary prose using 'fear' or 'hope' as plain English", () => {
    const violations = checkCoherence("Real fear grips you, but a flicker of hope remains.", {
      sceneState: undefined,
      playerEntity: undefined,
    });
    expect(violations.filter((v) => v.rule === "mechanics-leak")).toHaveLength(0);
  });
});

describe("checkCoherence — impersonated turn", () => {
  it("flags a fabricated 'Player:' line appended after the GM's own turn ends", () => {
    const violations = checkCoherence(
      "She waits, but not impatiently. Whatever answer you give, she's already chosen her side.\n\n" +
        'Player: I hold up a single finger, indicating I\'ll answer after I finish the coffee. Once ' +
        'done, I set the cup down and say "I am ready"',
      { sceneState: undefined, playerEntity: undefined }
    );
    expect(violations).toContainEqual(expect.objectContaining({ rule: "impersonated-turn" }));
  });

  it("flags a fabricated 'GM:' line the same way", () => {
    const violations = checkCoherence("You nod and step back.\n\nGM: The door creaks open behind you.", {
      sceneState: undefined,
      playerEntity: undefined,
    });
    expect(violations).toContainEqual(expect.objectContaining({ rule: "impersonated-turn" }));
  });

  it("does not flag ordinary prose that happens to mention a character named Player or GM mid-sentence", () => {
    const violations = checkCoherence("She glances at her GM's notes before answering, unbothered.", {
      sceneState: undefined,
      playerEntity: undefined,
    });
    expect(violations.filter((v) => v.rule === "impersonated-turn")).toHaveLength(0);
  });
});

describe("checkCoherence — combined", () => {
  it("returns violations from multiple checks at once when more than one rule fires", () => {
    const violations = checkCoherence('Six men close in. "I never left," Joren says.', {
      sceneState: sceneState({
        actors: [
          actor({ name: "a raider", presence: "present" }),
          actor({ name: "Joren", presence: "departed" }),
        ],
      }),
      playerEntity: undefined,
    });

    const rules = violations.map((v) => v.rule).sort();
    expect(rules).toEqual(["headcount-inflation", "non-present-speaker"]);
  });

  it("returns an empty array for a clean reply", () => {
    const violations = checkCoherence("A quiet reply, in prose, with no dialogue at all.", {
      sceneState: sceneState({ actors: [actor({ name: "a guard", presence: "present" })] }),
      playerEntity: playerEntity({ fields: {} }),
    });

    expect(violations).toEqual([]);
  });
});
