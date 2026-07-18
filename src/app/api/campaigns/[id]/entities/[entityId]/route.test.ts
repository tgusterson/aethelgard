import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type { DELETE as DeleteType } from "./route";

let store: typeof StoreModule;
let DELETE: typeof DeleteType;
let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-entity-route-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = tmpRoot;
  store = await import("@/lib/store");
  ({ DELETE } = await import("./route"));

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
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(tmpRoot, { recursive: true, force: true });
});

function ctxFor(id: string, entityId: string) {
  return { params: Promise.resolve({ id, entityId }) } as Parameters<typeof DeleteType>[1];
}

describe("DELETE /api/campaigns/[id]/entities/[entityId]", () => {
  it("returns 404 for an unknown campaign", async () => {
    const res = await DELETE(new Request("http://localhost/x", { method: "DELETE" }), ctxFor("does-not-exist", "anyone"));
    expect(res.status).toBe(404);
  });

  it("returns 404 for an unknown entity", async () => {
    const res = await DELETE(
      new Request("http://localhost/x", { method: "DELETE" }),
      ctxFor("the-hollow-wick", "nobody-here")
    );
    expect(res.status).toBe(404);
  });

  it("refuses to delete the player character entity", async () => {
    await store.writeEntity(
      "the-hollow-wick",
      {
        id: "thom",
        type: "character",
        name: "Thom",
        summary: "The player.",
        tags: [],
        locked: [],
        guarded: [],
        inventory: [],
        surface: "",
        fields: {},
        competences: [],
        pinned: true,
        isPlayer: true,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      ""
    );

    const res = await DELETE(new Request("http://localhost/x", { method: "DELETE" }), ctxFor("the-hollow-wick", "thom"));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toMatch(/player character/i);
    // Never actually touched.
    expect(await store.readEntity("the-hollow-wick", "thom")).toBeDefined();
  });

  it("deletes a non-player entity and returns 204", async () => {
    await store.writeEntity(
      "the-hollow-wick",
      {
        id: "unknown-woman",
        type: "character",
        name: "The Woman in the Doorway",
        summary: "A sharp-featured, poised noblewoman.",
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

    const res = await DELETE(
      new Request("http://localhost/x", { method: "DELETE" }),
      ctxFor("the-hollow-wick", "unknown-woman")
    );
    expect(res.status).toBe(204);
    expect(await store.readEntity("the-hollow-wick", "unknown-woman")).toBeUndefined();
  });
});
