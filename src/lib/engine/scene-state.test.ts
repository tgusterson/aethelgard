import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso, type AiConfig } from "@/lib/schema";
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
  await store.appendTurn(id, "scene-0000", { role: "player", text: "I hold her up so she can see him." });
  await store.appendTurn(id, "scene-0000", {
    role: "gm",
    text: "The phantom dissolves into ink-rain, falling upward. Mara's light-body unmakes, scattering into motes.",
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
        upsertActors: [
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
  // "the ink-phantom". The seeded roster entry carried the entityId; the model's patch didn't. On a
  // single `entityId || name` key those became "inkphantom" and "theinkphantom", and the creature
  // was listed twice — once alive at the summit, once dissolved into rain — so the headcount still
  // counted the corpse as standing there.
  it("matches across the definite article when one mention carries an entityId and the other doesn't", async () => {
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
        upsertActors: [{ name: "the ink-phantom", presence: "dead", status: "dissolved into ink-rain", where: "gone" }],
      })
    );
    try {
      await engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const actors = (await store.readScene(campaignId, "scene-0000"))!.meta.state.actors;
    expect(actors).toHaveLength(1);
    // Updated in place, and the entityId established by the first mention survives the second.
    expect(actors[0]).toMatchObject({ entityId: "ink-phantom", presence: "dead", status: "dissolved into ink-rain" });
    expect(actors.filter((a) => a.presence === "present")).toHaveLength(0);
  });

  // Both halves of this were observed live in the-long-silence scene 2: the roster listed Sir
  // Barthan and Tharkun twice each — once under their entity id, once under their display name —
  // and Sir Barthan is the player, so the headcount asserted "5 people besides you" for a room
  // holding two NPCs, with the knight in two rooms at once.
  it("keys the roster by identity rather than spelling, and never lists the player", async () => {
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
        upsertActors: [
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
    // Duplicates already on disk collapse too — the scene repairs itself rather than carrying the
    // fork forever — the player is dropped from a list that means "besides you", and the surviving
    // entry keeps the newest status while retaining the entityId the patch established.
    expect(actors).toHaveLength(1);
    expect(actors[0]).toMatchObject({
      entityId: "steward-tharkun",
      name: "Steward Tharkun",
      status: "pouring wine",
      where: "the solar",
    });
  });

  it("leaves scene state untouched when the patch is empty (the normal, common case)", async () => {
    const campaignId = "scene-state-noop";
    await setUpCampaign(campaignId);
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      actors: [{ name: "Faelen", presence: "present" as const, status: "wary", where: "beside you" }],
    }));

    const { server, baseUrl } = await startMockServer(JSON.stringify({ upsertActors: [] }));
    try {
      await engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const actors = (await store.readScene(campaignId, "scene-0000"))!.meta.state.actors;
    expect(actors).toEqual([
      { entityId: undefined, name: "Faelen", presence: "present", status: "wary", where: "beside you" },
    ]);
  });

  // The fix for the worst bug found in real play: a prisoner's testimony flatly contradicted what
  // the player had actually done two scenes earlier — the box was already gone, but Marten narrated
  // it as still sitting in camp. Logging the settled fact when it happens is what gives a much
  // later reply something to read instead of reconstructing (and getting wrong) from memory.
  it("appends new events without disturbing existing ones, in order", async () => {
    const campaignId = "scene-state-events";
    await setUpCampaign(campaignId);
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      events: ["The caravan was ambushed on the north road; the lockbox was taken."],
    }));

    const { server, baseUrl } = await startMockServer(
      JSON.stringify({
        events: ["The runner took the lockbox and rode north; you broke off pursuit and found the key in the streambed."],
      })
    );
    try {
      await engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const events = (await store.readScene(campaignId, "scene-0000"))!.meta.state.events;
    expect(events).toEqual([
      "The caravan was ambushed on the north road; the lockbox was taken.",
      "The runner took the lockbox and rode north; you broke off pursuit and found the key in the streambed.",
    ]);
  });

  it("treats a patch containing only new events as a real change, not a no-op", async () => {
    const campaignId = "scene-state-events-only";
    await setUpCampaign(campaignId);

    const { server, baseUrl } = await startMockServer(JSON.stringify({ events: ["The warg died in one strike."] }));
    try {
      await engine.runSceneStateUpdate(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const events = (await store.readScene(campaignId, "scene-0000"))!.meta.state.events;
    expect(events).toEqual(["The warg died in one strike."]);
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
  it("shows the roster with presence, the manifest, and thread ids — and nothing about canon", async () => {
    const campaignId = "scene-state-context";
    await setUpCampaign(campaignId);
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      actors: [{ name: "the watchman", presence: "present" as const, status: "awake", where: "by the fire" }],
      props: [{ name: "the lockbox", where: "beside the fire" }],
      openThreads: [{ id: "who-took-drivers", question: "Who took the drivers?", resolved: false }],
    }));

    const context = await engine.buildSceneStateContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).toContain("- the watchman — present — awake — by the fire");
    expect(context?.systemPrompt).toContain("- the lockbox — beside the fire");
    expect(context?.systemPrompt).toContain("[id: who-took-drivers]");
    expect(context?.systemPrompt).toContain("## Entity manifest");
    // This pass reasons about the room, not about canon — the entity bodies, locked fields, and
    // hidden secrets extraction needs would only dilute the one job it has.
    expect(context?.systemPrompt).not.toContain("LOCKED");
    expect(context?.systemPrompt).not.toContain("Hidden secret");
  });

  it("shows established events so the model knows what not to re-log or contradict", async () => {
    const campaignId = "scene-state-context-events";
    await setUpCampaign(campaignId);
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      events: ["The runner took the lockbox and rode north."],
    }));

    const context = await engine.buildSceneStateContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).toContain("Established events (do not repeat or contradict any of these):");
    expect(context?.systemPrompt).toContain("- The runner took the lockbox and rode north.");
  });
});
