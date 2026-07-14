import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import type * as StoreModule from "@/lib/store";
import type { POST as PostType } from "./route";

let store: typeof StoreModule;
let POST: typeof PostType;
let mockServer: Server;
let mockBaseUrl: string;
let lastRequestBody: unknown;
let campaignsRoot: string;
let configRoot: string;

/** Mimics an OpenAI-compatible streaming chat completions endpoint (SSE chunks). */
function startMockOpenAiServer(chunks: string[]): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const body: Buffer[] = [];
      req.on("data", (c) => body.push(c));
      req.on("end", () => {
        lastRequestBody = JSON.parse(Buffer.concat(body).toString("utf8") || "{}");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const content of chunks) {
          const chunk = {
            id: "mock",
            object: "chat.completion.chunk",
            created: 0,
            model: "mock-model",
            choices: [{ index: 0, delta: { content }, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1/` });
    });
  });
}

beforeAll(async () => {
  campaignsRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-turns-campaigns-"));
  configRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-turns-config-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = campaignsRoot;
  process.env.AETHELGARD_CONFIG_ROOT = configRoot;

  const mock = await startMockOpenAiServer(["Hello", ", ", "traveler."]);
  mockServer = mock.server;
  mockBaseUrl = mock.baseUrl;

  await mkdir(configRoot, { recursive: true });
  await writeFile(
    path.join(configRoot, "ai.json"),
    JSON.stringify({
      generation: { baseUrl: mockBaseUrl, apiKey: "test-key", model: "mock-model" },
      cacheEnabled: false,
    })
  );

  store = await import("@/lib/store");
  ({ POST } = await import("./route"));

  await store.createCampaign({
    id: "the-hollow-wick",
    name: "The Hollow Wick",
    description: "A tower that remembers.",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    immersiveModeDefault: true,
    recentSceneWindow: 3,
    activeSceneIndex: 0,
  });
});

afterEach(async () => {
  // Each test starts a fresh scene by bumping activeSceneIndex-independent scene id lookup —
  // simplest is to just remove any scenes created by the previous test.
  await rm(path.join(campaignsRoot, "the-hollow-wick", "scenes"), { recursive: true, force: true });
});

afterAll(async () => {
  mockServer.close();
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  delete process.env.AETHELGARD_CONFIG_ROOT;
  await rm(campaignsRoot, { recursive: true, force: true });
  await rm(configRoot, { recursive: true, force: true });
});

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/campaigns/the-hollow-wick/turns", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function ctxFor(id: string) {
  return { params: Promise.resolve({ id }) } as Parameters<typeof PostType>[1];
}

async function readAll(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let full = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    full += decoder.decode(value, { stream: true });
  }
  return full;
}

describe("POST /api/campaigns/[id]/turns", () => {
  it("streams the generated text and persists both turns to the scene file", async () => {
    const res = await POST(makeRequest({ message: "I press my palm against the door." }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);

    const streamed = await readAll(res);
    expect(streamed).toBe("Hello, traveler.");

    // The mock server received our built system prompt + history + new user message.
    const sentBody = lastRequestBody as { messages: { role: string; content: string }[] };
    expect(sentBody.messages[0].role).toBe("system");
    expect(sentBody.messages.at(-1)).toEqual({
      role: "user",
      content: "I press my palm against the door.",
    });

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns).toEqual([
      { role: "player", text: "I press my palm against the door." },
      { role: "gm", text: "Hello, traveler." },
    ]);
  });

  it("returns 404 for an unknown campaign", async () => {
    const res = await POST(makeRequest({ message: "hello" }), ctxFor("does-not-exist"));
    expect(res.status).toBe(404);
  });

  it("returns 400 for an empty message", async () => {
    const res = await POST(makeRequest({ message: "   " }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(400);
  });

  it("returns 400 when no AI provider is configured", async () => {
    await rm(path.join(configRoot, "ai.json"));
    const res = await POST(makeRequest({ message: "hello" }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toMatch(/AI provider not configured/);

    // restore for any later tests
    await writeFile(
      path.join(configRoot, "ai.json"),
      JSON.stringify({
        generation: { baseUrl: mockBaseUrl, apiKey: "test-key", model: "mock-model" },
        cacheEnabled: false,
      })
    );
  });
});

describe("POST /api/campaigns/[id]/turns — pronoun consistency check", () => {
  it("flags a mismatch for review without touching the retraction ledger automatically", async () => {
    await store.writeEntity(
      "the-hollow-wick",
      {
        id: "faelen",
        type: "character",
        name: "Faelen",
        summary: "A structural mage.",
        tags: [],
        locked: ["pronouns"],
        fields: { pronouns: "she/her" },
        competences: [],
        pinned: false,
        isPlayer: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      ""
    );

    const mock = await startMockOpenAiServer(["Faelen frowns. ", "His hand tightens on the plumb-line."]);
    try {
      await writeFile(
        path.join(configRoot, "ai.json"),
        JSON.stringify({
          generation: { baseUrl: mock.baseUrl, apiKey: "test-key", model: "mock-model" },
          cacheEnabled: false,
        })
      );

      const res = await POST(makeRequest({ message: "I watch Faelen closely." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      mock.server.close();
      await writeFile(
        path.join(configRoot, "ai.json"),
        JSON.stringify({
          generation: { baseUrl: mockBaseUrl, apiKey: "test-key", model: "mock-model" },
          cacheEnabled: false,
        })
      );
    }

    const flags = await store.listAuditFlags("the-hollow-wick");
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ status: "open", entityId: "faelen", expected: "she/her" });

    // The check only ever flags — it must never write to the retraction ledger by itself.
    const { retractions } = await store.readRetractions("the-hollow-wick");
    expect(retractions).toHaveLength(0);

    // Confirming the flag is the only way it becomes a real retraction.
    await store.confirmAuditFlag("the-hollow-wick", flags[0].id);
    const afterConfirm = await store.readRetractions("the-hollow-wick");
    expect(afterConfirm.retractions).toHaveLength(1);
    const confirmedFlags = await store.listAuditFlags("the-hollow-wick");
    expect(confirmedFlags[0].status).toBe("confirmed");
  });
});
