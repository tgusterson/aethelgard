import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type * as ToolsModule from "./tools";

let store: typeof StoreModule;
let tools: typeof ToolsModule;
let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-tools-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = tmpRoot;
  store = await import("@/lib/store");
  tools = await import("./tools");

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
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(tmpRoot, { recursive: true, force: true });
});

describe("executeRollDuality", () => {
  it("rejects an out-of-range difficulty rather than trusting the model blindly", async () => {
    await expect(
      tools.executeRollDuality("the-hollow-wick", "scene-0000", {
        action: "leap the chasm",
        difficulty: 999,
        lane: "in-lane",
      })
    ).rejects.toThrow();
  });

  it("computes the modifier from lane server-side, logs the roll, and bumps Fear on a Fear outcome", async () => {
    // Run many times since the dice are real random — assert invariants, not a specific outcome.
    let sawFearOutcome = false;
    let sawHopeOutcome = false;

    for (let i = 0; i < 40; i++) {
      const result = await tools.executeRollDuality("the-hollow-wick", "scene-0000", {
        action: `attempt ${i}`,
        difficulty: 10,
        lane: "out-of-lane",
        entityId: "faelen",
      });
      expect(result.modifier).toBe(-2); // out-of-lane is always -2, never model-supplied
      expect(result.hopeDie).toBeGreaterThanOrEqual(1);
      expect(result.hopeDie).toBeLessThanOrEqual(12);
      expect(result.fearDie).toBeGreaterThanOrEqual(1);
      expect(result.fearDie).toBeLessThanOrEqual(12);
      if (result.outcome.endsWith("with-fear")) sawFearOutcome = true;
      if (result.outcome.endsWith("with-hope")) sawHopeOutcome = true;
    }

    expect(sawFearOutcome).toBe(true);
    expect(sawHopeOutcome).toBe(true);

    const rolls = await store.listRolls("the-hollow-wick");
    expect(rolls.length).toBeGreaterThanOrEqual(40);
    expect(rolls.every((r) => r.lane === "out-of-lane" && r.modifier === -2)).toBe(true);

    const fear = await store.readFear("the-hollow-wick");
    const fearOutcomeCount = rolls.filter((r) => r.outcome.endsWith("with-fear")).length;
    expect(fear.current).toBe(Math.min(fear.cap, fearOutcomeCount));
  });
});

describe("executeEndScene", () => {
  it("validates and acknowledges, with no store side effects of its own", async () => {
    const result = tools.executeEndScene({ resolution: "The box was recovered.", nextPurpose: "Return it to Thregar." });
    expect(result).toEqual({ acknowledged: true });
  });

  it("defaults nextPurpose to an empty string when omitted", () => {
    const result = tools.executeEndScene({ resolution: "The box was recovered." });
    expect(result).toEqual({ acknowledged: true });
  });

  it("rejects a call with no resolution rather than trusting the model blindly", () => {
    expect(() => tools.executeEndScene({ nextPurpose: "Return it to Thregar." })).toThrow();
  });
});
