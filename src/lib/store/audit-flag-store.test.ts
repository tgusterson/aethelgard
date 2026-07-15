import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";

let store: typeof StoreModule;
let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-audit-flag-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = tmpRoot;
  store = await import("@/lib/store");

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

describe("confirmAuditFlag", () => {
  it("promotes a canon-contradiction flag straight into a retraction using its own drafted text", async () => {
    await store.addAuditFlag("the-hollow-wick", {
      id: "flag-contradiction-1",
      at: nowIso(),
      sceneId: "scene-0000",
      kind: "canon-contradiction",
      entityId: "faelen",
      description: "Faelen claims she's never held a blade, contradicting her established swordsmanship.",
      voidedText: "Faelen has never held a blade in her life.",
      canonicalText: "Faelen is a trained swordswoman — this contradicts established canon.",
      status: "open",
    });

    const { retractions: before } = await store.readRetractions("the-hollow-wick");
    expect(before).toHaveLength(0);

    const flags = await store.confirmAuditFlag("the-hollow-wick", "flag-contradiction-1");
    expect(flags.find((f) => f.id === "flag-contradiction-1")?.status).toBe("confirmed");

    const { retractions: after } = await store.readRetractions("the-hollow-wick");
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      entityId: "faelen",
      voidedText: "Faelen has never held a blade in her life.",
      canonicalText: "Faelen is a trained swordswoman — this contradicts established canon.",
    });
    expect(after[0].note).toContain("Faelen claims she's never held a blade");
  });

  it("dismissing a flag never touches the retraction ledger", async () => {
    await store.addAuditFlag("the-hollow-wick", {
      id: "flag-contradiction-2",
      at: nowIso(),
      sceneId: "scene-0000",
      kind: "canon-contradiction",
      entityId: "faelen",
      description: "A minor, probably-fine detail.",
      voidedText: "Voided.",
      canonicalText: "Canonical.",
      status: "open",
    });

    const flags = await store.dismissAuditFlag("the-hollow-wick", "flag-contradiction-2");
    expect(flags.find((f) => f.id === "flag-contradiction-2")?.status).toBe("dismissed");

    const { retractions } = await store.readRetractions("the-hollow-wick");
    expect(retractions.some((r) => r.voidedText === "Voided.")).toBe(false);
  });
});
