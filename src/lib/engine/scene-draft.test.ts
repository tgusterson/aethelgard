import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso, type AiConfig } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type * as EngineModule from "./scene-draft";

let store: typeof StoreModule;
let engine: typeof EngineModule;
let campaignsRoot: string;
let capturedSystemPrompt: string | undefined;

function startMockServer(content: string): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const body: Buffer[] = [];
      req.on("data", (c) => body.push(c));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(body).toString("utf8"));
          capturedSystemPrompt = parsed.messages?.[0]?.content;
        } catch {
          // ignore
        }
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
  campaignsRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-scene-draft-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = campaignsRoot;
  store = await import("@/lib/store");
  engine = await import("./scene-draft");
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(campaignsRoot, { recursive: true, force: true });
});

async function setUpCampaign(id: string) {
  await store.createCampaign({
    id,
    name: "The Long Silence",
    description: "A grim border town cold war.",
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
      id: "captain-vane",
      type: "character",
      name: "Captain Vane",
      summary: "The pragmatic captain of the Oakhalt town guard.",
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
}

describe("generateSceneDraft", () => {
  // The draft path doesn't go through applyDerivedSceneState, so it had no player exclusion at all —
  // observed live: a drafted scene opened with "Sir Barthan — present — arrived at the guardhouse"
  // on the roster, i.e. the player listed among the people they were about to walk in and meet.
  it("never seeds the player onto the roster, whichever form the model names them by", async () => {
    const campaignId = "scene-draft-player";
    await setUpCampaign(campaignId);
    await store.writeEntity(
      campaignId,
      {
        id: "sir-barthan",
        type: "character",
        name: "Sir Barthan",
        summary: "A hedge knight.",
        surface: "",
        tags: [],
        locked: [],
        guarded: [],
        inventory: [],
        fields: {},
        competences: [],
        pinned: false,
        isPlayer: true,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      ""
    );

    const { server, baseUrl } = await startMockServer(
      JSON.stringify({
        purpose: "Report to Vane.",
        actors: [
          { entityId: "sir-barthan", name: "Sir Barthan", status: "arrived", where: "the guardhouse" },
          { name: "sir-barthan", status: "arrived", where: "the guardhouse" },
          { entityId: "captain-vane", name: "Captain Vane", status: "pacing", where: "his office" },
        ],
        props: [],
        openThreads: [],
      })
    );
    try {
      const outcome = await engine.generateSceneDraft(aiConfigFor(baseUrl), campaignId, (await store.readCampaign(campaignId))!);
      if (!outcome.ok) throw new Error(outcome.error);
      // Both the display-name and entity-id spellings of the player are dropped; Vane survives.
      expect(outcome.result.draft.actors).toHaveLength(1);
      expect(outcome.result.draft.actors[0].name).toBe("Captain Vane");
    } finally {
      server.close();
    }
  });

  it("proposes a validated scene state, dropping malformed items rather than the whole draft", async () => {
    const campaignId = "scene-draft-valid";
    await setUpCampaign(campaignId);
    await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Arrival", startedAt: nowIso() });
    await store.appendTurn(campaignId, "scene-0000", {
      role: "gm",
      text: "Dawn breaks. The rain finally stops. A key sits on a rock, waiting.",
      ooc: false,
    });

    const proposedJson = JSON.stringify({
      purpose: "Investigate who left the key.",
      actors: [
        { entityId: "captain-vane", name: "Captain Vane", status: "waiting", where: "the barracks" },
        { name: "no status field here" }, // invalid — missing required `status`
      ],
      props: [{ name: "the key", where: "on a flat rock" }],
      openThreads: [{ id: "who-left-it", question: "Who left the key?", resolved: false }],
    });

    const campaign = await store.readCampaign(campaignId);
    if (!campaign) throw new Error("expected campaign");

    const { server, baseUrl } = await startMockServer(proposedJson);
    let outcome: Awaited<ReturnType<typeof engine.generateSceneDraft>>;
    try {
      outcome = await engine.generateSceneDraft(aiConfigFor(baseUrl), campaignId, campaign, "scene-0000");
    } finally {
      server.close();
    }

    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.draft.purpose).toBe("Investigate who left the key.");
    expect(outcome.result.draft.actors).toHaveLength(1);
    expect(outcome.result.draft.actors[0].entityId).toBe("captain-vane");
    expect(outcome.result.draft.props).toEqual([{ entityId: undefined, name: "the key", where: "on a flat rock" }]);
    expect(outcome.result.draft.openThreads).toHaveLength(1);
    expect(outcome.result.skipped.some((s) => s.includes("actors[1]"))).toBe(true);

    // The boundary is the compaction point, so the draft reads the whole prior scene, not a tail —
    // the old four-turn window meant a scene's opening beats were never summarised at all and simply
    // left the campaign.
    expect(capturedSystemPrompt).toContain("The scene that just ended, in full");
    expect(capturedSystemPrompt).toContain("A key sits on a rock");
    expect(capturedSystemPrompt).toContain("captain-vane — Captain Vane (character)");
    // And it's asked to rewrite the rolling recap, not append to it.
    expect(capturedSystemPrompt).toContain("Rewrite — do not append to");
  });

  // The compaction has to ROLL: each boundary folds the previous recap plus the scene that just
  // ended into one rewritten recap. Feeding the old recap back in is what makes it cover the whole
  // campaign rather than only the most recent scene — and rewriting rather than appending is what
  // keeps it bounded instead of growing like the entity bodies did.
  it("feeds the prior recap back in and takes a rewritten one out", async () => {
    const campaignId = "scene-draft-rolling";
    await setUpCampaign(campaignId);
    await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Arrival", startedAt: nowIso() });
    await store.appendTurn(campaignId, "scene-0000", {
      role: "gm",
      text: "The streambed is dry. On a flat rock, half-hidden by moss, an iron key sits placed deliberately.",
      ooc: false,
    });
    await store.updateSceneState(campaignId, "scene-0000", () => ({
      previously: "You took Thregar's contract and lost the lockbox in the North Woods.",
      events: ["You found a deliberately-placed iron key at the dry streambed."],
      purpose: "Recover the lockbox and learn who has it.",
    }));

    const campaign = await store.readCampaign(campaignId);
    if (!campaign) throw new Error("expected campaign");

    const rewritten =
      "You took Thregar's contract, lost the box to a runner, and walked out of the North Woods with " +
      "nothing but a key someone left for you to find.";
    const { server, baseUrl } = await startMockServer(
      JSON.stringify({ purpose: "Ask Thregar about the key.", actors: [], props: [], openThreads: [], previously: rewritten })
    );
    let outcome: Awaited<ReturnType<typeof engine.generateSceneDraft>>;
    try {
      outcome = await engine.generateSceneDraft(aiConfigFor(baseUrl), campaignId, campaign, "scene-0000");
    } finally {
      server.close();
    }

    if (!outcome.ok) throw new Error(outcome.error);
    // All four inputs reached the compaction pass.
    expect(capturedSystemPrompt).toContain("The recap as it stood BEFORE the scene below");
    expect(capturedSystemPrompt).toContain("You took Thregar's contract and lost the lockbox");
    expect(capturedSystemPrompt).toContain("Settled beats of the scene below");
    expect(capturedSystemPrompt).toContain("deliberately-placed iron key");
    // Mismatch fix from the structured-state review: the compaction pass now knows what the
    // ending scene was FOR, not just its raw transcript — without this it had to guess whether
    // the purpose was resolved, failed, or abandoned.
    expect(capturedSystemPrompt).toContain("What the scene that just ended was FOR");
    expect(capturedSystemPrompt).toContain("Recover the lockbox and learn who has it.");
    // And the rewritten recap comes back out, replacing rather than accumulating.
    expect(outcome.result.draft.previously).toBe(rewritten);
    // `events` never crosses the boundary — it's folded into the recap and starts empty, or the log
    // would grow campaign-long.
    expect(outcome.result.draft.events).toEqual([]);
  });

  it("frames the prompt as the very first scene when there's no prior scene to continue from", async () => {
    const campaignId = "scene-draft-first";
    await setUpCampaign(campaignId);

    const campaign = await store.readCampaign(campaignId);
    if (!campaign) throw new Error("expected campaign");

    const { server, baseUrl } = await startMockServer(JSON.stringify({ purpose: "", actors: [], props: [], openThreads: [] }));
    try {
      await engine.generateSceneDraft(aiConfigFor(baseUrl), campaignId, campaign);
    } finally {
      server.close();
    }

    expect(capturedSystemPrompt).toContain("very first scene of the campaign");
    expect(capturedSystemPrompt).toContain("A grim border town cold war.");
    expect(capturedSystemPrompt).not.toContain("The scene that just ended, in full");
  });

  it("returns an error rather than throwing when the model returns malformed JSON", async () => {
    const campaignId = "scene-draft-bad-json";
    await setUpCampaign(campaignId);
    const campaign = await store.readCampaign(campaignId);
    if (!campaign) throw new Error("expected campaign");

    const { server, baseUrl } = await startMockServer("not actually json");
    let outcome: Awaited<ReturnType<typeof engine.generateSceneDraft>>;
    try {
      outcome = await engine.generateSceneDraft(aiConfigFor(baseUrl), campaignId, campaign);
    } finally {
      server.close();
    }

    expect(outcome.ok).toBe(false);
  });
});

describe("generateOpeningSceneDraft", () => {
  // A brand-new campaign has no store to read from — nothing is persisted until the human accepts
  // the draft — so this path takes the campaign draft's proposed entities directly rather than
  // reading canon from disk, unlike generateSceneDraft above.
  it("builds the manifest from draft entities directly, with no store involved", async () => {
    const draftEntities = [
      {
        id: "captain-vane",
        type: "character" as const,
        name: "Captain Vane",
        summary: "The pragmatic captain of the guard.",
        surface: "",
        tags: [],
        fields: {},
        locked: [],
        competences: [],
        body: "",
        pinned: false,
        isPlayer: false,
      },
      {
        id: "sir-barthan",
        type: "character" as const,
        name: "Sir Barthan",
        summary: "A hedge knight.",
        surface: "",
        tags: [],
        fields: {},
        locked: [],
        competences: [],
        body: "",
        pinned: false,
        isPlayer: true,
      },
    ];

    const proposedJson = JSON.stringify({
      purpose: "Report to Vane at the guardhouse.",
      actors: [
        { entityId: "captain-vane", name: "Captain Vane", status: "waiting", where: "his office" },
        { entityId: "sir-barthan", name: "Sir Barthan", status: "arriving", where: "the doorway" }, // the player — must be dropped
      ],
      props: [],
      openThreads: [],
    });

    const { server, baseUrl } = await startMockServer(proposedJson);
    let outcome: Awaited<ReturnType<typeof engine.generateOpeningSceneDraft>>;
    try {
      outcome = await engine.generateOpeningSceneDraft(aiConfigFor(baseUrl), "The Long Silence", "A grim border town cold war.", draftEntities);
    } finally {
      server.close();
    }

    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.draft.purpose).toBe("Report to Vane at the guardhouse.");
    expect(outcome.result.draft.actors).toHaveLength(1);
    expect(outcome.result.draft.actors[0].name).toBe("Captain Vane");

    expect(capturedSystemPrompt).toContain("captain-vane — Captain Vane (character)");
    expect(capturedSystemPrompt).toContain("very first scene of the campaign");
    expect(capturedSystemPrompt).toContain("A grim border town cold war.");
  });

  // Backs the "Regenerate" button on the campaign-review page's opening-scene editor — a scoped
  // instruction, same idea as campaign-draft.ts's refine targets, just threaded through the
  // existing prompt-builder instead of a new one.
  it("threads an optional author instruction into the prompt", async () => {
    const proposedJson = JSON.stringify({ purpose: "", actors: [], props: [], openThreads: [] });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.generateOpeningSceneDraft(
        aiConfigFor(baseUrl),
        "The Long Silence",
        "A grim border town cold war.",
        [],
        "Open with the player already under arrest."
      );
    } finally {
      server.close();
    }

    expect(capturedSystemPrompt).toContain("Open with the player already under arrest.");
  });

  it("returns an error rather than throwing when the model returns malformed JSON", async () => {
    const { server, baseUrl } = await startMockServer("not actually json");
    let outcome: Awaited<ReturnType<typeof engine.generateOpeningSceneDraft>>;
    try {
      outcome = await engine.generateOpeningSceneDraft(aiConfigFor(baseUrl), "Solo", "", []);
    } finally {
      server.close();
    }

    expect(outcome.ok).toBe(false);
  });
});
