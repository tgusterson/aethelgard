import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import type * as StoreModule from "./index";

let store: typeof StoreModule;
let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-test-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = tmpRoot;
  // Dynamic import so paths.ts reads the env var before CAMPAIGNS_ROOT is computed.
  store = await import("./index");
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(tmpRoot, { recursive: true, force: true });
});

describe("campaign-store", () => {
  it("creates and reads a campaign", async () => {
    const created = await store.createCampaign({
      id: "the-hollow-wick",
      name: "The Hollow Wick",
      description: "A solo campaign about a tower that remembers.",
      styleNotes: "",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      immersiveModeDefault: true,
      recentSceneWindow: 3,
      activeSceneIndex: 0,
    });
    expect(created.id).toBe("the-hollow-wick");

    const read = await store.readCampaign("the-hollow-wick");
    expect(read?.name).toBe("The Hollow Wick");
  });

  it("refuses to create a duplicate campaign", async () => {
    await expect(
      store.createCampaign({
        id: "the-hollow-wick",
        name: "Dupe",
        description: "",
        styleNotes: "",
        createdAt: nowIso(),
        updatedAt: nowIso(),
        immersiveModeDefault: true,
        recentSceneWindow: 3,
        activeSceneIndex: 0,
      })
    ).rejects.toThrow(/already exists/);
  });

  it("lists campaigns", async () => {
    const campaigns = await store.listCampaigns();
    expect(campaigns.map((c) => c.id)).toContain("the-hollow-wick");
  });
});

