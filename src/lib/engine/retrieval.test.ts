import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type * as EngineModule from "./retrieval";

let store: typeof StoreModule;
let retrieval: typeof EngineModule;
let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-retrieval-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = tmpRoot;
  store = await import("@/lib/store");
  retrieval = await import("./retrieval");

  await store.createCampaign({
    id: "the-hollow-wick",
    name: "The Hollow Wick",
    description: "A tower that remembers.",
    styleNotes: "",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    immersiveModeDefault: true,
    recentSceneWindow: 2,
    activeSceneIndex: 0,
  });

  await store.writeEntity(
    "the-hollow-wick",
    {
      id: "faelen",
      type: "character",
      name: "Faelen",
      summary: "A structural mage.",
      tags: [],
      locked: ["canonicalDescription"],
      fields: { canonicalDescription: "Tall, sharp-shouldered.", mood: "wary" },
      competences: [{ domain: "structural-magic", lane: "in-lane", grounding: "Trained as a mason." }],
      pinned: false,
      isPlayer: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
    "Freeform notes about Faelen."
  );

  await store.writeEntity(
    "the-hollow-wick",
    {
      id: "the-world",
      type: "concept",
      name: "The Setting",
      summary: "Always-on setting primer.",
      tags: [],
      locked: [],
      fields: {},
      competences: [],
      pinned: true,
      isPlayer: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
    ""
  );

  await store.writeEntity(
    "the-hollow-wick",
    {
      id: "aldric",
      type: "character",
      name: "Aldric",
      summary: "A blade for hire, never mentioned yet.",
      tags: [],
      locked: [],
      fields: {},
      competences: [],
      pinned: false,
      isPlayer: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
    ""
  );

  await store.createScene("the-hollow-wick", {
    id: "scene-0000",
    index: 0,
    title: "Arrival",
    startedAt: nowIso(),
  });
  await store.appendTurn("the-hollow-wick", "scene-0000", {
    role: "gm",
    text: "The stair gives out onto a landing. Faelen stops.",
  });
  await store.appendTurn("the-hollow-wick", "scene-0000", {
    role: "player",
    text: "I ask her what's wrong.",
  });
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(tmpRoot, { recursive: true, force: true });
});

describe("buildContextPayload", () => {
  it("gives full text to pinned and recently-mentioned entities, manifest-only to the rest", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");

    const { systemPrompt, history } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    // Pinned entity: full text even though never mentioned.
    expect(systemPrompt).toContain("### The Setting — concept");
    // Mentioned-by-name entity: full text, including its locked field, rendered as LOCKED.
    expect(systemPrompt).toContain("### Faelen — character");
    expect(systemPrompt).toContain('LOCKED (verbatim, never rewrite):\n- canonicalDescription: "Tall, sharp-shouldered."');
    expect(systemPrompt).toContain("Freeform notes about Faelen.");
    // Never-mentioned, unpinned entity: manifest only, no full section.
    expect(systemPrompt).not.toContain("### Aldric");
    expect(systemPrompt).toContain("- Aldric (character): A blade for hire, never mentioned yet.");

    // Two full entities in the same prompt (The Setting, Faelen) — the general cross-entity
    // epistemic warning should be present, distinct from the player-specific one.
    expect(systemPrompt).toContain("co-occurring in this section is not the same as any of these");

    expect(history).toEqual([
      { role: "assistant", content: "The stair gives out onto a landing. Faelen stops." },
      { role: "user", content: "I ask her what's wrong." },
    ]);
  });

  // The fix for a live bug: extraction had written a single conversation's specific deduction
  // straight into an NPC's permanent bio, where it recited as established fact in every later
  // scene. Rendering relationship-log entries honestly, as a log of specific past beats, is what
  // lets that deduction stop belonging in the permanent-nature section at all.
  it("renders an entity's recent relationship history as specific past beats, not permanent nature", async () => {
    await store.appendRelationshipEntry("the-hollow-wick", "faelen", {
      id: "rel-1",
      at: nowIso(),
      note: "Noticed the scar on your hand and asked about it, unprompted.",
      tags: [],
    });

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain("Recent history with Faelen (specific past beats, not permanent traits):");
    expect(systemPrompt).toContain("- Noticed the scar on your hand and asked about it, unprompted.");
  });

  it("omits the cross-entity epistemic warning when only one full entity is in the prompt", async () => {
    await store.createCampaign({
      id: "one-entity-campaign",
      name: "Solo",
      description: "",
      styleNotes: "",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      immersiveModeDefault: true,
      recentSceneWindow: 3,
      activeSceneIndex: 0,
    });
    await store.writeEntity(
      "one-entity-campaign",
      {
        id: "lone",
        type: "character",
        name: "Lone",
        summary: "The only entity in this campaign.",
        tags: [],
        locked: [],
        fields: {},
        competences: [],
        pinned: true,
        isPlayer: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      ""
    );
    await store.createScene("one-entity-campaign", { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });

    const campaign = await store.readCampaign("one-entity-campaign");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("one-entity-campaign", campaign, "scene-0000");

    expect(systemPrompt).toContain("### Lone — character");
    expect(systemPrompt).not.toContain("co-occurring in this section is not the same as any of these");
  });

  it("folds an entity named only in currentMessage into the touched check, without adding it to history", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");

    const { systemPrompt, history } = await retrieval.buildContextPayload(
      "the-hollow-wick",
      campaign,
      "scene-0000",
      "I ask Aldric to join us."
    );

    expect(systemPrompt).toContain("### Aldric — character");
    // currentMessage is never itself added to history — the caller appends the real turn.
    expect(history).toEqual([
      { role: "assistant", content: "The stair gives out onto a landing. Faelen stops." },
      { role: "user", content: "I ask her what's wrong." },
    ]);
  });

  it("actively feeds retractions into the prompt, phrased as corrections", async () => {
    await store.addRetraction("the-hollow-wick", {
      id: "retraction-1",
      entityId: "faelen",
      voidedText: "Faelen's name is Vaelen.",
      canonicalText: "Faelen's name is Faelen — Vaelen never happened.",
      note: "Caught a silent retcon.",
      createdAt: nowIso(),
    });

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain("## Void — corrections to past mistakes");
    expect(systemPrompt).toContain('VOID: "Faelen\'s name is Vaelen."');
    expect(systemPrompt).toContain('ACTUAL: "Faelen\'s name is Faelen — Vaelen never happened."');
  });

  it("surfaces the current Fear level so it can actually influence narration, not just accumulate unseen", async () => {
    await store.adjustFear("the-hollow-wick", 3, "test bump");

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain("## Fear — your escalation budget");
    expect(systemPrompt).toContain("Current Fear: 3/12");
  });

  it("gives the model a direct, specific correction when its own last reply ran long", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-length-test", index: 50, title: "Length Test", startedAt: nowIso() });
    await store.appendTurn("the-hollow-wick", "scene-length-test", { role: "player", text: "I look around." });
    const longReply = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    await store.appendTurn("the-hollow-wick", "scene-length-test", { role: "gm", text: longReply });
    await store.appendTurn("the-hollow-wick", "scene-length-test", { role: "player", text: "I keep going." });

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-length-test");

    expect(systemPrompt).toContain("## Before you write this reply");
    expect(systemPrompt).toContain("ran to approximately 400 words");
    expect(systemPrompt).toContain("must land inside 120-200 words");
    expect(systemPrompt).toContain("stop at the first moment the player could plausibly act");
    // Far over the target almost always means several beats got resolved at once — which is the
    // agency cost the whole rule exists to prevent, so it gets called out by name.
    expect(systemPrompt).toContain("You do not get to write the player's next decision for them");
  });

  // Live play sat at 210-240 words for four consecutive turns — over target, under the old 250
  // trigger, so never corrected — which established ~230 as fine, and the fifth turn came back at
  // 560 and resolved five story beats in one reply. The correction has to engage the moment the
  // target slips, not once the reply has already blown out.
  it("corrects a reply that is over target but not yet egregious — the old dead zone", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-drift-test", index: 51, title: "Drift", startedAt: nowIso() });
    await store.appendTurn("the-hollow-wick", "scene-drift-test", { role: "player", text: "I look around." });
    const driftingReply = Array.from({ length: 230 }, (_, i) => `word${i}`).join(" ");
    await store.appendTurn("the-hollow-wick", "scene-drift-test", { role: "gm", text: driftingReply });

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-drift-test");

    expect(systemPrompt).toContain("ran to approximately 230 words");
    // Over target, but not the "you resolved several beats at once" escalation — that's for 300+.
    expect(systemPrompt).not.toContain("You do not get to write the player's next decision for them");
  });

  it("does not add a length correction when the last reply was already on target", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    // scene-0000's existing GM turn is short ("The stair gives out onto a landing. Faelen stops.").
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).not.toContain("## Before you write this reply");
  });

  it("always gives full text to the player-character entity and marks it as such", async () => {
    await store.writeEntity(
      "the-hollow-wick",
      {
        id: "you",
        type: "character",
        name: "You",
        summary: "The player character.",
        tags: ["player"],
        locked: [],
        fields: {},
        competences: [{ domain: "physical-daring", lane: "in-lane", grounding: "Not afraid to act first." }],
        pinned: false,
        isPlayer: true,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      ""
    );

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    // Never mentioned by name in recent scene text — only isPlayer should force full inclusion.
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain("### You — character [PLAYER CHARACTER]");
    expect(systemPrompt).toContain("physical-daring (in-lane): Not afraid to act first.");
    expect(systemPrompt).toContain("use the entity marked PLAYER CHARACTER");

    // The player's entity is the only one forced into context every single turn, so its contents
    // are the likeliest in the prompt to leak into NPC dialogue. Observed live: every NPC already
    // knew who the player worked for, because their employment sat under "Established canon" with
    // nothing marking it private. Canon records what is true, not who has heard it.
    expect(systemPrompt).toContain("it is what YOU know as narrator, NOT public");
    expect(systemPrompt).toContain("When in doubt, they have not heard of them.");
    // The first version of this note said NPCs know a fact only if they learned it "on screen".
    // The model complied by inventing off-screen learning — "my men found the carcass", "the
    // prisoners described him", "the steward asked me this morning" — and recited the player's
    // private history back at them anyway. Manufacturing provenance has to be forbidden by name.
    expect(systemPrompt).toContain("you may NOT invent an off-screen way for them to have found out");
  });

  // Live bug: the GM established a cover identity in narration ("she drills the name she's given
  // you — Corin"), then two turns later had the player's own companion introduce him to Imperial
  // guards by his real name. "Thom" appeared 16 times in that prompt against "Corin"'s 3 — the
  // alias has to sit where the real name is loudest, not down among the fields.
  it("puts a live alias in the player's heading, where the real name is loudest", async () => {
    const you = await store.readEntity("the-hollow-wick", "you");
    await store.writeEntity(
      "the-hollow-wick",
      { ...you!.entity, fields: { ...you!.entity.fields, alias: "Corin" }, updatedAt: nowIso() },
      you!.body
    );

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain('### You — character [PLAYER CHARACTER] [GOING BY "Corin"]');
    expect(systemPrompt).toContain('COVER IDENTITY ACTIVE — right now this character is "Corin", NOT You');
    expect(systemPrompt).toContain('you almost certainly mean "Corin"');

    // Clearing the field removes it entirely — a dropped cover must not linger.
    await store.writeEntity(
      "the-hollow-wick",
      { ...you!.entity, fields: { ...you!.entity.fields, alias: "" }, updatedAt: nowIso() },
      you!.body
    );
    const { systemPrompt: cleared } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");
    expect(cleared).not.toContain("COVER IDENTITY ACTIVE");
    expect(cleared).toContain("### You — character [PLAYER CHARACTER]");
  });

  // Unlocked fields rendered as a bare list straight after the LOCKED block read as part of it —
  // which silently promoted a mood and a healing injury into verbatim-forever canon.
  it("separates unlocked fields from locked ones so a mood isn't read as permanent canon", async () => {
    await store.writeEntity(
      "the-hollow-wick",
      {
        id: "mixed-fields",
        type: "character",
        name: "Mixed Fields",
        summary: "Has one locked field and two open ones.",
        tags: [],
        locked: ["appearance"],
        fields: { appearance: "Tall.", mood: "preoccupied", status: "recovering from a sprain" },
        competences: [],
        pinned: true,
        isPlayer: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      ""
    );

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    const block = systemPrompt.slice(systemPrompt.indexOf("### Mixed Fields"));
    const lockedAt = block.indexOf("LOCKED (verbatim");
    const headerAt = block.indexOf("Current, but NOT locked");
    const moodAt = block.indexOf("- mood: preoccupied");
    expect(lockedAt).toBeGreaterThan(-1);
    // The mood must sit under the not-locked header, not trail the locked list.
    expect(headerAt).toBeGreaterThan(lockedAt);
    expect(moodAt).toBeGreaterThan(headerAt);
  });

  it("attaches an anti-hallucination reminder to gear-shaped fields but not other fields", async () => {
    await store.writeEntity(
      "the-hollow-wick",
      {
        id: "avena",
        type: "character",
        name: "Avena",
        summary: "A sorceress.",
        tags: [],
        locked: [],
        fields: { current_gear: "A glowing crystal staff.", mood: "wary" },
        competences: [],
        pinned: true,
        isPlayer: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      ""
    );

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain(
      "- current_gear: A glowing crystal staff. — this is their complete current gear, nothing more; " +
        "don't add, swap, or imply any other item unless something in play actually gives or takes one"
    );
    // A non-gear field on the same entity must not pick up the reminder.
    expect(systemPrompt).toContain("- mood: wary\n");
  });

  it("tells the model never to write the tool call itself out as visible JSON text", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain("never write out `{\"tool\": \"roll_duality\", ...}`");
    expect(systemPrompt).toContain("stop and narrate instead");
  });

  it("tells the model to narrate in present tense and not let a backstory-heavy opening drag into past tense", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain('second person ("you"), present tense');
    expect(systemPrompt).toContain("Tharkun ushers you into a back room. Thregar sits behind a desk.");
    expect(systemPrompt).toContain("never snap back");
  });

  it("tells the model to match physical vocabulary to the actual item, not generic weapon-trope phrasing", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain("a staff has a haft or shaft, not a hilt");
    expect(systemPrompt).toContain('not to the nearest genre-trope phrasing for "weapon in hand."');
  });

  it("tells the model to distinguish durable traits from transient, snapshot-in-time details", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain("not everything in an entity's freeform notes is a permanent trait");
    expect(systemPrompt).toContain('anything written as "currently"');
    expect(systemPrompt).toContain("the way an attentive narrator tracks a small continuity thread and pays it off");
    expect(systemPrompt).toContain("don't just leave the detail frozen forever, but don't silently drop it either");
  });

  // The bug this exists to kill: the recap was built inside `if (history.length === 0)`, so prior
  // scenes appeared on a new scene's FIRST turn and vanished the instant the player replied. Live
  // check on a 3-scene campaign with recentSceneWindow: 3, playing scene 3 — not one line of scenes
  // 1-2 was reachable. `previously` has to survive the first reply or it fixes nothing.
  describe("previously", () => {
    it("renders on every turn of a scene, not only the first", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-prev", index: 70, title: "Prev", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-prev", () => ({
        previously: "You took the contract and lost the box in the North Woods.",
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");

      // Turn 1 — the scene has no turns yet.
      const opening = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-prev");
      expect(opening.systemPrompt).toContain("## Previously — the story so far, before this scene");
      expect(opening.systemPrompt).toContain("You took the contract and lost the box");

      // Turn 2 — the player has replied, which is exactly where the old recap disappeared.
      await store.appendTurn("the-hollow-wick", "scene-prev", { role: "gm", text: "The gate stands open." });
      await store.appendTurn("the-hollow-wick", "scene-prev", { role: "player", text: "I walk in." });
      const midScene = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-prev");
      expect(midScene.systemPrompt).toContain("You took the contract and lost the box");
      // And it's framed as history, so it isn't replayed as live action or treated as public.
      expect(midScene.systemPrompt).toContain("never assume a character present in this scene knows any of it");
    });

    it("is absent entirely when a scene has no compacted history", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-noprev", index: 71, title: "None", startedAt: nowIso() });
      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-noprev");
      expect(systemPrompt).not.toContain("## Previously");
    });
  });

  describe("scene state", () => {
    it("renders the roster, props, and open threads as deterministic fact, with an explicit headcount", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-test", index: 60, title: "Camp", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-test", () => ({
        purpose: "Scout the camp and find an opening.",
        actors: [
          {
            name: "the watchman",
            presence: "present" as const,
            status: "awake, watching the treeline",
            where: "on a log by the fire",
          },
          { name: "Joren", presence: "present" as const, status: "asleep", where: "by the wagon" },
        ],
        props: [{ name: "the lockbox", where: "beside the fire" }],
        openThreads: [{ id: "who-took-drivers", question: "Who took the drivers, and why?", resolved: false }],
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-test");

      expect(systemPrompt).toContain("## This scene — what is true right now");
      expect(systemPrompt).toContain("Purpose: Scout the camp and find an opening.");
      expect(systemPrompt).toContain("are exactly 2 people in this scene besides you");
      expect(systemPrompt).toContain("- the watchman — awake, watching the treeline — on a log by the fire");
      expect(systemPrompt).toContain("- the lockbox — beside the fire");
      expect(systemPrompt).toContain("- Who took the drivers, and why?");
    });

    // The headcount is the specific fix for the bug that motivated scene state (a five-man camp
    // narrated as six, which the player then made a tactical decision on) — a corpse or someone
    // who's fled must never inflate it, or the fix reintroduces the bug it exists to prevent.
    it("counts only present actors in the headcount, listing the dead and departed separately", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-dead", index: 63, title: "After", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-dead", () => ({
        actors: [
          { name: "the watchman", presence: "present" as const, status: "axe raised", where: "ten feet out" },
          { name: "Joren", presence: "departed" as const, status: "ran north with the lockbox", where: "gone" },
          { name: "the blood-warg", presence: "dead" as const, status: "sword in its eye socket", where: "on top of you" },
        ],
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-dead");

      expect(systemPrompt).toContain("is exactly 1 person in this scene besides you");
      expect(systemPrompt).not.toContain("are exactly 3 people");
      expect(systemPrompt).toContain("No longer in the scene");
      expect(systemPrompt).toContain("- Joren (gone) — ran north with the lockbox");
      expect(systemPrompt).toContain("- the blood-warg (dead) — sword in its eye socket");
    });

    // The fix for the worst bug found in real play: a prisoner's testimony flatly contradicted
    // what the player had actually done two scenes earlier, invented with total confidence. Events
    // render before the roster, as the history the roster is a snapshot of — placed and worded as
    // fact the model must never contradict or restate, same treatment as the headcount.
    it("renders established events as settled fact, ahead of the roster", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-events", index: 64, title: "Aftermath", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-events", () => ({
        events: [
          "The runner took the lockbox and rode north.",
          "You broke off pursuit and found the key in the dry streambed.",
        ],
        actors: [{ name: "Joren", presence: "present" as const, status: "watching you", where: "by the fire" }],
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-events");

      expect(systemPrompt).toContain(
        "What has actually happened in this scene — settled fact, never contradict or rewrite it:"
      );
      expect(systemPrompt).toContain("- The runner took the lockbox and rode north.");
      expect(systemPrompt).toContain("- You broke off pursuit and found the key in the dry streambed.");
      expect(systemPrompt.indexOf("What has actually happened")).toBeLessThan(systemPrompt.indexOf("Who is here"));
    });

    it("omits resolved threads and the whole section when a scene has no state at all", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-empty", index: 61, title: "Blank", startedAt: nowIso() });

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-empty");

      expect(systemPrompt).not.toContain("## This scene — what is true right now");

      await store.createScene("the-hollow-wick", { id: "scene-state-resolved", index: 62, title: "Resolved", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-resolved", () => ({
        openThreads: [{ id: "answered", question: "Already answered?", resolved: true }],
      }));
      const { systemPrompt: withResolved } = await retrieval.buildContextPayload(
        "the-hollow-wick",
        campaign,
        "scene-state-resolved"
      );
      expect(withResolved).not.toContain("Already answered?");
    });
  });

  describe("scene boundaries", () => {
    it("scopes history to the active scene's own turns, not scenes created later", async () => {
      await store.createScene("the-hollow-wick", {
        id: "scene-0001",
        index: 1,
        title: "Descent",
        startedAt: nowIso(),
      });
      await store.appendTurn("the-hollow-wick", "scene-0001", {
        role: "gm",
        text: "Weeks later, the tunnel opens into darkness.",
      });

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");

      // Resumed back to scene-0000 even though scene-0001 now exists and is "more recent" by
      // creation order — history must stay scoped to scene-0000's own turns only.
      const { history } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");
      expect(history).toEqual([
        { role: "assistant", content: "The stair gives out onto a landing. Faelen stops." },
        { role: "user", content: "I ask her what's wrong." },
      ]);
      expect(history.some((m) => m.content.includes("tunnel opens into darkness"))).toBe(false);
    });

    it("gives a brand-new scene a recap of prior scenes and an opening-beat instruction instead of a blank slate", async () => {
      // A fresh, still-empty scene — scene-0001 was used (and given a turn) by the previous test.
      await store.createScene("the-hollow-wick", { id: "scene-0002", index: 2, title: "Aftermath", startedAt: nowIso() });

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");

      const { systemPrompt, history } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0002");

      expect(history).toEqual([]);
      expect(systemPrompt).toContain("## Beginning this scene");
      expect(systemPrompt).toContain("This is a new scene.");
      // recentSceneWindow is 2, so the recap covers scene-0001 (within the window) — not
      // scene-0000, which falls outside it from scene-0002's position in the timeline.
      expect(systemPrompt).toContain("Weeks later, the tunnel opens into darkness.");
      expect(systemPrompt).toContain("You are speaking first here");
    });

    it("tells the model it's the very start of the story when there are no prior scenes at all", async () => {
      await store.createCampaign({
        id: "brand-new",
        name: "Brand New",
        description: "",
        styleNotes: "",
        createdAt: nowIso(),
        updatedAt: nowIso(),
        immersiveModeDefault: true,
        recentSceneWindow: 3,
        activeSceneIndex: 0,
      });
      await store.createScene("brand-new", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });

      const campaign = await store.readCampaign("brand-new");
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt, history } = await retrieval.buildContextPayload("brand-new", campaign, "scene-0000");

      expect(history).toEqual([]);
      expect(systemPrompt).toContain("This is the very beginning of the story.");
    });

    it("does not claim it's the beginning of the story when pinned backstory already exists, even with zero prior in-app scenes", async () => {
      // Reproduces a real bug: an imported campaign with a pinned "story so far" entity but no
      // in-app scenes yet was told "this is the very beginning" and opened by restaging a first
      // meeting between characters who'd already known each other for 32 established story beats.
      await store.createCampaign({
        id: "imported-with-backstory",
        name: "Imported With Backstory",
        description: "",
        styleNotes: "",
        createdAt: nowIso(),
        updatedAt: nowIso(),
        immersiveModeDefault: true,
        recentSceneWindow: 3,
        activeSceneIndex: 0,
      });
      await store.writeEntity(
        "imported-with-backstory",
        {
          id: "story-so-far",
          type: "concept",
          name: "The Story So Far",
          summary: "A pinned recap of everything that happened before this campaign's first in-app scene.",
          tags: [],
          locked: [],
          fields: {},
          competences: [],
          pinned: true,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        "1. They already met. 2. They already fell in love. 32. They arrive at the city gates."
      );
      await store.createScene("imported-with-backstory", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });

      const campaign = await store.readCampaign("imported-with-backstory");
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt, history } = await retrieval.buildContextPayload(
        "imported-with-backstory",
        campaign,
        "scene-0000"
      );

      expect(history).toEqual([]);
      expect(systemPrompt).not.toContain("This is the very beginning of the story.");
      expect(systemPrompt).toContain("do NOT treat this as the start of the story");
      expect(systemPrompt).toContain("never re-introduce characters who already know each other");
    });
  });

  describe("countdown payoffs", () => {
    // The fix for a dead mechanic: `effectOnZero` had never been rendered into any prompt in the
    // app's history, so an authored payoff (e.g. the pendant's Toll) sat in the file unfired even
    // after the countdown actually reached zero.
    it("tells the GM to deliver a triggered countdown's effectOnZero, checked across every entity", async () => {
      await store.createCampaign({
        id: "countdown-payoff-campaign",
        name: "Payoff Test",
        description: "",
        styleNotes: "",
        createdAt: nowIso(),
        updatedAt: nowIso(),
        immersiveModeDefault: true,
        recentSceneWindow: 3,
        activeSceneIndex: 0,
      });
      // Deliberately not pinned, not the player, and never mentioned — the countdown check must
      // not depend on the entity being "touched" this turn, since the payoff is urgent regardless.
      await store.writeEntity(
        "countdown-payoff-campaign",
        {
          id: "the-pendant",
          type: "item",
          name: "The Mother's Pendant",
          summary: "A stone on a leather cord.",
          tags: [],
          locked: [],
          fields: {},
          competences: [],
          pinned: false,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.addHiddenSecret("countdown-payoff-campaign", {
        id: "secret-toll",
        entityId: "the-pendant",
        text: "The pendant is not inert.",
        plantedAt: nowIso(),
        revealed: false,
        countdown: {
          id: "cd-toll",
          label: "the pendant's first Toll",
          startValue: 3,
          current: 0,
          tickTrigger: "leaning on the luck at a critical moment",
          effectOnZero: "a scar, a lost memory, a streak of premature grey hair",
          triggered: true,
        },
        clues: [],
      });
      await store.createScene("countdown-payoff-campaign", { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });

      const campaign = await store.readCampaign("countdown-payoff-campaign");
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload("countdown-payoff-campaign", campaign, "scene-0000");

      expect(systemPrompt).toContain("## A cost has come due");
      expect(systemPrompt).toContain("The Mother's Pendant: a scar, a lost memory, a streak of premature grey hair");
      expect(systemPrompt).toContain("not a script to read aloud");
    });

    it("omits the section once the countdown's payoff has already been delivered", async () => {
      await store.createCampaign({
        id: "countdown-delivered-campaign",
        name: "Delivered Test",
        description: "",
        styleNotes: "",
        createdAt: nowIso(),
        updatedAt: nowIso(),
        immersiveModeDefault: true,
        recentSceneWindow: 3,
        activeSceneIndex: 0,
      });
      await store.writeEntity(
        "countdown-delivered-campaign",
        {
          id: "the-pendant",
          type: "item",
          name: "The Mother's Pendant",
          summary: "A stone on a leather cord.",
          tags: [],
          locked: [],
          fields: {},
          competences: [],
          pinned: false,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.addHiddenSecret("countdown-delivered-campaign", {
        id: "secret-toll",
        entityId: "the-pendant",
        text: "The pendant is not inert.",
        plantedAt: nowIso(),
        revealed: false,
        countdown: {
          id: "cd-toll",
          label: "the pendant's first Toll",
          startValue: 3,
          current: 0,
          tickTrigger: "leaning on the luck at a critical moment",
          effectOnZero: "a scar, a lost memory, a streak of premature grey hair",
          triggered: true,
          deliveredAt: nowIso(),
        },
        clues: [],
      });
      await store.createScene("countdown-delivered-campaign", { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });

      const campaign = await store.readCampaign("countdown-delivered-campaign");
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload("countdown-delivered-campaign", campaign, "scene-0000");

      expect(systemPrompt).not.toContain("## A cost has come due");
    });
  });
});
