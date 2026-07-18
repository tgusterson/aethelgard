import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AiConfig, CampaignDraft } from "@/lib/schema";
import * as engine from "./campaign-draft";

/** Mimics a non-streaming OpenAI-compatible chat completion (same shape as extraction.test.ts's). */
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

const baseDraft: CampaignDraft = {
  description: "A tower that remembers everyone who's ever climbed it.",
  styleNotes: "",
  entities: [
    {
      id: "kaeled",
      type: "character",
      name: "Kaeled",
      summary: "An underground archivist.",
      surface: "",
      tags: [],
      fields: {},
      locked: [],
      competences: [],
      body: "",
      pinned: false,
      isPlayer: false,
    },
  ],
};

let server: Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
});

describe("refineCampaignDraft", () => {
  it("returns just the revised value for a field target, without touching the rest of the draft", async () => {
    const started = await startMockServer(JSON.stringify({ value: "A darker, colder tower." }));
    server = started.server;

    const outcome = await engine.refineCampaignDraft(
      aiConfigFor(started.baseUrl),
      "The Hollow Wick",
      baseDraft,
      { kind: "field", field: "description" }
    );

    expect(outcome).toEqual({ ok: true, result: { kind: "field", value: "A darker, colder tower." } });
  });

  it("forces the entity id back to the target — the model can't rename or orphan it", async () => {
    const revisedEntity = {
      id: "some-other-id-the-model-made-up",
      type: "character",
      name: "Kaeled",
      summary: "A fleshed-out archivist with a secret debt.",
      tags: ["contact"],
      fields: { appearance: "Grey-bearded, ink-stained hands." },
      locked: [],
      competences: [],
      body: "Owes a debt to the Iron Threshold.",
      pinned: false,
      isPlayer: false,
    };
    const started = await startMockServer(JSON.stringify({ entity: revisedEntity }));
    server = started.server;

    const outcome = await engine.refineCampaignDraft(
      aiConfigFor(started.baseUrl),
      "The Hollow Wick",
      baseDraft,
      { kind: "entity", entityId: "kaeled" }
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.result.kind === "entity") {
      expect(outcome.result.entity.id).toBe("kaeled");
      expect(outcome.result.entity.summary).toBe("A fleshed-out archivist with a secret debt.");
    }
  });

  it("dedupes a new entity's id against the existing draft instead of colliding", async () => {
    const newEntity = {
      id: "kaeled", // collides with the entity already in baseDraft
      type: "character",
      name: "Kaeled's Rival",
      summary: "A second archivist competing for the same post.",
      tags: [],
      fields: {},
      locked: [],
      competences: [],
      body: "",
      pinned: false,
      isPlayer: false,
    };
    const started = await startMockServer(JSON.stringify({ entity: newEntity }));
    server = started.server;

    const outcome = await engine.refineCampaignDraft(
      aiConfigFor(started.baseUrl),
      "The Hollow Wick",
      baseDraft,
      { kind: "new-entity" }
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.result.kind === "new-entity") {
      expect(outcome.result.entity.id).toBe("kaeled-2");
    }
  });

  it("reports an error instead of throwing when the model returns malformed JSON", async () => {
    const started = await startMockServer("not actually json");
    server = started.server;

    const outcome = await engine.refineCampaignDraft(
      aiConfigFor(started.baseUrl),
      "The Hollow Wick",
      baseDraft,
      { kind: "field", field: "styleNotes" }
    );

    expect(outcome.ok).toBe(false);
  });
});
