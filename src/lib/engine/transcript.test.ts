import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type * as EngineModule from "./transcript";

let store: typeof StoreModule;
let engine: typeof EngineModule;
let campaignsRoot: string;

beforeAll(async () => {
  campaignsRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-transcript-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = campaignsRoot;
  store = await import("@/lib/store");
  engine = await import("./transcript");
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(campaignsRoot, { recursive: true, force: true });
});

describe("transcript", () => {
  it("formats a scene as plain GM:/Player: text, with no frontmatter or ids", async () => {
    const campaignId = "transcript-scene";
    await store.createCampaign({
      id: campaignId,
      name: "The Long Silence",
      description: "A grim border town.",
      styleNotes: "",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      immersiveModeDefault: true,
      recentSceneWindow: 3,
      activeSceneIndex: 0,
    });
    await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "Arrival", startedAt: nowIso() });
    await store.appendTurn(campaignId, "scene-0000", { role: "gm", text: "Rain hammers the roofs of Oakhalt.", ooc: false });
    await store.appendTurn(campaignId, "scene-0000", { role: "player", text: "I pull my hood up.", ooc: false });

    const campaign = await store.readCampaign(campaignId);
    const scene = await store.readScene(campaignId, "scene-0000");
    if (!campaign || !scene) throw new Error("expected campaign and scene");

    const doc = engine.buildSceneTranscriptDocument(campaign, scene);
    expect(doc).toContain("# The Long Silence — Transcript");
    expect(doc).toContain("A grim border town.");
    expect(doc).toContain("## Scene 1: Arrival");
    expect(doc).toContain("GM: Rain hammers the roofs of Oakhalt.");
    expect(doc).toContain("Player: I pull my hood up.");
    expect(doc).not.toContain("scene-0000");
    expect(doc).not.toContain("startedAt");
  });

  it("concatenates every scene in play order for the full campaign document", async () => {
    const campaignId = "transcript-campaign";
    await store.createCampaign({
      id: campaignId,
      name: "Hollow Wick",
      description: "",
      styleNotes: "",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      immersiveModeDefault: true,
      recentSceneWindow: 3,
      activeSceneIndex: 1,
    });
    await store.createScene(campaignId, { id: "scene-0000", index: 0, title: "First", startedAt: nowIso() });
    await store.appendTurn(campaignId, "scene-0000", { role: "gm", text: "The lantern gutters.", ooc: false });
    await store.createScene(campaignId, { id: "scene-0001", index: 1, title: "Second", startedAt: nowIso() });
    await store.appendTurn(campaignId, "scene-0001", { role: "gm", text: "The stair spirals down.", ooc: false });

    const campaign = await store.readCampaign(campaignId);
    if (!campaign) throw new Error("expected campaign");

    const doc = await engine.buildCampaignTranscriptDocument(campaignId, campaign);
    const firstIndex = doc.indexOf("The lantern gutters.");
    const secondIndex = doc.indexOf("The stair spirals down.");
    expect(doc).toContain("## Scene 1: First");
    expect(doc).toContain("## Scene 2: Second");
    expect(firstIndex).toBeGreaterThan(-1);
    expect(secondIndex).toBeGreaterThan(firstIndex);
  });

  it("reports a placeholder for a campaign with no scenes yet", async () => {
    const campaignId = "transcript-empty";
    await store.createCampaign({
      id: campaignId,
      name: "Blank Slate",
      description: "",
      styleNotes: "",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      immersiveModeDefault: true,
      recentSceneWindow: 3,
      activeSceneIndex: 0,
    });

    const campaign = await store.readCampaign(campaignId);
    if (!campaign) throw new Error("expected campaign");

    const doc = await engine.buildCampaignTranscriptDocument(campaignId, campaign);
    expect(doc).toContain("(no scenes yet)");
  });

  it("derives a filesystem-safe filename stem from the campaign name", () => {
    expect(engine.transcriptFilenameStem("The Long Silence")).toBe("the-long-silence");
    expect(engine.transcriptFilenameStem("Æthelgard!! 2nd Attempt")).toBe("thelgard-2nd-attempt");
    expect(engine.transcriptFilenameStem("")).toBe("campaign");
  });
});
