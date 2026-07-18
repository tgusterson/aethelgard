import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type { GET as GetType } from "./route";

let store: typeof StoreModule;
let GET: typeof GetType;
let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-log-route-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = tmpRoot;
  store = await import("@/lib/store");
  ({ GET } = await import("./route"));
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(tmpRoot, { recursive: true, force: true });
});

function ctxFor(id: string) {
  return { params: Promise.resolve({ id }) } as Parameters<typeof GetType>[1];
}

describe("GET /api/campaigns/[id]/log", () => {
  it("returns 404 for an unknown campaign", async () => {
    const res = await GET(new Request("http://localhost/x"), ctxFor("does-not-exist"));
    expect(res.status).toBe(404);
  });

  it("returns scenes, rolls, and extraction log entries", async () => {
    await store.createCampaign({
      id: "the-hollow-wick",
      name: "The Hollow Wick",
      description: "",
      styleNotes: "",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      immersiveModeDefault: true,
      recentSceneWindow: 3,
      activeSceneIndex: 0,
    });
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Arrival", startedAt: nowIso() });
    await store.appendRoll("the-hollow-wick", {
      id: "roll-1",
      at: nowIso(),
      sceneId: "scene-0000",
      action: "climb the wall",
      lane: "in-lane",
      modifier: 2,
      hopeDie: 9,
      fearDie: 5,
      difficulty: 10,
      total: 16,
      outcome: "success-with-hope",
    });
    await store.appendExtractionLog("the-hollow-wick", {
      at: nowIso(),
      sceneId: "scene-0000",
      status: "applied",
      appliedCounts: {
        entityUpdates: 1,
        relationshipEntries: 0,
        clueDeliveries: 0,
        countdownTicks: 0,
        countdownDeliveries: 0,
        inventoryChanges: 0,
        knowledgeGrants: 0,
      },
      contradictions: [],
      newEntityProposals: [],
      skipped: [],
    });

    const res = await GET(new Request("http://localhost/x"), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.scenes).toHaveLength(1);
    expect(data.rolls).toHaveLength(1);
    expect(data.extractionLog).toHaveLength(1);
    expect(data.rolls[0].action).toBe("climb the wall");
  });
});
