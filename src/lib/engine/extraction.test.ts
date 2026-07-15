import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso, type AiConfig } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type * as EngineModule from "./extraction";

let store: typeof StoreModule;
let engine: typeof EngineModule;
let campaignsRoot: string;

/** Mimics a non-streaming OpenAI-compatible chat completion (extraction never streams). */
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
  campaignsRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-extraction-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = campaignsRoot;
  store = await import("@/lib/store");
  engine = await import("./extraction");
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
      locked: ["canonicalDescription"],
      fields: { canonicalDescription: "Tall, sharp-shouldered.", mood: "wary" },
      competences: [],
      pinned: false,
      isPlayer: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
    "Freeform notes."
  );

  await store.addHiddenSecret(id, {
    id: "secret-vow",
    entityId: "faelen",
    text: "Faelen swore an oath to the tower's last warden.",
    plantedAt: nowIso(),
    revealed: false,
    countdown: {
      id: "cd-vow",
      label: "vow tested",
      startValue: 3,
      current: 3,
      tickTrigger: "entering a warded space",
      effectOnZero: "she must choose",
      triggered: false,
    },
    clues: [{ id: "clue-flinch", text: "She flinches near ward-stones.", status: "unseen" }],
  });

  await store.createScene(id, { id: "scene-0000", index: 0, title: "Arrival", startedAt: nowIso() });
  await store.appendTurn(id, "scene-0000", { role: "player", text: "I ask Faelen about the ward-stones." });
  await store.appendTurn(id, "scene-0000", {
    role: "gm",
    text:
      "Faelen flinches visibly at the mention of ward-stones, her hand tightening on the plumb-line. " +
      "She agrees to help you carry the old ledger back to camp.",
  });
}

