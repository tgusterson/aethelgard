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
      guarded: [],
      inventory: [],
      surface: "",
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
      guarded: [],
      inventory: [],
      surface: "",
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
      guarded: [],
      inventory: [],
      surface: "",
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
    ooc: false,
  });
  await store.appendTurn("the-hollow-wick", "scene-0000", {
    role: "player",
    text: "I ask her what's wrong.",
    ooc: false,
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

  // Gap 1 from the structured-state review: `entity.inventory` is the structured record that
  // actually survives a scene boundary (unlike scene-state's `props`) — see inventoryItemSchema's
  // doc (schema/entity.ts). Renders as a plain "Carrying: ..." line, the same as gear-shaped fields.
  it("renders a full entity's inventory as a Carrying line", async () => {
    await store.applyInventoryChange("the-hollow-wick", "faelen", { name: "a coil of rope" }, "gained");
    await store.applyInventoryChange("the-hollow-wick", "faelen", { name: "the Mourning Blade" }, "gained");

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain("Carrying: a coil of rope, the Mourning Blade");
  });

  // Gap 3 from the structured-state review: a relationship entry can be about a third character —
  // see relationshipEntrySchema's doc (schema/relationship.ts). Rendered with a "(with X)" tag so
  // the GM can tell whose dynamic the beat actually describes.
  it("labels a relationship entry that's about a third character, not the player", async () => {
    await store.appendRelationshipEntry("the-hollow-wick", "faelen", {
      id: "rel-subject",
      at: nowIso(),
      note: "Warned Aldric off the ward-stone before he could touch it.",
      tags: [],
      subjectId: "aldric",
    });

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    // Aldric doesn't need to be "touched" this scene for his name to resolve — the id->name map
    // is built from every entity (full and manifest-only alike), not just the full ones.
    expect(systemPrompt).toContain("- (with Aldric) Warned Aldric off the ward-stone before he could touch it.");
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
        guarded: [],
        inventory: [],
        surface: "",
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

  it("renders only the most recent retractions, but never prunes the ledger itself", async () => {
    const campaignId = "the-hollow-wick";
    // Combined with "retraction-1" from the previous test, this pushes the ledger to 25 total —
    // comfortably past the render cap of 20.
    for (let i = 2; i <= 25; i++) {
      await store.addRetraction(campaignId, {
        id: `retraction-${i}`,
        entityId: "faelen",
        voidedText: `Voided claim number ${i}.`,
        canonicalText: `Canonical fact number ${i}.`,
        note: "bulk test retraction",
        createdAt: nowIso(),
      });
    }

    const { retractions: allRetractions } = await store.readRetractions(campaignId);
    expect(allRetractions.length).toBe(25); // the full ledger keeps everything, unlike the prompt

    const campaign = await store.readCampaign(campaignId);
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");

    // The oldest 5 (including the very first test's retraction) fell out of the rendered window...
    expect(systemPrompt).not.toContain('VOID: "Faelen\'s name is Vaelen."');
    expect(systemPrompt).not.toContain("Voided claim number 5.");
    // ...while the most recent 20 are still there.
    expect(systemPrompt).toContain("Voided claim number 6.");
    expect(systemPrompt).toContain("Voided claim number 25.");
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
    await store.appendTurn("the-hollow-wick", "scene-length-test", { role: "player", text: "I look around.", ooc: false });
    const longReply = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    await store.appendTurn("the-hollow-wick", "scene-length-test", { role: "gm", text: longReply, ooc: false });
    await store.appendTurn("the-hollow-wick", "scene-length-test", { role: "player", text: "I keep going.", ooc: false });

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-length-test");

    // Lives in tacticalBlock, not systemPrompt — this is a recency-sensitive correction and
    // tacticalBlock is what actually renders last, immediately before generation.
    expect(tacticalBlock).toContain("## Before you write this reply");
    expect(tacticalBlock).toContain("ran to approximately 400 words");
    expect(tacticalBlock).toContain("must land inside 120-200 words");
    expect(tacticalBlock).toContain("stop at the first moment the player could plausibly act");
    // Far over the target almost always means several beats got resolved at once — which is the
    // agency cost the whole rule exists to prevent, so it gets called out by name.
    expect(tacticalBlock).toContain("You do not get to write the player's next decision for them");
  });

  // Live play sat at 210-240 words for four consecutive turns — over target, under the old 250
  // trigger, so never corrected — which established ~230 as fine, and the fifth turn came back at
  // 560 and resolved five story beats in one reply. The correction has to engage the moment the
  // target slips, not once the reply has already blown out.
  it("corrects a reply that is over target but not yet egregious — the old dead zone", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-drift-test", index: 51, title: "Drift", startedAt: nowIso() });
    await store.appendTurn("the-hollow-wick", "scene-drift-test", { role: "player", text: "I look around.", ooc: false });
    const driftingReply = Array.from({ length: 230 }, (_, i) => `word${i}`).join(" ");
    await store.appendTurn("the-hollow-wick", "scene-drift-test", { role: "gm", text: driftingReply, ooc: false });

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-drift-test");

    expect(tacticalBlock).toContain("ran to approximately 230 words");
    // Over target, but not the "you resolved several beats at once" escalation — that's for 300+.
    expect(tacticalBlock).not.toContain("You do not get to write the player's next decision for them");
  });

  it("does not add a length correction when the last reply was already on target", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    // scene-0000's existing GM turn is short ("The stair gives out onto a landing. Faelen stops.").
    const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(tacticalBlock).not.toContain("## Before you write this reply");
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
        guarded: [],
        inventory: [],
        surface: "",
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

    // `surface` is empty by default (this fixture never set it) — the surface-impression line
    // must not render at all when there's nothing to say, rather than rendering an empty label.
    expect(systemPrompt).not.toContain("Surface impression");
  });

  // Live bug this fixes: a stranger who had never met the player identified them as "a sellsword"
  // on first meeting, reading straight off their `summary` (archetype/backstory) with nothing
  // distinguishing it from something actually visible on sight. `surface` is the explicit, narrow
  // exception to the player's otherwise-private sheet.
  it("renders the player's surface impression as the one thing a stranger may react to on sight", async () => {
    const you = await store.readEntity("the-hollow-wick", "you");
    await store.writeEntity(
      "the-hollow-wick",
      { ...you!.entity, surface: "A duelist's blade at his hip; scarred knuckles.", updatedAt: nowIso() },
      you!.body
    );

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain(
      "Surface impression — what any stranger could plausibly notice at a glance: A duelist's blade at his hip; scarred knuckles."
    );
    expect(systemPrompt).toContain("exactly one exception");
    expect(systemPrompt).toContain("call them 'a sellsword'");

    // Clear it again so later tests in this file see the same fixture as before.
    await store.writeEntity("the-hollow-wick", { ...you!.entity, surface: "", updatedAt: nowIso() }, you!.body);
  });

  // Not just a player-only mechanic: any entity can carry a first-glance impression distinct from
  // its deeper summary — the isPlayer-only leak this field was built to stop doesn't apply to an
  // NPC (they're never force-rendered outside their own presence the way the player is), but the
  // flavor value of "what does a stranger notice first" is the same idea either way.
  it("renders an NPC's surface impression too, not just the player's", async () => {
    const faelen = await store.readEntity("the-hollow-wick", "faelen");
    await store.writeEntity(
      "the-hollow-wick",
      { ...faelen!.entity, surface: "Chalk dust on her sleeves, calluses across both palms.", updatedAt: nowIso() },
      faelen!.body
    );

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000", "Faelen");

    expect(systemPrompt).toContain(
      "Surface impression — what any stranger could plausibly notice at a glance: Chalk dust on her sleeves, calluses across both palms."
    );

    // Clear it again so later tests in this file see the same fixture as before.
    await store.writeEntity("the-hollow-wick", { ...faelen!.entity, surface: "", updatedAt: nowIso() }, faelen!.body);
  });

  // Live bug: the GM established a cover identity in narration ("she drills the name she's given
  // you — Corin"), then two turns later had the player's own companion introduce him to Imperial
  // guards by his real name. "Thom" appeared 16 times in that prompt against "Corin"'s 3 — the
  // alias has to sit where the real name is loudest, not down among the fields.
  // Task 4b moved the COVER IDENTITY paragraph itself out of "Established canon" and into the
  // tactical block, appended at the very end of the request — recency beats primacy. The
  // `[GOING BY ...]` heading tag is unaffected and stays in the system prompt.
  it("puts a live alias in the player's heading, where the real name is loudest, and the cover-identity warning in the tactical block", async () => {
    const you = await store.readEntity("the-hollow-wick", "you");
    await store.writeEntity(
      "the-hollow-wick",
      { ...you!.entity, fields: { ...you!.entity.fields, alias: "Corin" }, updatedAt: nowIso() },
      you!.body
    );

    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt, tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain('### You — character [PLAYER CHARACTER] [GOING BY "Corin"]');
    expect(systemPrompt).not.toContain("COVER IDENTITY ACTIVE");
    expect(tacticalBlock).toContain('COVER IDENTITY ACTIVE — right now You is "Corin", NOT You');
    expect(tacticalBlock).toContain('you almost certainly mean "Corin"');

    // Clearing the field removes it entirely — a dropped cover must not linger.
    await store.writeEntity(
      "the-hollow-wick",
      { ...you!.entity, fields: { ...you!.entity.fields, alias: "" }, updatedAt: nowIso() },
      you!.body
    );
    const cleared = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");
    expect(cleared.tacticalBlock).not.toContain("COVER IDENTITY ACTIVE");
    expect(cleared.systemPrompt).toContain("### You — character [PLAYER CHARACTER]");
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
        guarded: [],
        inventory: [],
        surface: "",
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
        guarded: [],
        inventory: [],
        surface: "",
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

  // Task 4a: the old prompt spelled out five separate mechanics-leak bullets (markdown, status
  // footers, option lists, visible mechanical reasoning, and the tool-call-as-JSON echo) —
  // narration-filter.ts already strips every one of those deterministically post-generation, so
  // asking the model not to produce them was pure duplication. One condensed bullet now covers
  // all of it; there's no longer a JSON-echo-specific sentence to assert on.
  it("tells the model plain prose only — no markdown, lists, status lines, footers, or mechanics talk", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain(
      "Plain prose paragraphs only — no markdown, no lists, no status lines, no bracketed footers, no " +
        "mechanics talk; if it isn't story prose it doesn't belong in the reply."
    );
    expect(systemPrompt).toContain('Wrong: "### The Room" as a heading');
  });

  // A weak-model benchmark run against this engine found the model breaking character to narrate
  // its own reasoning ("The user wants...") in every technique combination tested, regardless of
  // which other guardrails were active — this bullet and the channel-framing line below are the
  // direct response to that finding.
  it("tells the model it never narrates its own reasoning process, with a concrete example", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain(
      "You are never visibly thinking, deciding, or interpreting the player's message"
    );
    expect(systemPrompt).toContain('Wrong: "The user wants Mara to react to the accusation');
    expect(systemPrompt).toContain('Right: "Mara crosses her arms, jaw tight."');
  });

  it("frames the entire reply as the only channel the model has, up front", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { systemPrompt } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(systemPrompt).toContain(
      "Everything you write is narration or in-character dialogue, read directly by the player as the " +
        "story itself — there is no other channel, no aside, no explanation."
    );
  });

  it("closes tacticalBlock with a final prose-only, no-meta-commentary reminder at maximum recency", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");
    const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-0000");

    expect(tacticalBlock.trim().endsWith(
      "Prose only, no markdown, no headers, no lists, no meta-commentary about what you're doing or " +
        "why — just the narration, in character, starting now."
    )).toBe(true);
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
      await store.appendTurn("the-hollow-wick", "scene-prev", { role: "gm", text: "The gate stands open.", ooc: false });
      await store.appendTurn("the-hollow-wick", "scene-prev", { role: "player", text: "I walk in.", ooc: false });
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
    // Task 4b moved this whole section out of the system prompt and into `tacticalBlock`, appended
    // as the final message right before generation — recency beats primacy.
    it("renders the roster, props, and open threads as deterministic fact, with an explicit headcount, in the tactical block", async () => {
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
      const { systemPrompt, tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-test");

      // Not in the system prompt anymore at all — it moved.
      expect(systemPrompt).not.toContain("## This scene — what is true right now");

      expect(tacticalBlock).toContain("## This scene — what is true right now");
      expect(tacticalBlock).toContain("Purpose: Scout the camp and find an opening.");
      expect(tacticalBlock).toContain("are exactly 2 people in this scene besides you");
      expect(tacticalBlock).toContain("- the watchman — awake, watching the treeline — on a log by the fire");
      expect(tacticalBlock).toContain("- the lockbox — beside the fire");
      expect(tacticalBlock).toContain("- Who took the drivers, and why?");
    });

    // Live bug this exists for: a townhouse established as Upper-City-adjacent across an entire
    // prior scene, then the very next reply stepped straight out its door into Low-Town with zero
    // travel narrated — nothing pinned the scene's own physical setting down as an explicit,
    // current fact to check against. Rendered first, ahead of Purpose, as the most basic
    // orientation fact of all.
    it("renders the current location first in the tactical block, ahead of purpose", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-location", index: 61, title: "Kitchen", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-location", () => ({
        purpose: "Decide whether to answer Seraphine's question.",
        location: "Seraphine's townhouse, Upper City — the kitchen",
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-location");

      expect(tacticalBlock).toContain("Current location: Seraphine's townhouse, Upper City — the kitchen");
      expect(tacticalBlock.indexOf("Current location:")).toBeLessThan(tacticalBlock.indexOf("Purpose:"));
    });

    it("omits the location line entirely when no location has been derived yet", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-no-location", index: 62, title: "Blank", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-no-location", () => ({
        purpose: "Something is happening.",
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-no-location");

      expect(tacticalBlock).not.toContain("Current location:");
    });

    // Gap 4/5 from the structured-state review: an in-fiction clock and a tone anchor, derived and
    // ratcheted the same way `location` already was — see SceneState.time/tone's docs (schema/scene.ts).
    it("renders current time and tone in the tactical block, after location and before purpose", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-time-tone", index: 64, title: "Dusk", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-time-tone", () => ({
        purpose: "Decide whether to answer Seraphine's question.",
        location: "Seraphine's townhouse, Upper City — the kitchen",
        time: "the same evening, not long after the ambush",
        tone: "tense, quiet dread",
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-time-tone");

      expect(tacticalBlock).toContain("Current time: the same evening, not long after the ambush");
      expect(tacticalBlock).toContain("Tone right now: tense, quiet dread");
      expect(tacticalBlock.indexOf("Current location:")).toBeLessThan(tacticalBlock.indexOf("Current time:"));
      expect(tacticalBlock.indexOf("Current time:")).toBeLessThan(tacticalBlock.indexOf("Purpose:"));
    });

    it("omits time and tone lines entirely when neither has been derived yet", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-no-time-tone", index: 65, title: "Blank", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-no-time-tone", () => ({
        purpose: "Something is happening.",
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-no-time-tone");

      expect(tacticalBlock).not.toContain("Current time:");
      expect(tacticalBlock).not.toContain("Tone right now:");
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
      const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-dead");

      expect(tacticalBlock).toContain("is exactly 1 person in this scene besides you");
      expect(tacticalBlock).not.toContain("are exactly 3 people");
      expect(tacticalBlock).toContain("No longer in the scene");
      expect(tacticalBlock).toContain("- Joren (gone) — ran north with the lockbox");
      expect(tacticalBlock).toContain("- the blood-warg (dead) — sword in its eye socket");
    });

    // Walk-on continuity: an attribute set once and never rendered again is one the model has to
    // reinvent from genre priors on the very next mention — the exact live bug (a gate guard
    // established as a man, re-introduced as a woman one reply later). Rendered right on the
    // roster line so the model reads it every turn, present or not; an actor with no pronouns
    // recorded renders exactly as before this existed.
    it("renders an actor's recorded pronoun on the roster line, present or absent, and omits it when unset", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-pronouns", index: 65, title: "Gate", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-pronouns", () => ({
        actors: [
          { name: "the human guard", presence: "present" as const, pronouns: "he" as const, status: "checking papers", where: "at the gate desk" },
          { name: "the watchman", presence: "present" as const, status: "awake", where: "on a log by the fire" },
          { name: "Joren", presence: "departed" as const, pronouns: "they" as const, status: "ran north", where: "gone" },
        ],
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-pronouns");

      expect(tacticalBlock).toContain("- the human guard (he) — checking papers — at the gate desk");
      expect(tacticalBlock).toContain("- the watchman — awake — on a log by the fire");
      expect(tacticalBlock).toContain("- Joren (they) (gone) — ran north");
    });

    // The other half of the live incident: pronouns alone doesn't stop a walk-on's build, age, or
    // gear from being reinvented — "middle-aged man with a clipboard" becoming "weather-lined
    // woman with a spear" is a `description` contradiction, not a pronoun one. Covers description
    // alone, description combined with pronouns in one parenthetical, and the unset case.
    it("renders an actor's recorded description on the roster line, alone or combined with pronouns", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-state-description", index: 66, title: "Gate", startedAt: nowIso() });
      await store.updateSceneState("the-hollow-wick", "scene-state-description", () => ({
        actors: [
          {
            name: "the human guard",
            presence: "present" as const,
            pronouns: "he" as const,
            description: "a weather-lined man with a spear",
            status: "checking papers",
            where: "at the gate desk",
          },
          {
            name: "the innkeeper",
            presence: "present" as const,
            description: "a heavyset figure with flour-dusted hands",
            status: "wiping the bar",
            where: "behind the counter",
          },
          { name: "the watchman", presence: "present" as const, status: "awake", where: "on a log by the fire" },
        ],
      }));

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-description");

      expect(tacticalBlock).toContain(
        "- the human guard (he — a weather-lined man with a spear) — checking papers — at the gate desk"
      );
      expect(tacticalBlock).toContain(
        "- the innkeeper (a heavyset figure with flour-dusted hands) — wiping the bar — behind the counter"
      );
      expect(tacticalBlock).toContain("- the watchman — awake — on a log by the fire");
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
      const { tacticalBlock } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-state-events");

      expect(tacticalBlock).toContain(
        "What has actually happened in this scene — settled fact, never contradict or rewrite it:"
      );
      expect(tacticalBlock).toContain("- The runner took the lockbox and rode north.");
      expect(tacticalBlock).toContain("- You broke off pursuit and found the key in the dry streambed.");
      expect(tacticalBlock.indexOf("What has actually happened")).toBeLessThan(tacticalBlock.indexOf("Who is here"));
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

  describe("OOC turns", () => {
    // Task 5: the narrator still needs to see an OOC turn (naming an entity OOC is a good reason
    // to load its canon — see the touched-entity check, which is unaffected by this), but wrapped
    // so it reads as the player talking to the GM, never as an in-fiction action to narrate.
    it("wraps an OOC player turn's content in chat history instead of showing it as ordinary player text", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-ooc", index: 80, title: "OOC Test", startedAt: nowIso() });
      await store.appendTurn("the-hollow-wick", "scene-ooc", {
        role: "gm",
        text: "The gate stands open ahead of you.",
        ooc: false,
      });
      await store.appendTurn("the-hollow-wick", "scene-ooc", {
        role: "player",
        text: "wait, is Faelen still holding the lantern from before?",
        ooc: true,
      });

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { history } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-ooc");

      expect(history).toEqual([
        { role: "assistant", content: "The gate stands open ahead of you." },
        {
          role: "user",
          content:
            "[Out of character — the player is speaking to you as the GM, not as their character. Do not " +
            "narrate this as an in-fiction action:]\nwait, is Faelen still holding the lantern from before?",
        },
      ]);
    });

    it("leaves an ordinary (non-OOC) player turn's content unwrapped", async () => {
      await store.createScene("the-hollow-wick", { id: "scene-not-ooc", index: 81, title: "Not OOC", startedAt: nowIso() });
      await store.appendTurn("the-hollow-wick", "scene-not-ooc", { role: "player", text: "I step through the gate.", ooc: false });

      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");
      const { history } = await retrieval.buildContextPayload("the-hollow-wick", campaign, "scene-not-ooc");

      expect(history).toEqual([{ role: "user", content: "I step through the gate." }]);
    });

    // Unlike extraction and scene-state, retrieval's touched-entity heuristic is a keyword match
    // over recent transcript text, not a judgment about who did what — naming an entity OOC ("is
    // Aldric still with us?") is a good reason to load its canon for this reply, so that check
    // must keep seeing OOC text rather than filtering it out the way the other two passes do.
    it("still counts an entity named only in an OOC message as touched, for full-text inclusion", async () => {
      const campaign = await store.readCampaign("the-hollow-wick");
      if (!campaign) throw new Error("expected campaign");

      // The route strips the // or ooc: marker before ever calling buildContextPayload (see
      // turns/route.ts) — this passes the same already-stripped text it actually would.
      const { systemPrompt } = await retrieval.buildContextPayload(
        "the-hollow-wick",
        campaign,
        "scene-0000",
        "wait, is Aldric still with us?"
      );

      expect(systemPrompt).toContain("### Aldric — character");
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
        ooc: false,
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
          guarded: [],
          inventory: [],
          surface: "",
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
          guarded: [],
          inventory: [],
          surface: "",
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
      const { tacticalBlock } = await retrieval.buildContextPayload("countdown-payoff-campaign", campaign, "scene-0000");

      expect(tacticalBlock).toContain("## A cost has come due");
      expect(tacticalBlock).toContain("The Mother's Pendant: a scar, a lost memory, a streak of premature grey hair");
      expect(tacticalBlock).toContain("not a script to read aloud");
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
          guarded: [],
          inventory: [],
          surface: "",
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
      const { tacticalBlock } = await retrieval.buildContextPayload("countdown-delivered-campaign", campaign, "scene-0000");

      expect(tacticalBlock).not.toContain("## A cost has come due");
    });
  });

  // Task 2: a fact the narrator must not reveal is a fact the narrator does not see. The old
  // approach — render the private fact into "Established canon" and add a paragraph asking the
  // model not to use it — failed live: the model complied by inventing off-screen provenance ("my
  // men found the carcass") and reciting the fact anyway. Guarding removes the fact from the
  // prompt entirely unless a knower is actually in the room.
  describe("guarded fields", () => {
    async function setUpGuardedCampaign(campaignId: string) {
      await store.createCampaign({
        id: campaignId,
        name: "Guarded Facts Test",
        description: "",
        styleNotes: "",
        createdAt: nowIso(),
        updatedAt: nowIso(),
        immersiveModeDefault: true,
        recentSceneWindow: 3,
        activeSceneIndex: 0,
      });
    }

    it("omits a guarded field when no knower is present on the roster", async () => {
      const campaignId = "guarded-no-knower";
      await setUpGuardedCampaign(campaignId);
      await store.writeEntity(
        campaignId,
        {
          id: "thom-test",
          type: "character",
          name: "Thom",
          summary: "A wanderer.",
          tags: [],
          locked: [],
          guarded: [{ field: "origin", knownBy: ["avena"] }],
          inventory: [],
          surface: "",
          fields: { origin: "Human. Pulled through a dimensional tear." },
          competences: [],
          pinned: true,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });

      const campaign = await store.readCampaign(campaignId);
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");

      expect(systemPrompt).toContain("### Thom — character");
      expect(systemPrompt).not.toContain("Pulled through a dimensional tear");
    });

    it("renders a guarded field once its knower is present on the roster, matched by entityId", async () => {
      const campaignId = "guarded-knower-by-id";
      await setUpGuardedCampaign(campaignId);
      await store.writeEntity(
        campaignId,
        {
          id: "thom-test",
          type: "character",
          name: "Thom",
          summary: "A wanderer.",
          tags: [],
          locked: [],
          guarded: [{ field: "origin", knownBy: ["avena"] }],
          inventory: [],
          surface: "",
          fields: { origin: "Human. Pulled through a dimensional tear." },
          competences: [],
          pinned: true,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });
      await store.updateSceneState(campaignId, "scene-0000", () => ({
        actors: [{ entityId: "avena", name: "Avena", presence: "present" as const, status: "watching", where: "beside you" }],
      }));

      const campaign = await store.readCampaign(campaignId);
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");

      expect(systemPrompt).toContain("Pulled through a dimensional tear");
    });

    // The definite-article precedent from scene-state.ts's roster keying: a knower named
    // "ink-phantom" in `knownBy` has to match a roster actor whose narration name carries the
    // article, "the ink-phantom" — the same identity, two spellings.
    it("matches a knower by display name across a leading article", async () => {
      const campaignId = "guarded-knower-by-article";
      await setUpGuardedCampaign(campaignId);
      await store.writeEntity(
        campaignId,
        {
          id: "thom-test",
          type: "character",
          name: "Thom",
          summary: "A wanderer.",
          tags: [],
          locked: [],
          guarded: [{ field: "origin", knownBy: ["ink-phantom"] }],
          inventory: [],
          surface: "",
          fields: { origin: "Human. Pulled through a dimensional tear." },
          competences: [],
          pinned: true,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });
      await store.updateSceneState(campaignId, "scene-0000", () => ({
        actors: [{ name: "the ink-phantom", presence: "present" as const, status: "watching", where: "the summit" }],
      }));

      const campaign = await store.readCampaign(campaignId);
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");

      expect(systemPrompt).toContain("Pulled through a dimensional tear");
    });

    it("keeps a guarded field hidden when its only knower is departed, not present", async () => {
      const campaignId = "guarded-knower-departed";
      await setUpGuardedCampaign(campaignId);
      await store.writeEntity(
        campaignId,
        {
          id: "thom-test",
          type: "character",
          name: "Thom",
          summary: "A wanderer.",
          tags: [],
          locked: [],
          guarded: [{ field: "origin", knownBy: ["avena"] }],
          inventory: [],
          surface: "",
          fields: { origin: "Human. Pulled through a dimensional tear." },
          competences: [],
          pinned: true,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });
      await store.updateSceneState(campaignId, "scene-0000", () => ({
        actors: [{ entityId: "avena", name: "Avena", presence: "departed" as const, status: "gone", where: "gone" }],
      }));

      const campaign = await store.readCampaign(campaignId);
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");

      expect(systemPrompt).not.toContain("Pulled through a dimensional tear");
    });

    it("keeps a guarded field hidden when its only knower is dead, not present", async () => {
      const campaignId = "guarded-knower-dead";
      await setUpGuardedCampaign(campaignId);
      await store.writeEntity(
        campaignId,
        {
          id: "thom-test",
          type: "character",
          name: "Thom",
          summary: "A wanderer.",
          tags: [],
          locked: [],
          guarded: [{ field: "origin", knownBy: ["avena"] }],
          inventory: [],
          surface: "",
          fields: { origin: "Human. Pulled through a dimensional tear." },
          competences: [],
          pinned: true,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });
      await store.updateSceneState(campaignId, "scene-0000", () => ({
        actors: [{ entityId: "avena", name: "Avena", presence: "dead" as const, status: "gone", where: "gone" }],
      }));

      const campaign = await store.readCampaign(campaignId);
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");

      expect(systemPrompt).not.toContain("Pulled through a dimensional tear");
    });

    it("leaves an unguarded field on the same entity unaffected by another field's guard", async () => {
      const campaignId = "guarded-unaffected-sibling";
      await setUpGuardedCampaign(campaignId);
      await store.writeEntity(
        campaignId,
        {
          id: "thom-test",
          type: "character",
          name: "Thom",
          summary: "A wanderer.",
          tags: [],
          locked: [],
          guarded: [{ field: "origin", knownBy: ["avena"] }],
          inventory: [],
          surface: "",
          fields: { origin: "Human. Pulled through a dimensional tear.", mood: "alert" },
          competences: [],
          pinned: true,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });

      const campaign = await store.readCampaign(campaignId);
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");

      expect(systemPrompt).not.toContain("Pulled through a dimensional tear");
      expect(systemPrompt).toContain("- mood: alert");
    });

    it("renders a guarded+locked field in the LOCKED block, but only once known", async () => {
      const campaignId = "guarded-and-locked";
      await setUpGuardedCampaign(campaignId);
      await store.writeEntity(
        campaignId,
        {
          id: "thom-test",
          type: "character",
          name: "Thom",
          summary: "A wanderer.",
          tags: [],
          locked: ["origin"],
          guarded: [{ field: "origin", knownBy: ["avena"] }],
          inventory: [],
          surface: "",
          fields: { origin: "Human. Pulled through a dimensional tear." },
          competences: [],
          pinned: true,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });

      const campaign = await store.readCampaign(campaignId);
      if (!campaign) throw new Error("expected campaign");

      const unknown = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");
      expect(unknown.systemPrompt).not.toContain("Pulled through a dimensional tear");
      expect(unknown.systemPrompt).not.toContain("LOCKED (verbatim");

      await store.updateSceneState(campaignId, "scene-0000", () => ({
        actors: [{ entityId: "avena", name: "Avena", presence: "present" as const, status: "watching", where: "beside you" }],
      }));
      const known = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");
      expect(known.systemPrompt).toContain('LOCKED (verbatim, never rewrite):\n- origin: "Human. Pulled through a dimensional tear."');
    });

    it("never renders a guarded field with an empty knownBy, even with a full present roster", async () => {
      const campaignId = "guarded-empty-known-by";
      await setUpGuardedCampaign(campaignId);
      await store.writeEntity(
        campaignId,
        {
          id: "thom-test",
          type: "character",
          name: "Thom",
          summary: "A wanderer.",
          tags: [],
          locked: [],
          guarded: [{ field: "origin", knownBy: [] }],
          inventory: [],
          surface: "",
          fields: { origin: "Human. Pulled through a dimensional tear." },
          competences: [],
          pinned: true,
          isPlayer: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        ""
      );
      await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Start", startedAt: nowIso() });
      await store.updateSceneState(campaignId, "scene-0000", () => ({
        actors: [{ name: "Avena", presence: "present" as const, status: "watching", where: "beside you" }],
      }));

      const campaign = await store.readCampaign(campaignId);
      if (!campaign) throw new Error("expected campaign");
      const { systemPrompt } = await retrieval.buildContextPayload(campaignId, campaign, "scene-0000");

      expect(systemPrompt).not.toContain("Pulled through a dimensional tear");
    });
  });
});
