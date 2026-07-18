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
      guarded: [],
      inventory: [],
      surface: "",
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
  await store.appendTurn(id, "scene-0000", { role: "player", text: "I ask Faelen about the ward-stones.", ooc: false });
  await store.appendTurn(id, "scene-0000", {
    role: "gm",
    text:
      "Faelen flinches visibly at the mention of ward-stones, her hand tightening on the plumb-line. " +
      "She agrees to help you carry the old ledger back to camp.",
    ooc: false,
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

    // A new entity is never written automatically — it's proposed as a flag, same as a
    // contradiction, until a human confirms it (see audit-flag-store.ts).
    const ledger = await store.readEntity(campaignId, "old-ledger");
    expect(ledger).toBeUndefined();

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
      relationshipEntries: 1,
      clueDeliveries: 1,
      countdownTicks: 1,
      countdownDeliveries: 0,
      inventoryChanges: 0,
      knowledgeGrants: 0,
    });
    expect(entry?.contradictions).toHaveLength(1);
    expect(entry?.newEntityProposals).toHaveLength(1);
    expect(entry?.newEntityProposals[0]).toMatchObject({ id: "old-ledger", name: "The Old Ledger" });
    expect(entry?.skipped.some((s) => s.includes("clue-does-not-exist"))).toBe(true);
    expect(entry?.skipped.some((s) => s.includes("unknown-secret"))).toBe(true);

    // The contradiction and the new-entity proposal are both persisted as reviewable, confirmable
    // flags — never applied automatically, but no longer a dead end either (see
    // audit-flag-store.ts).
    const flags = await store.listAuditFlags(campaignId);
    expect(flags).toHaveLength(2);
    expect(flags).toContainEqual(
      expect.objectContaining({
        kind: "canon-contradiction",
        entityId: "faelen",
        voidedText: "Faelen speaks openly about the ward-stones.",
        canonicalText: "Faelen is hiding a vow and should be guarded discussing ward-stones.",
        status: "open",
      })
    );
    expect(flags).toContainEqual(
      expect.objectContaining({
        kind: "new-entity-proposal",
        entityId: "old-ledger",
        entityType: "item",
        name: "The Old Ledger",
        status: "open",
      })
    );

    // Confirming the proposal is what actually writes the entity — mirrors the API route's
    // PATCH .../audit-flags/[flagId] with action "confirm".
    const proposalFlag = flags.find((f) => f.kind === "new-entity-proposal");
    await store.confirmAuditFlag(campaignId, proposalFlag!.id);
    const confirmedLedger = await store.readEntity(campaignId, "old-ledger");
    expect(confirmedLedger?.entity.name).toBe("The Old Ledger");
  });

  it("does not raise a second new-entity-proposal flag while the first is still open", async () => {
    const campaignId = "extraction-dedupe-proposal";
    await setUpCampaign(campaignId);

    const proposedJson = JSON.stringify({
      newEntities: [
        { id: "old-ledger", type: "item", name: "The Old Ledger", summary: "A ledger.", tags: [], fields: {} },
      ],
    });

    // Same character proposed again on a later turn, unconfirmed the whole time — the real
    // shape of the live bug this fixes: extraction re-runs every turn, and a still-pending
    // proposal kept reappearing in the transcript, stacking up a fresh "new character" prompt
    // each time instead of just the one already waiting for a decision.
    for (let i = 0; i < 2; i++) {
      const { server, baseUrl } = await startMockServer(proposedJson);
      try {
        await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
      } finally {
        server.close();
      }
    }

    const flags = await store.listAuditFlags(campaignId);
    const proposalFlags = flags.filter((f) => f.kind === "new-entity-proposal" && f.entityId === "old-ledger");
    expect(proposalFlags).toHaveLength(1);

    const secondLog = await store.listExtractionLog(campaignId);
    expect(secondLog.at(-1)?.skipped.some((s) => s.includes("old-ledger") && s.includes("open proposal"))).toBe(true);

    // Once confirmed (the entity now exists), a further re-proposal is caught by the existing
    // already-exists check instead — never re-flagged as if it were still pending a decision.
    await store.confirmAuditFlag(campaignId, proposalFlags[0].id);
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }
    const flagsAfterConfirm = await store.listAuditFlags(campaignId);
    expect(flagsAfterConfirm.filter((f) => f.kind === "new-entity-proposal" && f.entityId === "old-ledger")).toHaveLength(1);
    const thirdLog = await store.listExtractionLog(campaignId);
    expect(thirdLog.at(-1)?.skipped.some((s) => s.includes("old-ledger") && s.includes("already exists"))).toBe(true);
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
    expect(entry?.newEntityProposals).toHaveLength(0);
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

  // Live bug (castle-desire campaign): a major character was introduced with a distinctive look,
  // but extraction never wrote it to `fields.appearance` — so a much later scene re-invented her
  // with a contradicting one, and nothing could catch it because canon never held the fact at all.
  // This is the fill half of the fix: an entity with no `appearance` on file accepts one.
  it("fills an entity's empty appearance field from a proposal", async () => {
    const campaignId = "extraction-appearance-fill";
    await setUpCampaign(campaignId);

    const proposedJson = JSON.stringify({
      entityUpdates: [
        { entityId: "faelen", fields: { appearance: "pale, nearly colorless eyes", mood: "resolute" } },
      ],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const faelen = await store.readEntity(campaignId, "faelen");
    expect(faelen?.entity.fields.appearance).toBe("pale, nearly colorless eyes");
    expect(faelen?.entity.fields.mood).toBe("resolute");

    // A clean fill is not a contradiction — nothing to review.
    const flags = await store.listAuditFlags(campaignId);
    expect(flags).toHaveLength(0);
  });

  // The freeze half: once appearance is established, a later proposal to change it is dropped, not
  // applied — recorded as a reviewable contradiction flag instead, the same path a self-reported
  // canon conflict already goes through, so a human decides rather than the narrator's own
  // improvisation quietly overwriting canon. Every other field on the same patch still applies.
  it("blocks and flags an attempt to change an already-established appearance, without affecting other fields", async () => {
    const campaignId = "extraction-appearance-blocked";
    await setUpCampaign(campaignId);
    await store.applyExtractionPatch(campaignId, "faelen", { fields: { appearance: "pale, nearly colorless eyes" } });

    const proposedJson = JSON.stringify({
      entityUpdates: [
        { entityId: "faelen", fields: { appearance: "green, gold-flecked eyes", mood: "unsettled" } },
      ],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const faelen = await store.readEntity(campaignId, "faelen");
    // Appearance is untouched, but the sibling field on the same patch still went through.
    expect(faelen?.entity.fields.appearance).toBe("pale, nearly colorless eyes");
    expect(faelen?.entity.fields.mood).toBe("unsettled");

    const flags = await store.listAuditFlags(campaignId);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      kind: "canon-contradiction",
      entityId: "faelen",
      voidedText: "green, gold-flecked eyes",
      canonicalText: "pale, nearly colorless eyes",
      status: "open",
    });
  });

  // Gap 1 from the structured-state review: a durable possession changing hands needs a
  // discrete, code-applied delta (not a `fields` patch the model has to fully re-echo) so it
  // survives a scene boundary — see inventoryItemSchema's doc (schema/entity.ts).
  it("gains an inventory item from an inventoryChanges proposal", async () => {
    const campaignId = "extraction-inventory-gain";
    await setUpCampaign(campaignId);

    const proposedJson = JSON.stringify({
      inventoryChanges: [{ entityId: "faelen", item: { name: "a coil of rope" }, change: "gained" }],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const faelen = await store.readEntity(campaignId, "faelen");
    expect(faelen?.entity.inventory).toEqual([{ name: "a coil of rope", note: "" }]);

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.appliedCounts?.inventoryChanges).toBe(1);
  });

  it("loses a previously-gained inventory item, matched by name", async () => {
    const campaignId = "extraction-inventory-lose";
    await setUpCampaign(campaignId);
    await store.applyInventoryChange(campaignId, "faelen", { name: "a coil of rope" }, "gained");

    const proposedJson = JSON.stringify({
      inventoryChanges: [{ entityId: "faelen", item: { name: "A Coil Of Rope" }, change: "lost" }],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const faelen = await store.readEntity(campaignId, "faelen");
    expect(faelen?.entity.inventory).toEqual([]);
  });

  it("skips an inventoryChanges proposal for an unknown entity", async () => {
    const campaignId = "extraction-inventory-unknown-entity";
    await setUpCampaign(campaignId);

    const proposedJson = JSON.stringify({
      inventoryChanges: [{ entityId: "nobody", item: { name: "a coil of rope" }, change: "gained" }],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.appliedCounts?.inventoryChanges).toBe(0);
    expect(log.at(-1)?.skipped.some((s) => s.includes("inventoryChanges") && s.includes("nobody"))).toBe(true);
  });

  // Gap 2 from the structured-state review: `knownBy` can only grow from play (never shrink,
  // never start guarding a field that wasn't already) — see knowledgeGrantProposalSchema's doc.
  it("grows a guarded field's knownBy from a knowledgeGrants proposal", async () => {
    const campaignId = "extraction-knowledge-grant";
    await setUpCampaign(campaignId);
    await store.applyExtractionPatch(campaignId, "faelen", { fields: { employer: "the Sunspire Vanguard" } });
    const withGuard = (await store.readEntity(campaignId, "faelen"))!.entity;
    await store.writeEntity(
      campaignId,
      { ...withGuard, guarded: [{ field: "employer", knownBy: [] }] },
      "Freeform notes."
    );

    const proposedJson = JSON.stringify({
      knowledgeGrants: [{ entityId: "faelen", field: "employer", knower: "avena" }],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const faelen = await store.readEntity(campaignId, "faelen");
    expect(faelen?.entity.guarded).toEqual([{ field: "employer", knownBy: ["avena"] }]);

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.appliedCounts?.knowledgeGrants).toBe(1);
  });

  it("skips a knowledgeGrants proposal for a field that isn't guarded", async () => {
    const campaignId = "extraction-knowledge-grant-unguarded";
    await setUpCampaign(campaignId);

    // Faelen (seeded by setUpCampaign) has `guarded: []` — nothing named "employer" is guarded.
    const proposedJson = JSON.stringify({
      knowledgeGrants: [{ entityId: "faelen", field: "employer", knower: "avena" }],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const faelen = await store.readEntity(campaignId, "faelen");
    expect(faelen?.entity.guarded).toEqual([]);

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.appliedCounts?.knowledgeGrants).toBe(0);
    expect(log.at(-1)?.skipped.some((s) => s.includes("knowledgeGrants") && s.includes("isn't guarded"))).toBe(true);
  });

  // Gap 3 from the structured-state review: a relationship entry can now be about a third
  // character, not just the player — see relationshipEntrySchema's doc (schema/relationship.ts).
  it("records a relationship entry's subjectId when it resolves to a real entity", async () => {
    const campaignId = "extraction-relationship-subject";
    await setUpCampaign(campaignId);
    await store.writeEntity(
      campaignId,
      {
        id: "avena",
        type: "character",
        name: "Avena",
        summary: "A wary scout.",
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

    const proposedJson = JSON.stringify({
      relationshipEntries: [
        { entityId: "faelen", note: "Warned Avena away from the ward-stone.", tags: [], subjectId: "avena" },
      ],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const relationships = await store.readRelationshipLog(campaignId, "faelen");
    expect(relationships.entries[0]).toMatchObject({ subjectId: "avena", note: "Warned Avena away from the ward-stone." });
  });

  it("drops an unresolvable subjectId but still records the relationship entry", async () => {
    const campaignId = "extraction-relationship-subject-unknown";
    await setUpCampaign(campaignId);

    const proposedJson = JSON.stringify({
      relationshipEntries: [
        { entityId: "faelen", note: "A beat that happened.", tags: [], subjectId: "nobody" },
      ],
    });
    const { server, baseUrl } = await startMockServer(proposedJson);
    try {
      await engine.runExtraction(campaignId, "scene-0000", aiConfigFor(baseUrl));
    } finally {
      server.close();
    }

    const relationships = await store.readRelationshipLog(campaignId, "faelen");
    expect(relationships.entries[0].subjectId).toBeUndefined();
    expect(relationships.entries[0].note).toBe("A beat that happened.");

    const log = await store.listExtractionLog(campaignId);
    expect(log.at(-1)?.skipped.some((s) => s.includes("unknown subjectId") && s.includes("nobody"))).toBe(true);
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
    await store.appendTurn(campaignId, "scene-0000", { role: "player", text: "I look around.", ooc: false });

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

    const context = await engine.buildExtractionContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).toContain("## Full entity manifest");
    expect(context?.systemPrompt).toContain("the-iron-hull — The Iron Hull (location): A dockside taproom.");
    expect(context?.systemPrompt).toContain(
      "check it against the full entity manifest below"
    );
  });

  it("includes an entity's appearance field in the manifest so a later name-reveal can be matched to it", async () => {
    const campaignId = "extraction-manifest-appearance";
    await setUpCampaign(campaignId);

    // Mirrors the live bug: an unnamed character ("The Woman in the Doorway") was tracked with a
    // distinguishing appearance, then named "Seraphine" in a later scene whose text never mentions
    // her old placeholder name — she's never "touched", so without appearance in the manifest too,
    // extraction has nothing but a generic one-line summary to match the name reveal against.
    await store.writeEntity(
      campaignId,
      {
        id: "unknown-woman",
        type: "character",
        name: "The Woman in the Doorway",
        summary: "A sharp-featured, poised noblewoman of quiet wealth who witnessed the encounter in the lane.",
        tags: [],
        locked: [],
        guarded: [],
        inventory: [],
        surface: "",
        fields: { appearance: "Sharp-boned, pale, high-cheeked, with a silver chain at her throat." },
        competences: [],
        pinned: false,
        isPlayer: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      ""
    );

    const context = await engine.buildExtractionContext(campaignId, "scene-0000");
    expect(context?.systemPrompt).toContain(
      "unknown-woman — The Woman in the Doorway (character): A sharp-featured, poised noblewoman of " +
        "quiet wealth who witnessed the encounter in the lane. " +
        "[appearance: Sharp-boned, pale, high-cheeked, with a silver chain at her throat.]"
    );
    // The instruction itself now names this exact scenario, not just spelling/rewording.
    expect(context?.systemPrompt).toContain("newly named, not");
  });

  it("omits the appearance suffix entirely for an entity that has no appearance field set", async () => {
    const campaignId = "extraction-manifest-no-appearance";
    await setUpCampaign(campaignId);

    const context = await engine.buildExtractionContext(campaignId, "scene-0000");
    // Faelen (seeded by setUpCampaign) has no `appearance` field — the line must render exactly as
    // it did before this field existed, not with a dangling "[appearance: ]".
    expect(context?.systemPrompt).toContain("faelen — Faelen (character): A structural mage.");
    expect(context?.systemPrompt).not.toContain("Faelen (character): A structural mage. [appearance");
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

  // Task 5: an out-of-character player line ("OOC: I am supposed to be Corin") must never flow
  // into extraction and be written into canon as world-fact — the old fix was a prompt rule
  // ("never audit the player's lines") and it failed live. Excluding the turn outright, rather
  // than asking the model not to misread it, is the structural fix.
  it("excludes an OOC player turn from the exchange text extraction reads", async () => {
    const campaignId = "extraction-ooc-exclusion";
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
      text: "I am supposed to be playing Corin, not Thom — can you use the alias?",
      ooc: true,
    });
    await store.appendTurn(campaignId, "scene-0000", {
      role: "gm",
      text: "The guard waves you through the gate without a second look.",
      ooc: false,
    });

    const context = await engine.buildExtractionContext(campaignId, "scene-0000");
    expect(context?.turnText).not.toContain("Corin");
    expect(context?.turnText).not.toContain("Player:");
    expect(context?.turnText).toContain("GM: The guard waves you through the gate without a second look.");
  });
});

describe("guardAppearanceField", () => {
  it("fills appearance when the existing value is missing entirely", () => {
    const result = engine.guardAppearanceField(undefined, { appearance: "pale, nearly colorless eyes", mood: "wary" });
    expect(result.fields).toEqual({ appearance: "pale, nearly colorless eyes", mood: "wary" });
    expect(result.blocked).toBeUndefined();
  });

  it("fills appearance when the existing value is an empty string", () => {
    const result = engine.guardAppearanceField("", { appearance: "a silk courtier's dress" });
    expect(result.fields).toEqual({ appearance: "a silk courtier's dress" });
    expect(result.blocked).toBeUndefined();
  });

  it("blocks and reports a proposal that would change a non-empty appearance", () => {
    const result = engine.guardAppearanceField("pale, nearly colorless eyes", {
      appearance: "green, gold-flecked eyes",
      mood: "guarded",
    });
    expect(result.fields).toEqual({ mood: "guarded" });
    expect(result.blocked).toEqual({ previous: "pale, nearly colorless eyes", proposed: "green, gold-flecked eyes" });
  });

  it("lets a restatement of the same value through as a no-op, not a blocked change", () => {
    const result = engine.guardAppearanceField("pale, nearly colorless eyes", {
      appearance: "pale, nearly colorless eyes",
    });
    expect(result.fields).toEqual({ appearance: "pale, nearly colorless eyes" });
    expect(result.blocked).toBeUndefined();
  });

  it("leaves every other field on the same proposal untouched when appearance is blocked", () => {
    const result = engine.guardAppearanceField("pale eyes", {
      appearance: "green eyes",
      mood: "guarded",
      gear: "a borrowed cloak",
    });
    expect(result.fields).toEqual({ mood: "guarded", gear: "a borrowed cloak" });
  });

  it("passes fields through untouched when the proposal doesn't mention appearance at all", () => {
    const result = engine.guardAppearanceField("pale eyes", { mood: "wary" });
    expect(result.fields).toEqual({ mood: "wary" });
    expect(result.blocked).toBeUndefined();
  });

  it("passes through an absent fields object untouched", () => {
    const result = engine.guardAppearanceField("pale eyes", undefined);
    expect(result.fields).toBeUndefined();
    expect(result.blocked).toBeUndefined();
  });
});
