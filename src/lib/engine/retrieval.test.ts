import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type * as EngineModule from "./retrieval";

let store: typeof StoreModule;
let retrieval: typeof EngineModule;
let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-retrieval-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = tmpRoot;
  store = await import("@/lib/store");
  retrieval = await import("./retrieval");

  await store.createCampaign({
    id: "the-hollow-wick",
    name: "The Hollow Wick",
    description: "A tower that remembers.",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    immersiveModeDefault: true,
    recentSceneWindow: 2,
    activeSceneIndex: 0,
  });

  await store.writeEntity(
    "the-hollow-wick",
    {
      id: "faelen",
      type: "character",
      name: "Faelen",
      summary: "A structural mage.",
      tags: [],
      locked: ["canonicalDescription"],
      fields: { canonicalDescription: "Tall, sharp-shouldered.", mood: "wary" },
      competences: [{ domain: "structural-magic", lane: "in-lane", grounding: "Trained as a mason." }],
      pinned: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
    "Freeform notes about Faelen."
  );

  await store.writeEntity(
    "the-hollow-wick",
    {
      id: "the-world",
      type: "concept",
      name: "The Setting",
      summary: "Always-on setting primer.",
      tags: [],
      locked: [],
      fields: {},
      competences: [],
      pinned: true,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
    ""
  );

  await store.writeEntity(
    "the-hollow-wick",
    {
      id: "aldric",
      type: "character",
      name: "Aldric",
      summary: "A blade for hire, never mentioned yet.",
      tags: [],
      locked: [],
      fields: {},
      competences: [],
      pinned: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
    ""
  );

  await store.createScene("the-hollow-wick", {
    id: "scene-0000",
    index: 0,
    title: "Arrival",
    startedAt: nowIso(),
  });
  await store.appendTurn("the-hollow-wick", "scene-0000", {
    role: "gm",
    text: "The stair gives out onto a landing. Faelen stops.",
  });
  await store.appendTurn("the-hollow-wick", "scene-0000", {
    role: "player",
    text: "I ask her what's wrong.",
  });
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(tmpRoot, { recursive: true, force: true });
});

describe("buildContextPayload", () => {
  it("gives full text to pinned and recently-mentioned entities, manifest-only to the rest", async () => {
    const campaign = await store.readCampaign("the-hollow-wick");
    if (!campaign) throw new Error("expected campaign");

    const { systemPrompt, history } = await retrieval.buildContextPayload("the-hollow-wick", campaign);

    // Pinned entity: full text even though never mentioned.
    expect(systemPrompt).toContain("### The Setting — concept");
    // Mentioned-by-name entity: full text, including its locked field, rendered as LOCKED.
    expect(systemPrompt).toContain("### Faelen — character");
    expect(systemPrompt).toContain('LOCKED (verbatim, never rewrite):\n- canonicalDescription: "Tall, sharp-shouldered."');
    expect(systemPrompt).toContain("Freeform notes about Faelen.");
    // Never-mentioned, unpinned entity: manifest only, no full section.
    expect(systemPrompt).not.toContain("### Aldric");
    expect(systemPrompt).toContain("- Aldric (character): A blade for hire, never mentioned yet.");

    expect(history).toEqual([
      { role: "assistant", content: "The stair gives out onto a landing. Faelen stops." },
      { role: "user", content: "I ask her what's wrong." },
    ]);
  });
});
