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

/** Mimics an OpenAI-compatible streaming chat completions endpoint (SSE chunks). `finishReason`
 *  defaults to null on every chunk (matching most existing tests, which don't care) — pass
 *  "length" or "content_filter" to simulate a provider cutting the reply short. */
function startMockOpenAiServer(chunks: string[], finishReason: string | null = null): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const body: Buffer[] = [];
      req.on("data", (c) => body.push(c));
      req.on("end", () => {
        lastRequestBody = JSON.parse(Buffer.concat(body).toString("utf8") || "{}");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        chunks.forEach((content, i) => {
          const isLast = i === chunks.length - 1;
          const chunk = {
            id: "mock",
            object: "chat.completion.chunk",
            created: 0,
            model: "mock-model",
            choices: [{ index: 0, delta: { content }, finish_reason: isLast ? finishReason : null }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        });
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

/** A provider that opens a stream and then dies without ever sending content — the real-world
 *  shape of an upstream dropping mid-turn. */
function startFailingServer(): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const body: Buffer[] = [];
      req.on("data", (c) => body.push(c));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        // One valid, content-free chunk so the SDK's create() resolves and iteration actually
        // begins — then kill the socket. That's the mid-stream path: a turn that started and
        // produced no prose. Dying before this point is a different (already-handled) case that
        // returns a clean 502 instead.
        const opening = {
          id: "mock",
          object: "chat.completion.chunk",
          created: 0,
          model: "mock-model",
          choices: [{ index: 0, delta: {}, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(opening)}\n\n`);
        setTimeout(() => res.socket?.destroy(), 20);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1/` });
    });
  });
}

async function setAiConfig(baseUrl: string) {
  await writeFile(
    path.join(configRoot, "ai.json"),
    JSON.stringify({ generation: { baseUrl, apiKey: "test-key", model: "mock-model" }, cacheEnabled: false })
  );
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
    styleNotes: "",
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

describe("POST /api/campaigns/[id]/turns — beginScene", () => {
  it("opens a brand-new scene with only a GM turn — no player turn is recorded", async () => {
    const res = await POST(makeRequest({ beginScene: true }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);

    const streamed = await readAll(res);
    expect(streamed).toBe("Hello, traveler.");

    // The model never saw a real player message — just the non-persisted opening cue.
    const sentBody = lastRequestBody as { messages: { role: string; content: string }[] };
    expect(sentBody.messages.at(-1)).toEqual({ role: "user", content: "(Begin the scene.)" });
    expect(sentBody.messages.some((m) => m.role === "user" && m.content !== "(Begin the scene.)")).toBe(false);

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns).toEqual([{ role: "gm", text: "Hello, traveler." }]);
  });

  it("refuses to reopen a scene that already has turns", async () => {
    // Drain the stream fully — the GM turn is only guaranteed persisted once the response body
    // is fully read (persistence happens in the stream's `finally`, right before it closes).
    const first = await POST(makeRequest({ message: "I step inside." }), ctxFor("the-hollow-wick"));
    await readAll(first);

    const res = await POST(makeRequest({ beginScene: true }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toMatch(/already has turns/);
  });
});

describe("POST /api/campaigns/[id]/turns — a scene that has ended", () => {
  // The GM calling end_scene commits the scene and leaves a draft of the next one waiting. Without
  // this guard the next message would just append to the finished scene: activeSceneIndex still
  // points at it, so getOrCreateActiveScene hands it straight back. That grows a scene the
  // boundary extraction has already summarized into canon, and silently strands the draft.
  it("refuses to append to a committed scene rather than quietly continuing it", async () => {
    const first = await POST(makeRequest({ message: "I step inside." }), ctxFor("the-hollow-wick"));
    await readAll(first);
    await store.commitScene("the-hollow-wick", "scene-0000");

    const res = await POST(makeRequest({ message: "I keep going." }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.sceneEnded).toBe(true);
    expect(data.error).toMatch(/scene has ended/i);

    // And the refusal is real — nothing was written to the finished scene.
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.some((t) => t.text === "I keep going.")).toBe(false);
  });
});

describe("POST /api/campaigns/[id]/turns — mid-stream failure", () => {
  // Observed on the very first turn of a brand-new campaign: the upstream died before producing
  // any prose, and the apology got persisted as a GM turn — so the transcript permanently held an
  // empty "GM" turn containing only an error message, directly above the real opening, which then
  // replays to the model as something the GM actually said. On a beginScene there's no player turn
  // to orphan, so the right state is an empty scene the player can just open again. (After a real
  // player turn the notice IS kept — see route.tools.test.ts — because dropping it there would put
  // two player messages back-to-back on retry.)
  it("does not persist a notice-only GM turn when opening a scene", async () => {
    const { server, baseUrl } = await startFailingServer();
    await setAiConfig(baseUrl);
    try {
      const res = await POST(makeRequest({ beginScene: true }), ctxFor("the-hollow-wick"));
      const text = await readAll(res);
      // The player still sees the notice — it's the only channel left once the status is committed.
      expect(text).toContain("faltered here");
    } finally {
      server.close();
      await setAiConfig(mockBaseUrl);
    }

    // The scene is left empty rather than holding an apology — the player just opens it again.
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns ?? []).toHaveLength(0);
  });
});

describe("POST /api/campaigns/[id]/turns — truncated generation", () => {
  it('appends a visible notice when finish_reason signals a cut-off reply, not a clean "stop"', async () => {
    const mock = await startMockOpenAiServer(["The road ahead is a darkening vein of grey mud, and"], "length");
    try {
      await writeFile(
        path.join(configRoot, "ai.json"),
        JSON.stringify({
          generation: { baseUrl: mock.baseUrl, apiKey: "test-key", model: "mock-model" },
          cacheEnabled: false,
        })
      );

      const res = await POST(makeRequest({ message: "I look down the road." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);

      const streamed = await readAll(res);
      expect(streamed).toContain("The road ahead is a darkening vein of grey mud, and");
      expect(streamed).toContain("Cut off here");

      const scene = await store.readScene("the-hollow-wick", "scene-0000");
      expect(scene?.turns.at(-1)?.text).toContain("Cut off here");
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
  });

  it('adds no notice on a clean "stop" — the normal, expected case', async () => {
    const res = await POST(makeRequest({ message: "I keep walking." }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);
    const streamed = await readAll(res);
    expect(streamed).not.toContain("Cut off here");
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