describe("runExtraction", () => {
  it("applies valid proposals, drops the locked-field attempt, and skips unresolvable references", async () => {
    const campaignId = "extraction-applied";
    await setUpCampaign(campaignId);

    const proposedJson = JSON.stringify({
      entityUpdates: [
        {
          entityId: "faelen",
          fields: { canonicalDescription: "an invented rewrite", mood: "unsettled" },
        },
      ],
      newEntities: [
        {
          id: "old-ledger",
          type: "item",
          name: "The Old Ledger",
          summary: "A ledger Faelen wants carried back to camp.",
          tags: [],
          fields: {},
        },
      ],
      relationshipEntries: [{ entityId: "faelen", note: "Agreed to help carry the ledger.", tags: ["cooperation"] }],
      clueDeliveries: [
        { entityId: "faelen", secretId: "secret-vow", clueId: "clue-flinch", status: "delivered-seen" },
        { entityId: "faelen", secretId: "secret-vow", clueId: "clue-does-not-exist", status: "delivered-seen" },
      ],
      countdownTicks: [{ entityId: "faelen", secretId: "secret-vow" }, { entityId: "faelen", secretId: "unknown-secret" }],
      contradictions: [
        {
          description: "Faelen seems unusually forthcoming for someone hiding a vow.",
          relatedEntityId: "faelen",
          voidedText: "Faelen speaks openly about the ward-stones.",
          canonicalText: "Faelen is hiding a vow and should be guarded discussing ward-stones.",
        },
      ],
    });

    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const faelen = await store.readEntity(campaignId, "faelen");
    expect(faelen?.entity.fields.canonicalDescription).toBe("Tall, sharp-shouldered."); // locked, unchanged
    expect(faelen?.entity.fields.mood).toBe("unsettled"); // unlocked, applied

    const ledger = await store.readEntity(campaignId, "old-ledger");
    expect(ledger?.entity.name).toBe("The Old Ledger");

    const relationships = await store.readRelationshipLog(campaignId, "faelen");
    expect(relationships.entries).toHaveLength(1);
    expect(relationships.entries[0].note).toContain("carry the ledger");

    const hidden = await store.readHiddenSecrets(campaignId, "faelen");
    expect(hidden.secrets[0].clues[0].status).toBe("delivered-seen");
    expect(hidden.secrets[0].countdown?.current).toBe(2); // ticked once, the unknown-secret tick was skipped

    const log = await store.listExtractionLog(campaignId);
    const entry = log.at(-1);
    expect(entry?.status).toBe("applied");
    expect(entry?.appliedCounts).toEqual({
      entityUpdates: 1,
      newEntities: 1,
      relationshipEntries: 1,
      clueDeliveries: 1,
      countdownTicks: 1,
      countdownDeliveries: 0,
    });
    expect(entry?.contradictions).toHaveLength(1);
    expect(entry?.skipped.some((s) => s.includes("clue-does-not-exist"))).toBe(true);
    expect(entry?.skipped.some((s) => s.includes("unknown-secret"))).toBe(true);

    // The contradiction is also persisted as a reviewable, confirmable flag — never applied
    // automatically, but no longer a dead end either (see audit-flag-store.ts).
    const flags = await store.listAuditFlags(campaignId);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      kind: "canon-contradiction",
      entityId: "faelen",
      voidedText: "Faelen speaks openly about the ward-stones.",
      canonicalText: "Faelen is hiding a vow and should be guarded discussing ward-stones.",
      status: "open",
    });
  });

  it("logs invalid-json instead of throwing when the model returns malformed output", async () => {
    const campaignId = "extraction-bad-json";
    await setUpCampaign(campaignId);

    const { server, baseUrl } = await startMockServer("not actually json");
    try {
      await expect(engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl))).resolves.toBeUndefined();
    } finally {
      server.close();
    }

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.status).toBe("invalid-json");

    // Canon must be untouched.
    const faelen = await store.readEntity(campaignId, "faelen");
    expect(faelen?.entity.fields.mood).toBe("wary");
  });

  it("recovers when the model wraps otherwise-valid JSON in a markdown code fence", async () => {
    const campaignId = "extraction-fenced-json";
    await setUpCampaign(campaignId);

    const fenced = '```json\n{"entityUpdates":[{"entityId":"faelen","fields":{"mood":"resolute"}}]}\n```';
    const { server, baseUrl } = await startMockServer(fenced);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.status).toBe("applied");

    const faelen = await store.readEntity(campaignId, "faelen");
    expect(faelen?.entity.fields.mood).toBe("resolute");
  });

  it("applies valid proposals even when a different category has an invalid item", async () => {
    const campaignId = "extraction-partial-failure";
    await setUpCampaign(campaignId);

    // A real failure mode hit live: the model proposes a new entity with an out-of-enum `type`
    // (e.g. "creature") alongside an otherwise-valid entityUpdate. The bad newEntity must not
    // block the good entityUpdate from applying.
    const mixed = JSON.stringify({
      entityUpdates: [{ entityId: "faelen", fields: { mood: "resolute" } }],
      newEntities: [{ id: "curator", type: "creature", name: "The Curator", summary: "one line", tags: [], fields: {} }],
    });
    const { server, baseUrl } = await startMockServer(mixed);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const log = await store.listExtractionLog(campaignId);
    const entry = log.at(-1);
    expect(entry?.status).toBe("applied");
    expect(entry?.appliedCounts?.entityUpdates).toBe(1);
    expect(entry?.appliedCounts?.newEntities).toBe(0);
    expect(entry?.skipped.some((s) => s.includes("newEntities[0]"))).toBe(true);

    const faelen = await store.readEntity(campaignId, "faelen");
    expect(faelen?.entity.fields.mood).toBe("resolute");
    const curator = await store.readEntity(campaignId, "curator");
    expect(curator).toBeUndefined();
  });

  // The fix for a dead mechanic: a countdown's `effectOnZero` had never been rendered into any
  // prompt in the app's history, so an authored payoff (the pendant's Toll) sat in the file
  // unfired even after the countdown actually reached zero. This confirms the other half of the
  // fix — extraction records that the cost was actually narrated, distinct from the tick that
  // brought it to zero in the first place.
  it("marks a triggered countdown delivered once the scene text actually narrates the cost", async () => {
    const campaignId = "extraction-countdown-delivery";
    await setUpCampaign(campaignId);
    await store.addHiddenSecret(campaignId, {
      id: "secret-toll",
      entityId: "faelen",
      text: "The pendant demands its first Toll.",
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

    const proposedJson = JSON.stringify({
      countdownDeliveries: [{ entityId: "faelen", secretId: "secret-toll" }],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const hidden = await store.readHiddenSecrets(campaignId, "faelen");
    const secret = hidden.secrets.find((s) => s.id === "secret-toll");
    expect(secret?.countdown?.deliveredAt).toBeDefined();

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.appliedCounts?.countdownDeliveries).toBe(1);
  });

  it("skips a countdownDeliveries proposal for a countdown that hasn't actually reached zero", async () => {
    const campaignId = "extraction-countdown-not-ready";
    await setUpCampaign(campaignId);

    // The seeded "cd-vow" countdown (see setUpCampaign) sits at 3/3 — not triggered.
    const proposedJson = JSON.stringify({
      countdownDeliveries: [{ entityId: "faelen", secretId: "secret-vow" }],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const hidden = await store.readHiddenSecrets(campaignId, "faelen");
    const secret = hidden.secrets.find((s) => s.id === "secret-vow");
    expect(secret?.countdown?.deliveredAt).toBeUndefined();

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.skipped.some((s) => s.includes("countdownDeliveries"))).toBe(true);
  });

  it("logs failed instead of throwing when the upstream request errors", async () => {
    const campaignId = "extraction-upstream-down";
    await setUpCampaign(campaignId);

    // Nothing listening on this port.
    await expect(
      engine.runExtraction(campaignId, "scene-0000", aiConfigFor("http://127.0.0.1:1/v1/"))
    ).resolves.toBeUndefined();

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.status).toBe("failed");
  });

  it("is a no-op when the scene has no GM turn yet", async () => {
    const campaignId = "extraction-no-gm-turn";
    await store.createCampaign({
      id: campaignId,
      name: "Empty",
      description: "",
      styleNotes: "",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      immersiveModeDefault: true,
      recentSceneWindow: 3,
      activeSceneIndex: 0,
    });
    await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Arrival", startedAt: nowIso() });
    await store.appendTurn(campaignId, "scene-0000", { role: "player", text: "I look around." });

    await engine.runExtraction(campaignId, "scene-0000", aiConfigFor("http://127.0.0.1:1/v1/"));

    const log = await store.listExtractionLog(campaignId);
    expect(log).toHaveLength(0);
  });
});

describe("buildExtractionContext", () => {
  it("includes a full entity manifest, not just entities touched this turn, to prevent duplicate proposals", async () => {
    const campaignId = "extraction-manifest";
    await setUpCampaign(campaignId);

    // Never mentioned in the seeded scene text — should still appear in the full manifest so the
    // model can recognize a re-narration of it under a different name isn't a new entity.
    await store.writeEntity(
      campaignId,
      {
        id: "the-iron-hull",
        type: "location",
        name: "The Iron Hull",
        summary: "A dockside taproom.",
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

    const context = await engine.buildExtractionContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).toContain("## Full entity manifest");
    expect(context?.systemPrompt).toContain("the-iron-hull — The Iron Hull (location): A dockside taproom.");
    expect(context?.systemPrompt).toContain(
      "check it against the full entity manifest below"
    );
  });

  it("teaches the model to route scene-specific deductions to relationshipEntries, never appendToBody", async () => {
    const campaignId = "extraction-relationship-routing";
    await setUpCampaign(campaignId);

    const context = await engine.buildExtractionContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).toContain(
      "a scene-specific observation, deduction, or exchange belongs, never in `appendToBody`"
    );
    expect(context?.systemPrompt).toContain("is NOT for something this character deduced, noticed, or was told");
  });
});
