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
  tmpRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-turn-log-route-"));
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

describe("GET /api/campaigns/[id]/turn-log", () => {
  it("returns 404 for an unknown campaign", async () => {
    const res = await GET(new Request("http://localhost/x"), ctxFor("does-not-exist"));
    expect(res.status).toBe(404);
  });

  it("downloads every entry as one JSON object per line, with a filename derived from the campaign name", async () => {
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
    await store.appendTurnLog("the-hollow-wick", {
      at: nowIso(),
      sceneId: "scene-0000",
      triggeringTurnOoc: false,
      criticConfigured: true,
      firstDraft: "The door creaks open.",
      firstDraftViolations: [],
      retried: false,
      finalText: "The door creaks open.",
    });
    await store.appendTurnLog("the-hollow-wick", {
      at: nowIso(),
      sceneId: "scene-0000",
      triggeringTurnOoc: true,
      criticConfigured: true,
      firstDraft: "The wax has cracked further.",
      firstDraftViolations: [],
      retried: false,
      finalText: "The wax has cracked further.",
    });

    const res = await GET(new Request("http://localhost/x"), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toContain('filename="the-hollow-wick-turn-log.jsonl"');
    expect(res.headers.get("Content-Type")).toContain("application/x-ndjson");

    const lines = (await res.text()).split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ firstDraft: "The door creaks open." });
    expect(JSON.parse(lines[1])).toMatchObject({ triggeringTurnOoc: true });
  });
});
