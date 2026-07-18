import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso, type AiConfig, type DerivedSceneState, type SceneActor, type SceneState, type SceneThread } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type * as EngineModule from "./scene-state";

let store: typeof StoreModule;
let engine: typeof EngineModule;
let campaignsRoot: string;

/** Mimics a non-streaming OpenAI-compatible chat completion (the scene-state pass never streams). */
function startMockServer(content: string): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const body: Buffer[] = [];
      req.on("data", (c) => body.push(c));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock",
            object: "chat.completion",
            created: 0,
            model: "mock-model",
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          })
        );
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1/` });
    });
  });
}

function aiConfigFor(baseUrl: string): AiConfig {
  return { generation: { baseUrl, apiKey: "test-key", model: "mock-model" }, cacheEnabled: false };
}

beforeAll(async () => {
  campaignsRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-scene-state-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = campaignsRoot;
  store = await import("@/lib/store");
  engine = await import("./scene-state");
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(campaignsRoot, { recursive: true, force: true });
});

async function setUpCampaign(id: string) {
  await store.createCampaign({
    id,
    name: "Test Campaign",
    description: "",
    styleNotes: "",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    immersiveModeDefault: true,
    recentSceneWindow: 3,
    activeSceneIndex: 0,
  });
  await store.writeEntity(
    id,
    {
      id: "faelen",
      type: "character",
      name: "Faelen",
      summary: "A structural mage.",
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
  await store.createScene(id, { id: "scene-0000", index: 0, title: "Arrival", startedAt: nowIso() });
  await store.appendTurn(id, "scene-0000", { role: "player", text: "I hold her up so she can see him.", ooc: false });
  await store.appendTurn(id, "scene-0000", {
    role: "gm",
    text: "The phantom dissolves into ink-rain, falling upward. Mara's light-body unmakes, scattering into motes.",
    ooc: false,
  });
}

describe("runSceneStateUpdate", () => {
  it("records a departure and a death — the field the old bundled pass reliably skipped", async () => {
    const campaignId = "scene-state-presence";
    await setUpCampaign(campaignId);
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      actors: [
        { name: "the ink-phantom", presence: "present" as const, status: "reaching to catch", where: "helix summit" },
        { name: "Mara", presence: "present" as const, status: "awakened", where: "shattered vessel" },
      ],
    }));

    const { server, baseUrl } = await startMockServer(
      JSON.stringify({
        actors: [
          { name: "the ink-phantom", presence: "dead", status: "dissolved into ink-rain", where: "gone" },
          { name: "Mara", presence: "departed", status: "unmade into motes on the wind", where: "gone" },
        ],
      })
    );
    try {
      await engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const actors = (await store.readScene(campaignId, "scene-0000"))!.meta.state.actors;
    // Both stay on the roster — a corpse is evidence — but neither counts toward the headcount.
    expect(actors).toHaveLength(2);
    expect(actors.filter((a) => a.presence === "present")).toHaveLength(0);
    expect(actors.find((a) => a.name === "the ink-phantom")?.presence).toBe("dead");
    expect(actors.find((a) => a.name === "Mara")?.presence).toBe("departed");
  });

  // Observed live in the-hollow-wick: the entity id is "ink-phantom" but the narration calls it
  // "the ink-phantom". The seeded roster entry carried the entityId; the derivation's didn't. On a
  // single `entityId || name` key those became "inkphantom" and "theinkphantom", and the creature
  // was listed twice — once alive at the summit, once dissolved into rain — so the headcount still
  // counted the corpse as standing there. Under full derivation this is now entityId ENRICHMENT
  // (see `applyDerivedSceneState`'s ratchets) rather than a patch-merge, but the bug it prevents —
  // the same actor forking into two roster entries — is identical.
  it("matches across the definite article when one mention carries an entityId and the other doesn't, and inherits the entityId", async () => {
    const campaignId = "scene-state-article";
    await setUpCampaign(campaignId);
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      actors: [
        {
          entityId: "ink-phantom",
          name: "the ink-phantom",
          presence: "present" as const,
          status: "reaching out to catch",
          where: "helix summit",
        },
      ],
    }));

    const { server, baseUrl } = await startMockServer(
      JSON.stringify({
        actors: [{ name: "the ink-phantom", presence: "dead", status: "dissolved into ink-rain", where: "gone" }],
      })
    );
    try {
      await engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const actors = (await store.readScene(campaignId, "scene-0000"))!.meta.state.actors;
    expect(actors).toHaveLength(1);
    // The derivation omitted `entityId`; the ratchet inherits the one already on record instead of
    // losing the manifest link just because this pass's answer happened not to restate it.
    expect(actors[0]).toMatchObject({ entityId: "ink-phantom", presence: "dead", status: "dissolved into ink-rain" });
    expect(actors.filter((a) => a.presence === "present")).toHaveLength(0);
  });

  // Both halves of this were observed live in the-long-silence scene 2: the roster listed Sir
  // Barthan and Tharkun twice each — once under their entity id, once under their display name —
  // and Sir Barthan is the player, so the headcount asserted "5 people besides you" for a room
  // holding two NPCs, with the knight in two rooms at once. Under full derivation the pre-existing
  // fork on disk self-heals the instant a clean derivation replaces it wholesale, and the player
  // exclusion is enforced the same way as before — from the store's own `isPlayer` flag.
  it("drops the player from the roster in a fresh derivation, and a pre-existing fork on disk doesn't survive a clean re-derivation", async () => {
    const campaignId = "scene-state-identity";
    await setUpCampaign(campaignId);
    await store.writeEntity(
      campaignId,
      {
        id: "sir-barthan",
        type: "character",
        name: "Sir Barthan",
        summary: "A hedge knight.",
        tags: [],
        locked: [],
        guarded: [],
        inventory: [],
        surface: "",
        fields: {},
        competences: [],
        pinned: false,
        isPlayer: true,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      ""
    );
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      actors: [
        { name: "sir-barthan", presence: "present" as const, status: "limping", where: "the hallway" },
        { name: "steward-tharkun", presence: "present" as const, status: "letting him in", where: "the doorway" },
        { name: "Sir Barthan", presence: "present" as const, status: "being questioned", where: "the solar" },
        { name: "Steward Tharkun", presence: "present" as const, status: "silent", where: "the solar" },
      ],
    }));

    const { server, baseUrl } = await startMockServer(
      JSON.stringify({
        actors: [
          {
            entityId: "steward-tharkun",
            name: "Steward Tharkun",
            presence: "present",
            status: "pouring wine",
            where: "the solar",
          },
        ],
      })
    );
    try {
      await engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const actors = (await store.readScene(campaignId, "scene-0000"))!.meta.state.actors;
    // The derivation is authoritative and wholesale — the stale forked entries aren't merged in,
    // they simply aren't part of a fresh, correct answer, so they're gone. Sir Barthan (the player)
    // was never in the derivation's own list at all, matching the "never list the player" rule.
    expect(actors).toHaveLength(1);
    expect(actors[0]).toMatchObject({
      entityId: "steward-tharkun",
      name: "Steward Tharkun",
      status: "pouring wine",
      where: "the solar",
    });
  });

  // THE point of the whole pivot, demonstrated end to end: a stale actor that's no longer part of a
  // correct reading of the transcript disappears the very next pass, instead of surviving forever
  // the way an old patch's untouched fields used to. This is the actor-list twin of the events test
  // below — both are the same architectural claim, applied to the two fields most likely to go
  // stale in play.
  it("replaces the stored roster wholesale — an actor a fresh derivation no longer reports is gone, not carried forward", async () => {
    const campaignId = "scene-state-roster-replace";
    await setUpCampaign(campaignId);
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      actors: [{ name: "Faelen", presence: "present" as const, status: "wary", where: "beside you" }],
    }));

    // A derivation that read the transcript and correctly found nobody else there — Faelen was
    // never actually part of this exchange, an earlier bad pass invented the entry.
    const { server, baseUrl } = await startMockServer(JSON.stringify({ actors: [] }));
    try {
      await engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const actors = (await store.readScene(campaignId, "scene-0000"))!.meta.state.actors;
    expect(actors).toEqual([]);
  });

  // The fix for the worst bug found in real play: a prisoner's testimony flatly contradicted what
  // the player had actually done two scenes earlier — the box was already gone, but Marten narrated
  // it as still sitting in camp. Worse, corrupted events were observed to persist forever under the
  // old patch model: a misspelled "Kaelad", the same identity-reveal logged twice, and one derived
  // recap saying "while she was present" directly contradicting another saying "while she was
  // absent" for the same moment — two wrong records, neither ever re-checked against the
  // transcript. Full derivation is the fix: `events` is REPLACED by each pass's complete, fresh
  // reading, not appended to, so a wrong entry lives exactly one turn.
  it("replaces the stored event log with the derivation's complete list, rather than appending to it", async () => {
    const campaignId = "scene-state-events";
    await setUpCampaign(campaignId);
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      events: ["The caravan was ambushed on the north road; the lockbox was taken by Kaelad."],
    }));

    // A corrected re-read: the name was misspelled last time, and this pass also picked up the
    // second half of the same exchange.
    const { server, baseUrl } = await startMockServer(
      JSON.stringify({
        events: [
          "The caravan was ambushed on the north road; the lockbox was taken by Kaeled.",
          "You broke off pursuit and found the key in the dry streambed.",
        ],
      })
    );
    try {
      await engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const events = (await store.readScene(campaignId, "scene-0000"))!.meta.state.events;
    // The misspelled version is gone entirely, not sitting alongside the corrected one.
    expect(events).toEqual([
      "The caravan was ambushed on the north road; the lockbox was taken by Kaeled.",
      "You broke off pursuit and found the key in the dry streambed.",
    ]);
    expect(events.some((e) => e.includes("Kaelad"))).toBe(false);
  });

  it("is a no-op, without throwing, when the model returns malformed JSON", async () => {
    const campaignId = "scene-state-bad-json";
    await setUpCampaign(campaignId);
    const { server, baseUrl } = await startMockServer("not actually json");
    try {
      await expect(engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl))).resolves.toBeUndefined();
    } finally {
      server.close();
    }
  });

  it("does not throw when the upstream request errors", async () => {
    const campaignId = "scene-state-upstream-down";
    await setUpCampaign(campaignId);
    await expect(
      engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor("http://127.0.0.1:1/v1/"))
    ).resolves.toBeUndefined();
  });
});

describe("buildSceneStateContext", () => {
  // The old two-turn window meant a GM three turns into a scene could not reach a single line of
  // this scene's own earlier turns from THIS pass either — full derivation needs the whole thing,
  // every time, or it can't correctly judge presence/pronouns/events established several turns ago.
  it("includes every non-OOC turn of a multi-turn scene, in order", async () => {
    const campaignId = "scene-state-full-transcript";
    await setUpCampaign(campaignId);
    // setUpCampaign already wrote one player+GM exchange; add a second, later one.
    await store.appendTurn(campaignId, "scene-0000", { role: "player", text: "I ask Faelen what just happened.", ooc: false });
    await store.appendTurn(campaignId, "scene-0000", {
      role: "gm",
      text: "Faelen steadies herself against the ward-stone, breath ragged.",
      ooc: false,
    });

    const context = await engine.buildSceneStateContext(campaignId, "scene-0000");
    // The first exchange, which the old two-turn window would already have dropped by now.
    expect(context?.systemPrompt).toContain("I hold her up so she can see him.");
    expect(context?.systemPrompt).toContain("The phantom dissolves into ink-rain");
    // The second, most recent exchange.
    expect(context?.systemPrompt).toContain("I ask Faelen what just happened.");
    expect(context?.systemPrompt).toContain("Faelen steadies herself against the ward-stone");
  });

  it("shows the entity manifest, but never the LOCKED fields or hidden secrets extraction needs", async () => {
    const campaignId = "scene-state-context";
    await setUpCampaign(campaignId);

    const context = await engine.buildSceneStateContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).toContain("## Entity manifest");
    expect(context?.systemPrompt).toContain("faelen — Faelen");
    // This pass reasons about the room, not about canon — the entity bodies, locked fields, and
    // hidden secrets extraction needs would only dilute the one job it has.
    expect(context?.systemPrompt).not.toContain("LOCKED");
    expect(context?.systemPrompt).not.toContain("Hidden secret");
  });

  // The core of the architectural change, asserted directly: showing a pass its own prior answer
  // (or an earlier pass's) is the feedback loop that let one bad derivation launder itself into
  // "confirmed" forever, since nothing ever re-checked it against the transcript. The fix only
  // works if the currently-stored state genuinely never reaches the prompt.
  it("never echoes the currently-stored actors, props, threads, or events back to the model", async () => {
    const campaignId = "scene-state-no-echo";
    await setUpCampaign(campaignId);
    // Deliberately distinct from anything in SCENE_STATE_SCHEMA_EXAMPLE (which is always present
    // in the prompt as the response-shape example) — a name like "the watchman" would collide with
    // the example's own fixture text and produce a false pass regardless of whether the echo bug
    // this test guards against was actually fixed.
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      actors: [{ name: "the stable boy", presence: "present" as const, status: "mucking out a stall", where: "by the paddock" }],
      props: [{ name: "the rusted key", where: "on a nail by the door" }],
      openThreads: [{ id: "who-left-the-gate-open", question: "Who left the gate open?", resolved: false }],
      events: ["The paddock fence was mended after the storm."],
    }));

    const context = await engine.buildSceneStateContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).not.toContain("the stable boy");
    expect(context?.systemPrompt).not.toContain("the rusted key");
    expect(context?.systemPrompt).not.toContain("Who left the gate open?");
    expect(context?.systemPrompt).not.toContain("who-left-the-gate-open");
    expect(context?.systemPrompt).not.toContain("The paddock fence was mended");
  });

  it("shows `previously` as reference-only context, distinct from what this pass is deriving", async () => {
    const campaignId = "scene-state-previously";
    await setUpCampaign(campaignId);
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      previously: "You took the contract and lost the box in the North Woods.",
    }));

    const context = await engine.buildSceneStateContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).toContain("## Previously — before this scene");
    expect(context?.systemPrompt).toContain("You took the contract and lost the box");
    expect(context?.systemPrompt).toContain("reference only");
  });

  // The same structural exclusion as extraction.ts — an out-of-character line is the player talking
  // to the GM, not a report of who's actually in the room, and must never be read as one.
  it("excludes an OOC player turn from the transcript this pass reads", async () => {
    const campaignId = "scene-state-ooc-exclusion";
    await store.createCampaign({
      id: campaignId,
      name: "OOC Test",
      description: "",
      styleNotes: "",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      immersiveModeDefault: true,
      recentSceneWindow: 3,
      activeSceneIndex: 0,
    });
    await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Arrival", startedAt: nowIso() });
    await store.appendTurn(campaignId, "scene-0000", {
      role: "player",
      text: "wait, is Avena still holding the lantern from two scenes ago?",
      ooc: true,
    });
    await store.appendTurn(campaignId, "scene-0000", {
      role: "gm",
      text: "The corridor narrows, torchlight guttering against the stone.",
      ooc: false,
    });

    const context = await engine.buildSceneStateContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).not.toContain("Avena still holding the lantern");
    expect(context?.systemPrompt).not.toContain("Player:");
    expect(context?.systemPrompt).toContain("GM: The corridor narrows, torchlight guttering against the stone.");
  });
});

// Direct, pure-function tests against the reducer — see the module doc in scene-state.ts for why
// this replaced the old patch-based `applySceneStatePatch`: a full derivation replaces stored state
// wholesale, with four deterministic ratchets pulling specific values forward from `current`.
describe("applyDerivedSceneState — thread list corruption", () => {
  function sceneStateFixture(overrides: Partial<SceneState> = {}): SceneState {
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

  function derivedFixture(overrides: Partial<DerivedSceneState> = {}): DerivedSceneState {
    return { actors: [], props: [], openQuestions: [], events: [], location: "", time: "", tone: "", ...overrides };
  }

  function thread(id: string, question: string, resolved = false): SceneThread {
    return { id, question, resolved };
  }

  const noPlayers = new Set<string>();

  // The exact shape observed in 0000-oakhaven: the model echoed a real thread's own id back through
  // its open-questions list instead of leaving it alone.
  it("skips a derived question that exactly matches an existing thread id", () => {
    const current = sceneStateFixture({ openThreads: [thread("kaeled-silence", "Why is Kaeled so quiet?")] });
    const derived = derivedFixture({ openQuestions: ["kaeled-silence"] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(1);
    expect(result.openThreads[0].question).toBe("Why is Kaeled so quiet?");
  });

  // The other half of the same bug: an id-shaped echo for a thread that may have since been pruned,
  // so it won't even match anything in `current`. The shape alone is enough to know it isn't a real
  // question.
  it("skips a derived question shaped like a generated thread id, even one with no matching existing thread", () => {
    const current = sceneStateFixture({ openThreads: [thread("thread-1", "What is the trap Avena senses?")] });
    const derived = derivedFixture({ openQuestions: ["thread-1784113222938-dnuo1q"] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(1);
    expect(result.openThreads.some((t) => t.question === "thread-1784113222938-dnuo1q")).toBe(false);
  });

  // A restated open question keeps its original id rather than forking into a second thread — but
  // under full derivation the CURRENT phrasing wins (this pass's own fresh reading of the
  // transcript), unlike the old patch model, which simply dropped the restatement and kept the
  // original wording untouched. One thread either way; that's the bug this guards.
  it("re-derives an already-open thread under its existing id instead of forking a duplicate", () => {
    const current = sceneStateFixture({
      openThreads: [thread("thread-1", "What is the nature of the trap Avena senses in Oakhaven?")],
    });
    const derived = derivedFixture({ openQuestions: ["what is the nature of the trap avena senses in oakhaven"] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(1);
    expect(result.openThreads[0].id).toBe("thread-1");
    expect(result.openThreads[0].resolved).toBe(false);
  });

  // Resolution by omission's other edge: the fiction re-raises a question that was already marked
  // resolved. It reopens under the SAME id (not a new one), and the stale resolved duplicate that
  // `current` still carries for the same text doesn't survive alongside it.
  it("re-opens a previously resolved thread under its original id when a derivation re-asserts the same question", () => {
    const current = sceneStateFixture({ openThreads: [thread("thread-1", "Who took the drivers?", true)] });
    const derived = derivedFixture({ openQuestions: ["Who took the drivers?"] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(1);
    expect(result.openThreads[0]).toMatchObject({ id: "thread-1", resolved: false });
  });

  // The live churn this exists to stop (valerius, scene-0000): each derivation rephrases its
  // questions slightly, and exact-text matching treated every rephrasing as a brand-new question —
  // twenty resolved threads piled up, four of them paraphrases of "what is the true nature of the
  // herald". A paraphrase above the similarity threshold continues the existing thread.
  it("continues an existing thread when a derivation paraphrases its question, instead of resolve-and-mint churn", () => {
    const current = sceneStateFixture({ openThreads: [thread("thread-1", "What is the true nature of the herald?")] });
    const derived = derivedFixture({ openQuestions: ["What is the true nature of the herald identified as Vael?"] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(1);
    expect(result.openThreads[0]).toMatchObject({ id: "thread-1", resolved: false });
    expect(result.openThreads[0].question).toBe("What is the true nature of the herald identified as Vael?");
  });

  // The similarity floor's other half: shared interrogative scaffolding ("what is the true nature
  // of...") must not merge questions about different subjects — that would silently fuse two real
  // mysteries into one thread.
  it("keeps a same-shaped question about a different subject as its own thread", () => {
    const current = sceneStateFixture({ openThreads: [thread("thread-1", "What is the true nature of the herald?")] });
    const derived = derivedFixture({ openQuestions: ["What is the true nature of the winter?"] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(2);
    expect(result.openThreads.find((t) => t.id === "thread-1")).toMatchObject({ resolved: true });
    const winter = result.openThreads.find((t) => t.question.includes("winter"));
    expect(winter).toMatchObject({ resolved: false });
    expect(winter?.id).not.toBe("thread-1");
  });

  it("prefers continuing a live thread over resurrecting a resolved one when both are similar enough", () => {
    const current = sceneStateFixture({
      openThreads: [
        thread("t-settled", "What is the true nature of the herald known as Vael?", true),
        thread("t-live", "What is the true nature of the herald?"),
      ],
    });
    const derived = derivedFixture({ openQuestions: ["What is the true nature of the herald Vael?"] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    const open = result.openThreads.filter((t) => !t.resolved);
    expect(open).toHaveLength(1);
    expect(open[0].id).toBe("t-live");
    expect(result.openThreads.find((t) => t.id === "t-settled")).toMatchObject({ resolved: true });
  });

  it("lets each existing thread be claimed by at most one derived question — the second paraphrase mints its own id", () => {
    const current = sceneStateFixture({ openThreads: [thread("thread-1", "What is the true nature of the herald?")] });
    const derived = derivedFixture({
      openQuestions: ["What is the true nature of the herald Vael?", "What is the true nature of Vael the herald?"],
    });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(2);
    const ids = result.openThreads.map((t) => t.id);
    expect(ids).toContain("thread-1");
    expect(new Set(ids).size).toBe(2);
    expect(result.openThreads.every((t) => !t.resolved)).toBe(true);
  });

  it("collapses in-derivation duplicates — the same question proposed twice in one response becomes one thread", () => {
    const current = sceneStateFixture();
    const derived = derivedFixture({
      openQuestions: ["Who killed the man who went to piss?", "who killed the man who went to piss"],
    });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(1);
    expect(result.openThreads[0].question).toBe("Who killed the man who went to piss?");
    expect(result.openThreads[0].resolved).toBe(false);
  });

  // Self-healing pre-corrupted state on disk: a real question logged three times under three
  // generated ids (one an id-shaped echo, two restatements) collapses to one thread the moment a
  // clean derivation re-asserts the real question — matched to whichever surviving id `healThreads`
  // kept, and correctly still open because this derivation DID re-report it.
  it("self-heals a pre-corrupted current when a derivation re-asserts the one real question underneath it", () => {
    const current = sceneStateFixture({
      openThreads: [
        thread("thread-1", "What is the nature of the trap Avena senses in Oakhaven?"),
        thread("kaeled-silence", "kaeled-silence"),
        thread("thread-1784113222938-dnuo1q", "What is the nature of the trap Avena senses in Oakhaven?"),
        thread("thread-2", "what is the Nature of the trap Avena senses in oakhaven"),
      ],
    });
    const derived = derivedFixture({ openQuestions: ["What is the nature of the trap Avena senses in Oakhaven?"] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    // Only the first real occurrence survives; the id-echoed entry and the duplicate restatement
    // are gone, and the survivor is still open because the derivation re-asserted it.
    expect(result.openThreads).toHaveLength(1);
    expect(result.openThreads[0]).toMatchObject({
      id: "thread-1",
      question: "What is the nature of the trap Avena senses in Oakhaven?",
      resolved: false,
    });
  });

  it("still mints a fresh id for a genuinely new question alongside a re-asserted existing one", () => {
    const current = sceneStateFixture({ openThreads: [thread("thread-1", "Who took the drivers?")] });
    const derived = derivedFixture({ openQuestions: ["Who took the drivers?", "What is behind the locked door?"] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(2);
    expect(result.openThreads.find((t) => t.question === "Who took the drivers?")).toMatchObject({
      id: "thread-1",
      resolved: false,
    });
    const fresh = result.openThreads.find((t) => t.question === "What is behind the locked door?");
    expect(fresh?.resolved).toBe(false);
    expect(fresh?.id).not.toBe("thread-1");
  });

  // Resolution by omission, the replacement for the old `resolveThreads` id list: a thread the
  // derivation simply doesn't mention anymore has been answered or abandoned by the fiction. Also
  // exercises self-healing at the same time — the surviving thread is the healed one, and IT is
  // what flips to resolved, not a duplicate.
  it("resolves a surviving thread, after self-healing removes its duplicates, when a derivation stops reporting it as open", () => {
    const current = sceneStateFixture({
      openThreads: [thread("thread-1", "Who took the drivers?"), thread("thread-2", "who took the drivers")],
    });
    const derived = derivedFixture({ openQuestions: [] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.openThreads).toHaveLength(1);
    expect(result.openThreads[0]).toMatchObject({ id: "thread-1", resolved: true });
  });
});

describe("applyDerivedSceneState — pronoun and description ratchet", () => {
  function sceneStateFixture(overrides: Partial<SceneState> = {}): SceneState {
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

  function derivedFixture(overrides: Partial<DerivedSceneState> = {}): DerivedSceneState {
    return { actors: [], props: [], openQuestions: [], events: [], location: "", time: "", tone: "", ...overrides };
  }

  function guard(overrides: Partial<SceneActor> = {}): SceneActor {
    return { name: "the human guard", presence: "present", status: "checking papers", where: "at the gate desk", ...overrides };
  }

  const noPlayers = new Set<string>();

  // The compute-side guarantee the whole task exists for: this is the exact live incident replayed
  // as a full re-derivation, not a coherence-gate check — the derivation pass itself proposed the
  // contradicting state (exactly what a live model did, because the transcript it just re-read
  // contains its own earlier contradictory prose), and the ratchet must refuse it regardless.
  it("keeps the first-recorded pronoun when a fresh derivation proposes a different one for the same actor", () => {
    const current = sceneStateFixture({ actors: [guard({ pronouns: "he" })] });
    const derived = derivedFixture({
      actors: [guard({ pronouns: "she", status: "a woman, weather-lined, spear in hand" })],
    });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors).toHaveLength(1);
    expect(result.actors[0].pronouns).toBe("he");
    // Confirms this isn't a blanket "ignore the whole derived record" — every other field is
    // authoritative from the fresh derivation, same as any other replaced field.
    expect(result.actors[0].status).toBe("a woman, weather-lined, spear in hand");
  });

  it("still sets pronouns normally when the existing record has none yet", () => {
    const current = sceneStateFixture({ actors: [guard({ pronouns: undefined })] });
    const derived = derivedFixture({ actors: [guard({ pronouns: "he" })] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors[0].pronouns).toBe("he");
  });

  it("leaves pronouns unset when neither the existing record nor the derivation ever set it", () => {
    const current = sceneStateFixture({ actors: [guard({ pronouns: undefined })] });
    const derived = derivedFixture({ actors: [guard({ status: "still checking papers" })] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors[0].pronouns).toBeUndefined();
    expect(result.actors[0].status).toBe("still checking papers");
  });

  it("is immutable across the leading-article spelling variant too — same actor, different name form", () => {
    const current = sceneStateFixture({ actors: [guard({ name: "the human guard", pronouns: "he" })] });
    const derived = derivedFixture({ actors: [guard({ name: "human guard", pronouns: "she" })] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors).toHaveLength(1);
    expect(result.actors[0].pronouns).toBe("he");
  });

  it("does not let pronoun immutability affect a genuinely different actor", () => {
    const current = sceneStateFixture({ actors: [guard({ name: "the human guard", pronouns: "he" })] });
    const derived = derivedFixture({
      actors: [
        guard({ name: "the human guard", pronouns: "he" }),
        guard({ name: "the innkeeper", pronouns: "she", status: "pouring ale" }),
      ],
    });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors).toHaveLength(2);
    expect(result.actors.find((a) => a.name === "the human guard")?.pronouns).toBe("he");
    expect(result.actors.find((a) => a.name === "the innkeeper")?.pronouns).toBe("she");
  });

  // The other half of the live incident: the guard didn't just change pronoun, the whole physical
  // read changed with it ("middle-aged man with a clipboard" to "weather-lined woman with a
  // spear"). `description` gets the identical ratchet, independently of pronouns.
  it("keeps the first-recorded description when a fresh derivation proposes a contradicting one", () => {
    const current = sceneStateFixture({ actors: [guard({ description: "a middle-aged man with a clipboard" })] });
    const derived = derivedFixture({
      actors: [guard({ description: "a weather-lined woman with a spear", status: "waves you through" })],
    });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors).toHaveLength(1);
    expect(result.actors[0].description).toBe("a middle-aged man with a clipboard");
    expect(result.actors[0].status).toBe("waves you through");
  });

  it("still sets description normally when the existing record has none yet", () => {
    const current = sceneStateFixture({ actors: [guard({ description: undefined })] });
    const derived = derivedFixture({ actors: [guard({ description: "a heavyset man with a ledger" })] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors[0].description).toBe("a heavyset man with a ledger");
  });

  it("leaves description unset when neither the existing record nor the derivation ever set it", () => {
    const current = sceneStateFixture({ actors: [guard({ description: undefined })] });
    const derived = derivedFixture({ actors: [guard({ status: "still checking papers" })] });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors[0].description).toBeUndefined();
  });

  // Confirms the two ratcheted fields are independent guarantees, not one bundled "identity"
  // check — a derivation can win on one and be refused the other in the same pass.
  it("locks pronouns and description independently — a derivation can set one and be refused the other", () => {
    const current = sceneStateFixture({ actors: [guard({ pronouns: "he", description: undefined })] });
    const derived = derivedFixture({
      actors: [guard({ pronouns: "she", description: "a weather-lined woman with a spear" })],
    });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors[0].pronouns).toBe("he");
    expect(result.actors[0].description).toBe("a weather-lined woman with a spear");
  });
});

describe("applyDerivedSceneState — entityId enrichment", () => {
  function sceneStateFixture(overrides: Partial<SceneState> = {}): SceneState {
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

  function derivedFixture(overrides: Partial<DerivedSceneState> = {}): DerivedSceneState {
    return { actors: [], props: [], openQuestions: [], events: [], location: "", time: "", tone: "", ...overrides };
  }

  const noPlayers = new Set<string>();

  // The opposite direction from the pronoun ratchet, deliberately: a manifest link established by
  // an earlier pass must not be lost just because this pass's fresh reading happened not to restate
  // it — but the derivation's OWN entityId, when it has one, still wins (it's reading the same
  // manifest fresh, so if it names an id, that's still the current answer).
  it("inherits an actor's entityId from `current` when the derivation omits it", () => {
    const current = sceneStateFixture({
      actors: [{ entityId: "faelen", name: "Faelen", presence: "present", status: "wary", where: "beside you" }],
    });
    const derived = derivedFixture({
      actors: [{ name: "Faelen", presence: "present", status: "kneeling by the ward-stone", where: "three paces ahead" }],
    });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors[0]).toMatchObject({ entityId: "faelen", status: "kneeling by the ward-stone" });
  });

  it("keeps the derivation's own entityId when it names one, even if it differs from current's", () => {
    const current = sceneStateFixture({
      actors: [{ entityId: "old-id", name: "Faelen", presence: "present", status: "wary", where: "beside you" }],
    });
    const derived = derivedFixture({
      actors: [{ entityId: "faelen", name: "Faelen", presence: "present", status: "kneeling", where: "ahead" }],
    });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.actors[0].entityId).toBe("faelen");
  });

  it("does the same entityId enrichment for props", () => {
    const current = sceneStateFixture({
      props: [{ entityId: "mourning-blade", name: "The Mourning Blade", where: "at your belt" }],
    });
    const derived = derivedFixture({
      props: [{ name: "The Mourning Blade", where: "sheathed, gone quiet and cold" }],
    });

    const result = engine.applyDerivedSceneState(current, derived, noPlayers);

    expect(result.props[0]).toMatchObject({ entityId: "mourning-blade", where: "sheathed, gone quiet and cold" });
  });
});

describe("applyDerivedSceneState — player exclusion", () => {
  function sceneStateFixture(overrides: Partial<SceneState> = {}): SceneState {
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

  function derivedFixture(overrides: Partial<DerivedSceneState> = {}): DerivedSceneState {
    return { actors: [], props: [], openQuestions: [], events: [], location: "", time: "", tone: "", ...overrides };
  }

  // The roster renders to the GM as "who is here *besides you*" — enforced here from the store's
  // own `isPlayer` flag rather than trusted to a derivation that was explicitly told never to list
  // the player but might anyway.
  it("drops a derived actor matching a player key even if the derivation lists them", () => {
    const current = sceneStateFixture();
    const derived = derivedFixture({
      actors: [
        { entityId: "sir-barthan", name: "Sir Barthan", presence: "present", status: "questioning the guard", where: "the solar" },
        { name: "the guard", presence: "present", status: "answering", where: "the solar" },
      ],
    });
    const playerKeys = new Set(["sirbarthan"]);

    const result = engine.applyDerivedSceneState(current, derived, playerKeys);

    expect(result.actors).toHaveLength(1);
    expect(result.actors[0].name).toBe("the guard");
  });
});

describe("applyDerivedSceneState — location", () => {
  function sceneStateFixture(overrides: Partial<SceneState> = {}): SceneState {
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

  function derivedFixture(overrides: Partial<DerivedSceneState> = {}): DerivedSceneState {
    return { actors: [], props: [], openQuestions: [], events: [], location: "", time: "", tone: "", ...overrides };
  }

  // Live bug this whole field exists for: a townhouse established as Upper-City-adjacent across an
  // entire prior scene, then the very next reply stepped straight out its door into Low-Town with
  // zero travel narrated. A fresh, non-empty derivation always wins — the location is meant to
  // track the CURRENT physical setting, and the model is explicitly told to report the destination
  // if the scene moved.
  it("takes the fresh derivation when it reports a location", () => {
    const current = sceneStateFixture({ location: "the muster yard" });
    const derived = derivedFixture({ location: "Seraphine's townhouse, Upper City" });

    const result = engine.applyDerivedSceneState(current, derived, new Set());

    expect(result.location).toBe("Seraphine's townhouse, Upper City");
  });

  // Unlike `events` (safe to fully replace), an empty derived location most likely means "the
  // transcript didn't make it obvious this turn" rather than "the scene has no location" — so
  // blanking an already-established fact here would throw away the one anchor this field exists to
  // provide, on nothing more than the model being unsure for one pass.
  it("falls back to the existing location when this derivation doesn't report one", () => {
    const current = sceneStateFixture({ location: "the muster yard" });
    const derived = derivedFixture({ location: "" });

    const result = engine.applyDerivedSceneState(current, derived, new Set());

    expect(result.location).toBe("the muster yard");
  });

  it("stays empty when neither the current state nor this derivation has a location", () => {
    const current = sceneStateFixture();
    const derived = derivedFixture();

    const result = engine.applyDerivedSceneState(current, derived, new Set());

    expect(result.location).toBe("");
  });
});

// Gap 4/5 from the structured-state review: `time` and `tone` are derived and ratcheted exactly
// like `location` above — same fallback-to-current-when-empty reasoning, same "a fresh non-empty
// derivation always wins" rule.
describe("applyDerivedSceneState — time and tone", () => {
  function sceneStateFixture(overrides: Partial<SceneState> = {}): SceneState {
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

  function derivedFixture(overrides: Partial<DerivedSceneState> = {}): DerivedSceneState {
    return { actors: [], props: [], openQuestions: [], events: [], location: "", time: "", tone: "", ...overrides };
  }

  it("takes the fresh derivation when it reports a time", () => {
    const current = sceneStateFixture({ time: "midmorning" });
    const derived = derivedFixture({ time: "the same night, an hour on" });

    const result = engine.applyDerivedSceneState(current, derived, new Set());

    expect(result.time).toBe("the same night, an hour on");
  });

  it("falls back to the existing time when this derivation doesn't report one", () => {
    const current = sceneStateFixture({ time: "midmorning" });
    const derived = derivedFixture({ time: "" });

    const result = engine.applyDerivedSceneState(current, derived, new Set());

    expect(result.time).toBe("midmorning");
  });

  it("stays empty when neither the current state nor this derivation has a time", () => {
    const result = engine.applyDerivedSceneState(sceneStateFixture(), derivedFixture(), new Set());

    expect(result.time).toBe("");
  });

  it("takes the fresh derivation when it reports a tone", () => {
    const current = sceneStateFixture({ tone: "warm, comic banter" });
    const derived = derivedFixture({ tone: "tense, quiet dread" });

    const result = engine.applyDerivedSceneState(current, derived, new Set());

    expect(result.tone).toBe("tense, quiet dread");
  });

  it("falls back to the existing tone when this derivation doesn't report one", () => {
    const current = sceneStateFixture({ tone: "warm, comic banter" });
    const derived = derivedFixture({ tone: "" });

    const result = engine.applyDerivedSceneState(current, derived, new Set());

    expect(result.tone).toBe("warm, comic banter");
  });

  it("stays empty when neither the current state nor this derivation has a tone", () => {
    const result = engine.applyDerivedSceneState(sceneStateFixture(), derivedFixture(), new Set());

    expect(result.tone).toBe("");
  });
});
