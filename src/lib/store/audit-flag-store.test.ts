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

  it("confirming a new-entity-proposal flag writes a real entity instead of a retraction", async () => {
    await store.addAuditFlag("the-hollow-wick", {
      id: "flag-new-entity-1",
      at: nowIso(),
      sceneId: "scene-0000",
      kind: "new-entity-proposal",
      entityId: "old-tomas",
      entityType: "character",
      name: "Old Tomas",
      summary: "A retired ferryman who remembers the old crossing.",
      tags: ["npc"],
      fields: { mood: "wistful" },
      status: "open",
    });

    expect(await store.readEntity("the-hollow-wick", "old-tomas")).toBeUndefined();

    const flags = await store.confirmAuditFlag("the-hollow-wick", "flag-new-entity-1");
    expect(flags.find((f) => f.id === "flag-new-entity-1")?.status).toBe("confirmed");

    const written = await store.readEntity("the-hollow-wick", "old-tomas");
    expect(written?.entity).toMatchObject({
      id: "old-tomas",
      type: "character",
      name: "Old Tomas",
      summary: "A retired ferryman who remembers the old crossing.",
      tags: ["npc"],
      fields: { mood: "wistful" },
      pinned: false,
      isPlayer: false,
    });

    const { retractions } = await store.readRetractions("the-hollow-wick");
    expect(retractions.some((r) => r.voidedText === written?.entity.summary)).toBe(false);
  });

  it("dismissing a new-entity-proposal flag never writes the entity", async () => {
    await store.addAuditFlag("the-hollow-wick", {
      id: "flag-new-entity-2",
      at: nowIso(),
      sceneId: "scene-0000",
      kind: "new-entity-proposal",
      entityId: "stranger-in-the-crowd",
      entityType: "character",
      name: "Stranger in the Crowd",
      summary: "Someone the player recognized but extraction couldn't place with confidence.",
      tags: [],
      fields: {},
      status: "open",
    });

    const flags = await store.dismissAuditFlag("the-hollow-wick", "flag-new-entity-2");
    expect(flags.find((f) => f.id === "flag-new-entity-2")?.status).toBe("dismissed");
    expect(await store.readEntity("the-hollow-wick", "stranger-in-the-crowd")).toBeUndefined();
  });

  // Live bug: a name-mismatch flag (the letter addressed the player as "Forrester" instead of his
  // established "Vance Forrell") got confirmed into a retraction that voided an entire
  // multi-paragraph reply and "corrected" it with the critic's own analysis prose — narrower and
  // properly narrative once the critic's verbatim quotes are used instead of `detail`/`snippet`.
  it("builds a coherence-violation retraction from the critic's verbatim quotes when present", async () => {
    await store.addAuditFlag("the-hollow-wick", {
      id: "flag-name-mismatch",
      at: nowIso(),
      sceneId: "scene-0000",
      kind: "coherence-violation",
      violations: [
        {
          rule: "narrative-contradiction",
          detail: 'The draft says "Forrester", but it was established that "Vance Forrell" — wrong name.',
          conflicting: "Forrester",
          established: "Vance Forrell",
        },
      ],
      snippet: "A long multi-paragraph reply that would be a bad thing to void wholesale.",
      status: "open",
    });

    await store.confirmAuditFlag("the-hollow-wick", "flag-name-mismatch");
    const { retractions } = await store.readRetractions("the-hollow-wick");
    const retraction = retractions.find((r) => r.voidedText === "Forrester");
    expect(retraction).toBeDefined();
    expect(retraction?.canonicalText).toBe("Vance Forrell");
    // The whole snippet must not have been used when a clean quoted pair was available.
    expect(retraction?.voidedText).not.toContain("multi-paragraph");
  });

  // The deterministic checks (headcount, alias tripwire, etc.) never set conflicting/established —
  // they're about a fact, not a quotable substitution — so confirming one of those still falls
  // back to the old snippet/detail behavior rather than crashing or fabricating quotes.
  it("falls back to snippet/detail for a coherence-violation flag with no verbatim quotes", async () => {
    await store.addAuditFlag("the-hollow-wick", {
      id: "flag-headcount",
      at: nowIso(),
      sceneId: "scene-0000",
      kind: "coherence-violation",
      violations: [{ rule: "headcount-inflation", detail: 'The reply says "six men", but only 2 are present.' }],
      snippet: "Six men close in from the treeline.",
      status: "open",
    });

    await store.confirmAuditFlag("the-hollow-wick", "flag-headcount");
    const { retractions } = await store.readRetractions("the-hollow-wick");
    const retraction = retractions.find((r) => r.voidedText === "Six men close in from the treeline.");
    expect(retraction).toBeDefined();
    expect(retraction?.canonicalText).toBe('The reply says "six men", but only 2 are present.');
  });
});