describe("entity-store: locked fields", () => {
  const campaignId = "the-hollow-wick";

  it("writes and reads an entity with a locked field", async () => {
    await store.writeEntity(
      campaignId,
      {
        id: "faelen",
        type: "character",
        name: "Faelen",
        summary: "A structural mage who thinks in load paths and stress fractures.",
        tags: ["companion"],
        locked: ["canonicalDescription"],
        fields: {
          canonicalDescription:
            "Tall, sharp-shouldered, a scar through one eyebrow that makes her look permanently skeptical.",
          mood: "wary",
        },
        competences: [
          { domain: "structural-magic", lane: "in-lane", grounding: "Trained as a mason's apprentice." },
        ],
        pinned: false,
        isPlayer: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      "Freeform running notes about Faelen."
    );

    const result = await store.readEntity(campaignId, "faelen");
    expect(result?.entity.fields.canonicalDescription).toMatch(/sharp-shouldered/);
    expect(result?.body).toBe("Freeform running notes about Faelen.");
  });

  it("silently drops a locked field from an extraction patch", async () => {
    const patched = await store.applyExtractionPatch(campaignId, "faelen", {
      fields: {
        canonicalDescription: "A completely different person now.",
        mood: "relieved",
      },
    });

    expect(patched.fields.canonicalDescription).toMatch(/sharp-shouldered/);
    expect(patched.fields.mood).toBe("relieved");
  });

  it("throws LockedFieldError when asked to reject instead of drop", async () => {
    await expect(
      store.applyExtractionPatch(
        campaignId,
        "faelen",
        { fields: { canonicalDescription: "nope" } },
        { rejectOnLockedAttempt: true }
      )
    ).rejects.toThrow(store.LockedFieldError);
  });

  it("does not expose name/id/type as patchable, even unlocked", async () => {
    // EntityPatch's type doesn't include name/id/type at all — enforced at compile time,
    // this test just confirms a patch with no name key leaves the name untouched.
    const patched = await store.applyExtractionPatch(campaignId, "faelen", { summary: "Updated summary." });
    expect(patched.name).toBe("Faelen");
    expect(patched.summary).toBe("Updated summary.");
  });

  it("allows a human edit (writeEntity) to change a locked field", async () => {
    const existing = await store.readEntity(campaignId, "faelen");
    if (!existing) throw new Error("expected entity");
    await store.writeEntity(
      campaignId,
      { ...existing.entity, fields: { ...existing.entity.fields, canonicalDescription: "Retconned by hand." } },
      existing.body
    );
    const reread = await store.readEntity(campaignId, "faelen");
    expect(reread?.entity.fields.canonicalDescription).toBe("Retconned by hand.");
  });

  it("appends to the body without touching existing prose", async () => {
    const patched = await store.applyExtractionPatch(campaignId, "faelen", {
      appendToBody: "She mentioned the tower again this scene.",
    });
    const reread = await store.readEntity(campaignId, "faelen");
    expect(reread?.body).toContain("Freeform running notes about Faelen.");
    expect(reread?.body).toContain("She mentioned the tower again this scene.");
    void patched;
  });

  it("lists entities sorted by name", async () => {
    await store.writeEntity(
      campaignId,
      {
        id: "aldric",
        type: "character",
        name: "Aldric",
        summary: "A blade for hire.",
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
    const entities = await store.listEntities(campaignId);
    expect(entities.map((e) => e.name)).toEqual(["Aldric", "Faelen"]);
  });
});

describe("scene-store", () => {
  const campaignId = "the-hollow-wick";

  it("creates a scene, appends turns, and commits it", async () => {
    await store.createScene(campaignId, {
      id: "scene-0001",
      index: 1,
      title: "The Wick Tower, upper landing",
      startedAt: nowIso(),
    });

    await store.appendTurn(campaignId, "scene-0001", {
      role: "gm",
      text: "The stair gives out onto a landing no wider than a coffin lid.",
    });
    await store.appendTurn(campaignId, "scene-0001", {
      role: "player",
      text: "I ask Faelen if she recognizes the handwriting.",
    });

    const scene = await store.readScene(campaignId, "scene-0001");
    expect(scene?.turns).toHaveLength(2);
    expect(scene?.turns[0].role).toBe("gm");
    expect(scene?.turns[1].text).toContain("Faelen");
    expect(scene?.meta.committedAt).toBeUndefined();
    expect(scene?.meta.extraction).toBe("pending");

    const committed = await store.commitScene(campaignId, "scene-0001");
    expect(committed.meta.committedAt).toBeDefined();

    const afterExtraction = await store.setExtractionStatus(campaignId, "scene-0001", "complete");
    expect(afterExtraction.meta.extraction).toBe("complete");

    expect(scene?.meta.state).toEqual({ purpose: "", actors: [], props: [], openThreads: [], events: [], previously: "" });

    const withPurpose = await store.updateSceneState(campaignId, "scene-0001", () => ({
      purpose: "Find out who Faelen is hiding from.",
      actors: [{ name: "Faelen", presence: "present" as const, status: "reading the ledger", where: "beside you" }],
    }));
    expect(withPurpose.meta.state.purpose).toBe("Find out who Faelen is hiding from.");
    expect(withPurpose.meta.state.actors).toHaveLength(1);
    expect(withPurpose.meta.state.props).toEqual([]); // untouched fields survive the merge

    const withProps = await store.updateSceneState(campaignId, "scene-0001", () => ({
      props: [{ name: "the ledger", where: "on the landing" }],
    }));
    expect(withProps.meta.state.purpose).toBe("Find out who Faelen is hiding from."); // still merged, not clobbered
    expect(withProps.meta.state.actors).toHaveLength(1);
    expect(withProps.meta.state.props).toEqual([{ name: "the ledger", where: "on the landing" }]);

    // The reducer sees what's actually on disk, not a caller-held snapshot — this is what makes
    // two overlapping extractions safe (see updateSceneState's note).
    const appended = await store.updateSceneState(campaignId, "scene-0001", (current) => ({
      actors: [...current.actors, { name: "Old Tomas", presence: "present" as const, status: "in the doorway", where: "" }],
    }));
    expect(appended.meta.state.actors.map((a) => a.name)).toEqual(["Faelen", "Old Tomas"]);
  });

  it("lists scenes in index order", async () => {
    await store.createScene(campaignId, {
      id: "scene-0000",
      index: 0,
      title: "Arrival",
      startedAt: nowIso(),
    });
    const scenes = await store.listScenes(campaignId);
    expect(scenes.map((s) => s.index)).toEqual([0, 1]);
  });
});

describe("hidden-store: secrets, countdowns, clues", () => {
  const campaignId = "the-hollow-wick";

  it("plants a secret with a countdown and clues, then ticks it to zero", async () => {
    await store.addHiddenSecret(campaignId, {
      id: "secret-tower-vow",
      entityId: "faelen",
      text: "Faelen swore an oath to the tower's last warden; she has not broken it yet.",
      plantedAt: nowIso(),
      revealed: false,
      countdown: {
        id: "cd-tower-vow",
        label: "How long before the vow is tested",
        startValue: 2,
        current: 2,
        tickTrigger: "advances when the party enters a warded space",
        effectOnZero: "Faelen must choose between the vow and the party",
        triggered: false,
      },
      clues: [{ id: "clue-1", text: "She flinches near ward-stones.", status: "unseen" }],
    });

    let file = await store.readHiddenSecrets(campaignId, "faelen");
    expect(file.secrets[0].countdown?.current).toBe(2);

    file = await store.tickCountdown(campaignId, "faelen", "secret-tower-vow");
    file = await store.tickCountdown(campaignId, "faelen", "secret-tower-vow");
    expect(file.secrets[0].countdown?.current).toBe(0);
    expect(file.secrets[0].countdown?.triggered).toBe(true);
  });

  it("marks a clue delivered and can verify it wasn't a same-turn invention", async () => {
    const before = await store.readHiddenSecrets(campaignId, "faelen");
    const plantedAt = before.secrets[0].plantedAt;

    const file = await store.markClueStatus(campaignId, "faelen", "secret-tower-vow", "clue-1", "delivered-seen");
    expect(file.secrets[0].clues[0].status).toBe("delivered-seen");
    expect(file.secrets[0].clues[0].deliveredAt).toBeDefined();
    // The plant timestamp predates the reveal — that's the auditability guarantee.
    expect(new Date(plantedAt).getTime()).toBeLessThanOrEqual(
      new Date(file.secrets[0].clues[0].deliveredAt!).getTime()
    );
  });

  it("reveals a secret", async () => {
    const file = await store.revealSecret(campaignId, "faelen", "secret-tower-vow");
    expect(file.secrets[0].revealed).toBe(true);
  });
});

describe("fear-store", () => {
  const campaignId = "the-hollow-wick";

  it("adjusts fear, floors at 0 and caps at the ceiling", async () => {
    let fear = await store.adjustFear(campaignId, 3, "player rolled with fear", "scene-0001");
    expect(fear.current).toBe(3);

    fear = await store.adjustFear(campaignId, -10, "GM spent fear on a complication");
    expect(fear.current).toBe(0);

    for (let i = 0; i < 20; i++) {
      fear = await store.adjustFear(campaignId, 1, "accumulating");
    }
    expect(fear.current).toBe(fear.cap);
  });

  it("serializes concurrent adjustments without losing updates", async () => {
    const before = await store.readFear(campaignId);
    await Promise.all(
      Array.from({ length: 5 }, () => store.adjustFear(campaignId, -1, "concurrent test"))
    );
    const after = await store.readFear(campaignId);
    expect(after.current).toBe(Math.max(0, before.current - 5));
  });
});

describe("retraction-store", () => {
  it("records a retraction and feeds it back for future reads", async () => {
    const ledger = await store.addRetraction("the-hollow-wick", {
      id: "retraction-companion-name",
      entityId: "faelen",
      voidedText: "The companion's name is Vaelen.",
      canonicalText: "The companion's name is Faelen — Vaelen never happened.",
      note: "Caught a silent retcon mid-campaign.",
      createdAt: nowIso(),
    });
    expect(ledger.retractions).toHaveLength(1);

    const reread = await store.readRetractions("the-hollow-wick");
    expect(reread.retractions[0].canonicalText).toContain("Faelen");
  });
});

describe("relationship-store", () => {
  it("appends running history entries for an NPC", async () => {
    const log = await store.appendRelationshipEntry("the-hollow-wick", "faelen", {
      id: "rel-0001",
      at: nowIso(),
      note: "Player kept their promise to return the ring.",
      tags: ["promise-kept"],
      sceneId: "scene-0001",
    });
    expect(log.entries).toHaveLength(1);
    expect(log.entries[0].tags).toContain("promise-kept");
  });
});

describe("roll-store", () => {
  it("appends and lists rolls regardless of display mode", async () => {
    await store.appendRoll("the-hollow-wick", {
      id: "roll-0001",
      at: nowIso(),
      sceneId: "scene-0001",
      entityId: "faelen",
      action: "Persuade the warden's ghost",
      lane: "in-lane",
      modifier: 2,
      hopeDie: 9,
      fearDie: 11,
      difficulty: 12,
      total: 22,
      outcome: "success-with-fear",
    });
    const rolls = await store.listRolls("the-hollow-wick");
    expect(rolls).toHaveLength(1);
    expect(rolls[0].outcome).toBe("success-with-fear");
  });
});
