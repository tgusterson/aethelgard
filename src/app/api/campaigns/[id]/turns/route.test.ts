import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import { FINAL_SENTINEL, parseTurnStream, statusMarker } from "@/lib/engine/stream-protocol";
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

/** Serves both legs of a coherence-gate retry from one server: a streaming SSE response for the
 *  first draft (request has `stream: true`) and a plain JSON completion for the non-streaming
 *  regeneration retry (see turns/route.ts's "no tools on the retry" comment for why that second
 *  call is deliberately non-streaming). Records every request body so a test can assert on the
 *  retry's correction message and confirm exactly how many calls were made. */
function startCoherenceMockServer(
  firstDraftChunks: string[],
  retryContent: string
): Promise<{ server: Server; baseUrl: string; requestBodies: Array<{ stream?: boolean; messages: { role: string; content: string }[] }> }> {
  const requestBodies: Array<{ stream?: boolean; messages: { role: string; content: string }[] }> = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const body: Buffer[] = [];
      req.on("data", (c) => body.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(body).toString("utf8") || "{}");
        requestBodies.push(parsed);
        if (parsed.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          firstDraftChunks.forEach((content, i) => {
            const isLast = i === firstDraftChunks.length - 1;
            const chunk = {
              id: "mock",
              object: "chat.completion.chunk",
              created: 0,
              model: "mock-model",
              choices: [{ index: 0, delta: { content }, finish_reason: isLast ? "stop" : null }],
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          });
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "mock",
              object: "chat.completion",
              created: 0,
              model: "mock-model",
              choices: [{ index: 0, message: { role: "assistant", content: retryContent }, finish_reason: "stop" }],
            })
          );
        }
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1/`, requestBodies });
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
  // Buffered turn delivery (see stream-protocol.ts): the raw draft tokens still stream first
  // (liveness), but the only text that's ever actually the reply is what arrives after the final
  // sentinel — verbatim what got persisted, not whatever happened to be streaming.
  it("streams draft tokens for liveness, then the final reviewed payload, and persists both turns to the scene file", async () => {
    const res = await POST(makeRequest({ message: "I press my palm against the door." }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);

    const streamed = await readAll(res);
    expect(streamed).toContain("Hello, traveler.");
    const parsed = parseTurnStream(streamed);
    expect(parsed.finalText).toBe("Hello, traveler.");

    // The mock server received our built system prompt + history + new user message, followed by
    // the trailing tactical-block system message — always present now (see retrieval.ts), even
    // with no scene state yet, since it carries the closing prose-only/no-meta-commentary reminder
    // that's meant to be the literal last thing read before generation on every turn.
    const sentBody = lastRequestBody as { messages: { role: string; content: string }[] };
    expect(sentBody.messages[0].role).toBe("system");
    expect(sentBody.messages.at(-2)).toEqual({
      role: "user",
      content: "I press my palm against the door.",
    });
    expect(sentBody.messages.at(-1)?.role).toBe("system");
    expect(sentBody.messages.at(-1)?.content).toContain("Prose only, no markdown");

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns).toEqual([
      { role: "player", text: "I press my palm against the door.", ooc: false },
      { role: "gm", text: "Hello, traveler.", ooc: false },
    ]);
  });

  // Task 4b: the tactical picture (roster/headcount, props, threads) moved out of the system
  // prompt and gets appended as its own trailing system message, after the player's new turn —
  // the literal last thing the model reads before it generates.
  it("appends the tactical block as a final system message, after the player's turn", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });
    await store.updateSceneState("the-hollow-wick", "scene-0000", () => ({
      actors: [{ name: "a watchman", presence: "present" as const, status: "alert", where: "by the gate" }],
    }));

    const res = await POST(makeRequest({ message: "I approach the gate." }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);
    await readAll(res);

    const sentBody = lastRequestBody as { messages: { role: string; content: string }[] };
    expect(sentBody.messages.at(-2)).toEqual({ role: "user", content: "I approach the gate." });
    const last = sentBody.messages.at(-1);
    expect(last?.role).toBe("system");
    expect(last?.content).toContain("## This scene — what is true right now");
    expect(last?.content).toContain("a watchman");
    // And it's genuinely gone from the main system prompt, not duplicated.
    expect(sentBody.messages[0].content).not.toContain("## This scene — what is true right now");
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
    expect(parseTurnStream(streamed).finalText).toBe("Hello, traveler.");

    // The model never saw a real player message — just the non-persisted opening cue, followed by
    // the trailing tactical-block system message (always present — see the note above).
    const sentBody = lastRequestBody as { messages: { role: string; content: string }[] };
    expect(sentBody.messages.at(-2)).toEqual({ role: "user", content: "(Begin the scene.)" });
    expect(sentBody.messages.at(-1)?.role).toBe("system");
    expect(sentBody.messages.some((m) => m.role === "user" && m.content !== "(Begin the scene.)")).toBe(false);

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns).toEqual([{ role: "gm", text: "Hello, traveler.", ooc: false }]);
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
        guarded: [],
        inventory: [],
        surface: "",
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

describe("POST /api/campaigns/[id]/turns — OOC affordance", () => {
  it("strips the // marker, stores the turn as ooc, and wraps it for the narrator", async () => {
    const res = await POST(
      makeRequest({ message: "// I am supposed to be playing Corin, not my real name" }),
      ctxFor("the-hollow-wick")
    );
    expect(res.status).toBe(200);
    await readAll(res);

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    const playerTurn = scene?.turns.find((t) => t.role === "player");
    expect(playerTurn).toEqual({ role: "player", text: "I am supposed to be playing Corin, not my real name", ooc: true });

    // Wrapped for the model in the very request the player sent it — not just on a later turn
    // once it's history.
    const sentBody = lastRequestBody as { messages: { role: string; content: string }[] };
    const trailingUser = [...sentBody.messages].reverse().find((m) => m.role === "user");
    expect(trailingUser?.content).toContain("[Out of character");
    expect(trailingUser?.content).toContain("I am supposed to be playing Corin, not my real name");
  });

  it("strips the ooc: marker case-insensitively", async () => {
    const res = await POST(makeRequest({ message: "OOC: quick question, is it raining?" }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);
    await readAll(res);

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    const playerTurn = scene?.turns.find((t) => t.text === "quick question, is it raining?");
    expect(playerTurn?.ooc).toBe(true);
  });

  it("does not treat an ordinary message as OOC", async () => {
    const res = await POST(makeRequest({ message: "I look for a way out." }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);
    await readAll(res);

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    const playerTurn = scene?.turns.find((t) => t.text === "I look for a way out.");
    expect(playerTurn?.ooc).toBe(false);
  });

  it("rejects a message that's nothing but the OOC marker", async () => {
    const res = await POST(makeRequest({ message: "//" }), ctxFor("the-hollow-wick"));
    expect(res.status).toBe(400);
  });
});

describe("POST /api/campaigns/[id]/turns — coherence gate", () => {
  // Roster state the gate checks against: Joren left the scene, so any reply that has him speak
  // is the non-present-speaker violation (see coherence-gate.ts).
  async function seedDepartedActor() {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });
    await store.updateSceneState("the-hollow-wick", "scene-0000", () => ({
      actors: [{ name: "Joren", presence: "departed" as const, status: "ran north", where: "gone" }],
    }));
  }

  it("regenerates exactly once when the first draft violates coherence, and persists the clean retry", async () => {
    await seedDepartedActor();
    const mock = await startCoherenceMockServer(
      ['"I never left," Joren says.'],
      "The wind moves through the empty room where Joren once stood."
    );
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "I look around the empty room." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }

    // Exactly one retry: the streaming first draft, plus one non-streaming regeneration call.
    expect(mock.requestBodies).toHaveLength(2);
    expect(mock.requestBodies[0].stream).toBe(true);
    expect(mock.requestBodies[1].stream).toBeFalsy();

    // The retry carries the rejection reason and the actual violation detail, plus the rejected
    // draft itself so the model can see what it wrote.
    const retryMessages = mock.requestBodies[1].messages;
    expect(retryMessages.some((m) => m.content === '"I never left," Joren says.')).toBe(true);
    const correction = retryMessages.at(-1);
    expect(correction?.role).toBe("system");
    expect(correction?.content).toContain("Joren");
    expect(correction?.content).toContain("Narrate this same moment once more");

    // The clean retry is what actually got persisted, not the violating first draft.
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)?.text).toBe("The wind moves through the empty room where Joren once stood.");

    // A clean retry writes no flag.
    const flags = await store.listAuditFlags("the-hollow-wick");
    expect(flags.filter((f) => f.kind === "coherence-violation")).toHaveLength(0);

    // The turn log keeps the rejected first draft — the thing that's otherwise gone forever once
    // a retry fires — so a scene can be audited later for exactly the writ-of-passage failure
    // mode: a retry that quietly drops a beat the first draft had established.
    const turnLog = await store.listTurnLog("the-hollow-wick");
    const entry = turnLog.at(-1);
    expect(entry?.triggeringTurnOoc).toBe(false);
    expect(entry?.firstDraft).toBe('"I never left," Joren says.');
    expect(entry?.firstDraftViolations.length).toBeGreaterThan(0);
    expect(entry?.retried).toBe(true);
    expect(entry?.retryDraft).toBe("The wind moves through the empty room where Joren once stood.");
    expect(entry?.retryViolations).toHaveLength(0);
    expect(entry?.finalText).toBe("The wind moves through the empty room where Joren once stood.");
  });

  // Live bug: an OOC question ("clarify what the writ of passage is") got a reply that never
  // answered it, because the coherence gate and critic are built to judge in-fiction continuity —
  // applying them to a fourth-wall answer risks "correcting" it back into ordinary narration,
  // which is the opposite of what an OOC reply is for. The gate must not run at all here, not just
  // happen to pass, so a draft that WOULD trip the gate (Joren, departed, speaking) is used to
  // prove there's no regeneration — if the gate ran, this exact draft would trigger one.
  it("never reviews or regenerates a reply answering an OOC turn, even when the draft would trip the gate", async () => {
    await seedDepartedActor();
    const mock = await startCoherenceMockServer(['"I never left," Joren says.'], "unused — no retry should be requested");
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "// clarify what the writ of passage is" }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }

    // Only the streaming first draft — no non-streaming regeneration call was ever made.
    expect(mock.requestBodies).toHaveLength(1);
    expect(mock.requestBodies[0].stream).toBe(true);

    // The violating draft is exactly what got persisted — unreviewed, not "reviewed and passed".
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)?.text).toBe('"I never left," Joren says.');

    const flags = await store.listAuditFlags("the-hollow-wick");
    expect(flags.filter((f) => f.kind === "coherence-violation")).toHaveLength(0);

    // The turn log makes the skip verifiable — "no violations" here means "never reviewed",
    // not "reviewed and passed", and that distinction is the whole point of this fix.
    const turnLog = await store.listTurnLog("the-hollow-wick");
    const entry = turnLog.at(-1);
    expect(entry?.triggeringTurnOoc).toBe(true);
    expect(entry?.firstDraftViolations).toHaveLength(0);
    expect(entry?.retried).toBe(false);
    expect(entry?.firstDraft).toBe('"I never left," Joren says.');
    expect(entry?.finalText).toBe('"I never left," Joren says.');
  });

  it("does not regenerate at all when the first draft is already clean", async () => {
    await seedDepartedActor();
    const mock = await startCoherenceMockServer(["A quiet hallway stretches ahead of you."], "unused");
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "I look down the hallway." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }

    expect(mock.requestBodies).toHaveLength(1);
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)?.text).toBe("A quiet hallway stretches ahead of you.");
    const flags = await store.listAuditFlags("the-hollow-wick");
    expect(flags.filter((f) => f.kind === "coherence-violation")).toHaveLength(0);
  });

  it("persists the second attempt and writes an audit flag when the retry still violates", async () => {
    await seedDepartedActor();
    const mock = await startCoherenceMockServer(['"I never left," Joren says.'], '"Still watching," Joren says.');
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "I look around the empty room." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }

    // Never blocks the turn — the app persists the second attempt even though it's still wrong.
    expect(mock.requestBodies).toHaveLength(2);
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)?.text).toBe('"Still watching," Joren says.');

    const flags = await store.listAuditFlags("the-hollow-wick");
    const coherenceFlags = flags.filter((f) => f.kind === "coherence-violation");
    expect(coherenceFlags).toHaveLength(1);
    expect(coherenceFlags[0]).toMatchObject({ status: "open" });
    if (coherenceFlags[0].kind === "coherence-violation") {
      expect(coherenceFlags[0].violations.some((v) => v.rule === "non-present-speaker")).toBe(true);
    }
  });

  // Live bug (deepseek-v4-flash via OpenRouter, observed twice): given the correction message, the
  // retry degenerated into a paraphrase of generic "minimal edit" rules trailing a raw chat-template
  // token, instead of real narration. Persisting that (the usual "never block the turn" policy)
  // would show the player literal garbage — worse than the original, merely-flagged draft. This
  // confirms the fallback: the original draft is kept, and the turn is still flagged for review.
  // Placed after the last absolute-count assertion in this block (see the delta-based test right
  // below for why order matters here — the audit-flags file isn't reset between tests).
  it("falls back to the original draft when the retry degenerates into a leaked template token", async () => {
    await seedDepartedActor();
    const mock = await startCoherenceMockServer(
      ['"I never left," Joren says.'],
      "Tell this same moment again, the same way.<｜end▁of▁sentence｜>"
    );
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "I look around the empty room." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }

    // The original (merely-flagged) draft is what actually got persisted, not the garbage retry.
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)?.text).toBe('"I never left," Joren says.');

    const turnLog = await store.listTurnLog("the-hollow-wick");
    const entry = turnLog.at(-1);
    expect(entry?.retried).toBe(true);
    expect(entry?.retryDraft).toContain("end▁of▁sentence");
    expect(entry?.retryViolations).toContainEqual(expect.objectContaining({ rule: "leaked-template-token" }));
    // The original draft, not the degenerated retry, is what's recorded as final.
    expect(entry?.finalText).toBe('"I never left," Joren says.');
  });

  // Confirms the wiring is generic (checkCoherence's output drives the retry loop with no
  // per-check special-casing in the route) rather than something that has to be told about each
  // new check by name — the exact live incident (a gate guard re-introduced with a contradicting
  // gender) picked up automatically, with no route changes at all.
  it("picks up a new coherence-gate check automatically — the live pronoun-reintroduction incident", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Gate", startedAt: nowIso() });
    await store.updateSceneState("the-hollow-wick", "scene-0000", () => ({
      actors: [
        { name: "the human guard", presence: "present" as const, pronouns: "he" as const, status: "checking papers", where: "at the gate desk" },
      ],
    }));

    // Earlier tests in this describe block write their own audit flags to the same campaign, and
    // (unlike scenes) the audit-flags file isn't reset between tests — so this asserts on the
    // delta a clean retry produces, zero, rather than an absolute count that would be contaminated
    // by whatever ran before it.
    const flagsBefore = await store.listAuditFlags("the-hollow-wick");

    const mock = await startCoherenceMockServer(
      ["The human guard — a woman, weather-lined, hand resting on a spear shaft — waves you through."],
      "The human guard taps his quill and waves you through."
    );
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "I approach the gate." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }

    expect(mock.requestBodies).toHaveLength(2);
    const correction = mock.requestBodies[1].messages.at(-1);
    expect(correction?.role).toBe("system");
    expect(correction?.content).toContain("the human guard");
    expect(correction?.content).toContain("he");

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)?.text).toBe("The human guard taps his quill and waves you through.");

    const flagsAfter = await store.listAuditFlags("the-hollow-wick");
    expect(flagsAfter).toHaveLength(flagsBefore.length);
  });
});

describe("POST /api/campaigns/[id]/turns — continuity critic", () => {
  /** A non-streaming JSON completions server for the critic's reviews — answers the queued
   *  response contents in order and records every request body, so a test can assert on what the
   *  critic was actually shown and how many reviews ran. */
  function startCriticMockServer(
    responses: string[]
  ): Promise<{ server: Server; baseUrl: string; requestBodies: Array<{ response_format?: { type: string }; messages: { role: string; content: string }[] }> }> {
    const requestBodies: Array<{ response_format?: { type: string }; messages: { role: string; content: string }[] }> = [];
    let call = 0;
    return new Promise((resolve) => {
      const server = createServer((req, res) => {
        const body: Buffer[] = [];
        req.on("data", (c) => body.push(c));
        req.on("end", () => {
          requestBodies.push(JSON.parse(Buffer.concat(body).toString("utf8") || "{}"));
          const content = responses[Math.min(call, responses.length - 1)];
          call += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "mock-critic",
              object: "chat.completion",
              created: 0,
              model: "mock-critic-model",
              choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            })
          );
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1/`, requestBodies });
      });
    });
  }

  async function setAiConfigWithCritic(generationBaseUrl: string, criticBaseUrl: string) {
    await writeFile(
      path.join(configRoot, "ai.json"),
      JSON.stringify({
        generation: { baseUrl: generationBaseUrl, apiKey: "test-key", model: "mock-model" },
        critic: { baseUrl: criticBaseUrl, apiKey: "test-key", model: "mock-critic-model" },
        cacheEnabled: false,
      })
    );
  }

  const eyeColourContradiction = JSON.stringify({
    contradictions: [
      {
        established: "pale, nearly colorless eyes",
        conflicting: "green, gold-flecked eyes",
        why: "Elara's established eye colour changed with no cause.",
      },
    ],
  });
  const cleanReview = JSON.stringify({ contradictions: [] });

  it("regenerates on the critic's contradiction and re-reviews the retry", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });
    const generation = await startCoherenceMockServer(
      ["Her green, gold-flecked eyes meet yours."],
      "Her pale, colorless eyes hold yours."
    );
    const critic = await startCriticMockServer([eyeColourContradiction, cleanReview]);
    try {
      await setAiConfigWithCritic(generation.baseUrl, critic.baseUrl);
      const res = await POST(makeRequest({ message: "I meet her gaze." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      generation.server.close();
      critic.server.close();
      await setAiConfig(mockBaseUrl);
    }

    // Two reviews: the violating first draft, then the clean retry.
    expect(critic.requestBodies).toHaveLength(2);
    // The review is a judgment request, not a story continuation: JSON mode, a system prompt that
    // frames the job, and a single user document containing the draft under a review heading.
    expect(critic.requestBodies[0].response_format?.type).toBe("json_object");
    expect(critic.requestBodies[0].messages[0].content).toContain("continuity editor");
    expect(critic.requestBodies[0].messages[1].content).toContain("## The draft reply under review");
    expect(critic.requestBodies[0].messages[1].content).toContain("Her green, gold-flecked eyes meet yours.");
    expect(critic.requestBodies[1].messages[1].content).toContain("Her pale, colorless eyes hold yours.");

    // One regeneration, carrying the critic's grounded detail (both quotes) in the correction.
    expect(generation.requestBodies).toHaveLength(2);
    const correction = generation.requestBodies[1].messages.at(-1);
    expect(correction?.role).toBe("system");
    expect(correction?.content).toContain("pale, nearly colorless eyes");
    expect(correction?.content).toContain("green, gold-flecked eyes");

    // The clean retry is what persists, and no flag is written.
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)?.text).toBe("Her pale, colorless eyes hold yours.");
  });

  it("does not regenerate when the critic reviews the draft and finds nothing", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });
    const generation = await startCoherenceMockServer(["A quiet hallway stretches ahead."], "unused");
    const critic = await startCriticMockServer([cleanReview]);
    try {
      await setAiConfigWithCritic(generation.baseUrl, critic.baseUrl);
      const res = await POST(makeRequest({ message: "I walk on." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      generation.server.close();
      critic.server.close();
      await setAiConfig(mockBaseUrl);
    }

    expect(critic.requestBodies).toHaveLength(1);
    expect(generation.requestBodies).toHaveLength(1);
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)?.text).toBe("A quiet hallway stretches ahead.");
  });

  it("treats a failing critic as no opinion — the turn persists untouched", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });
    const generation = await startCoherenceMockServer(["The corridor is silent."], "unused");
    // A critic endpoint that always errors — the review must fail open, never block the turn.
    const failing = await new Promise<{ server: Server; baseUrl: string }>((resolve) => {
      const server = createServer((_req, res) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "critic exploded" }));
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1/` });
      });
    });
    try {
      await setAiConfigWithCritic(generation.baseUrl, failing.baseUrl);
      const res = await POST(makeRequest({ message: "I listen." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);
    } finally {
      generation.server.close();
      failing.server.close();
      await setAiConfig(mockBaseUrl);
    }

    expect(generation.requestBodies).toHaveLength(1);
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)?.text).toBe("The corridor is silent.");
  });
});

describe("POST /api/campaigns/[id]/turns — buffered turn delivery", () => {
  /** Same shape as the continuity-critic describe block's helper above — kept local to this
   *  block rather than shared, since the two describe blocks test different things about it and
   *  a shared mutable helper across describes is more coupling than the duplication costs here. */
  function startCriticMockServer(
    responses: string[]
  ): Promise<{ server: Server; baseUrl: string }> {
    let call = 0;
    return new Promise((resolve) => {
      const server = createServer((req, res) => {
        const body: Buffer[] = [];
        req.on("data", (c) => body.push(c));
        req.on("end", () => {
          const content = responses[Math.min(call, responses.length - 1)];
          call += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "mock-critic",
              object: "chat.completion",
              created: 0,
              model: "mock-critic-model",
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

  async function setAiConfigWithCritic(generationBaseUrl: string, criticBaseUrl: string) {
    await writeFile(
      path.join(configRoot, "ai.json"),
      JSON.stringify({
        generation: { baseUrl: generationBaseUrl, apiKey: "test-key", model: "mock-model" },
        critic: { baseUrl: criticBaseUrl, apiKey: "test-key", model: "mock-critic-model" },
        cacheEnabled: false,
      })
    );
  }

  it("a clean turn's stream carries draft tokens then the final sentinel and the persisted text — and no reviewing phase without a critic", async () => {
    const mock = await startCoherenceMockServer(["A quiet hallway ", "stretches ahead of you."], "unused");
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "I look down the hallway." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      const streamed = await readAll(res);

      // Liveness preserved: the raw draft tokens appear before the sentinels.
      expect(streamed.indexOf("A quiet hallway ")).toBeLessThan(streamed.indexOf(FINAL_SENTINEL));
      // The deterministic checks run on every turn but take microseconds — announcing them as a
      // "Checking continuity…" phase confused live play when the critic was switched off, so the
      // reviewing marker is only sent when a critic model is configured.
      expect(streamed).not.toContain(statusMarker("reviewing"));
      // No violation, no critic configured — never enters the revising phase either.
      expect(streamed).not.toContain(statusMarker("revising"));

      const parsed = parseTurnStream(streamed);
      expect(parsed.finalText).toBe("A quiet hallway stretches ahead of you.");

      const scene = await store.readScene("the-hollow-wick", "scene-0000");
      expect(scene?.turns.at(-1)?.text).toBe(parsed.finalText);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }
  });

  it("a gate-violation turn's stream carries revising (but not reviewing, with no critic), with the final payload equal to the persisted retry text", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });
    await store.updateSceneState("the-hollow-wick", "scene-0000", () => ({
      actors: [{ name: "Joren", presence: "departed" as const, status: "ran north", where: "gone" }],
    }));

    const mock = await startCoherenceMockServer(
      ['"I never left," Joren says.'],
      "The wind moves through the empty room where Joren once stood."
    );
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "I look around the empty room." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      const streamed = await readAll(res);

      expect(streamed).toContain('"I never left," Joren says.'); // the rejected draft, still streamed live
      // No critic configured, so no reviewing phase — but a deterministic violation and its
      // regeneration are a real wait, so the revising phase still shows.
      expect(streamed).not.toContain(statusMarker("reviewing"));
      expect(streamed).toContain(statusMarker("revising"));

      const parsed = parseTurnStream(streamed);
      expect(parsed.finalText).toBe("The wind moves through the empty room where Joren once stood.");

      const scene = await store.readScene("the-hollow-wick", "scene-0000");
      expect(scene?.turns.at(-1)?.text).toBe(parsed.finalText);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }
  });

  it("a critic-configured turn's final payload equals the persisted text", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });
    const generation = await startCoherenceMockServer(
      ["Her green, gold-flecked eyes meet yours."],
      "Her pale, colorless eyes hold yours."
    );
    const eyeColourContradiction = JSON.stringify({
      contradictions: [
        {
          established: "pale, nearly colorless eyes",
          conflicting: "green, gold-flecked eyes",
          why: "Elara's established eye colour changed with no cause.",
        },
      ],
    });
    const cleanReview = JSON.stringify({ contradictions: [] });
    const critic = await startCriticMockServer([eyeColourContradiction, cleanReview]);
    try {
      await setAiConfigWithCritic(generation.baseUrl, critic.baseUrl);
      const res = await POST(makeRequest({ message: "I meet her gaze." }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      const streamed = await readAll(res);

      // With a critic configured the reviewing phase IS announced — its review is a real wait.
      expect(streamed).toContain(statusMarker("reviewing"));
      expect(streamed).toContain(statusMarker("revising"));

      const parsed = parseTurnStream(streamed);
      expect(parsed.finalText).toBe("Her pale, colorless eyes hold yours.");

      const scene = await store.readScene("the-hollow-wick", "scene-0000");
      expect(scene?.turns.at(-1)?.text).toBe(parsed.finalText);
    } finally {
      generation.server.close();
      critic.server.close();
      await setAiConfig(mockBaseUrl);
    }
  });

  it("a mid-stream failure's stream carries no final sentinel — the client's draft fallback is what shows the notice", async () => {
    const mock = await startFailingServer();
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ beginScene: true }), ctxFor("the-hollow-wick"));
      const streamed = await readAll(res);

      expect(streamed).toContain("faltered here");
      expect(streamed).not.toContain(FINAL_SENTINEL);
      expect(parseTurnStream(streamed).finalText).toBeUndefined();
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }
  });

  it("never writes the sentinel into a persisted turn", async () => {
    const mock = await startCoherenceMockServer(["A quiet hallway stretches ahead of you."], "unused");
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "I look down the hallway." }), ctxFor("the-hollow-wick"));
      await readAll(res);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    for (const turn of scene?.turns ?? []) {
      expect(turn.text).not.toContain(FINAL_SENTINEL);
      expect(turn.text).not.toContain("AETHELGARD-STATUS");
    }
  });
});

describe("POST /api/campaigns/[id]/turns — resend after a failed turn", () => {
  it("does not duplicate the player's line when the same message is resent after a turn that produced no GM reply", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });
    // The failed first attempt: the player's line was persisted, then the provider died before
    // any GM turn existed — the exact live incident (valerius scene-0000, where the resent line
    // entered the transcript twice, permanently).
    await store.appendTurn("the-hollow-wick", "scene-0000", {
      role: "player",
      text: "Vael? That supposed to mean something to me?",
      ooc: false,
    });

    const mock = await startCoherenceMockServer(["Caelen shakes his head slowly."], "unused");
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(
        makeRequest({ message: "Vael? That supposed to mean something to me?" }),
        ctxFor("the-hollow-wick")
      );
      expect(res.status).toBe(200);
      await readAll(res);

      // The player's line appears exactly once in the persisted scene, followed by the GM reply.
      const scene = await store.readScene("the-hollow-wick", "scene-0000");
      const playerLines = scene?.turns.filter((t) => t.text === "Vael? That supposed to mean something to me?");
      expect(playerLines).toHaveLength(1);
      expect(scene?.turns.at(-1)?.role).toBe("gm");

      // And the model wasn't shown the line twice either — it appears exactly once in the
      // request (as the tail of history, with no duplicate trailing user message).
      const requestMessages = mock.requestBodies[0].messages;
      const occurrences = requestMessages.filter((m) => m.content === "Vael? That supposed to mean something to me?");
      expect(occurrences).toHaveLength(1);
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }
  });

  it("still appends a genuinely new message that merely follows a player turn... normally impossible, but paranoia is cheap", async () => {
    await store.createScene("the-hollow-wick", { id: "scene-0000", index: 0, title: "Scene 1", startedAt: nowIso() });
    await store.appendTurn("the-hollow-wick", "scene-0000", { role: "player", text: "Hello?", ooc: false });

    const mock = await startCoherenceMockServer(["The dark answers."], "unused");
    try {
      await setAiConfig(mock.baseUrl);
      const res = await POST(makeRequest({ message: "Anyone there?" }), ctxFor("the-hollow-wick"));
      expect(res.status).toBe(200);
      await readAll(res);

      const scene = await store.readScene("the-hollow-wick", "scene-0000");
      const texts = scene?.turns.map((t) => t.text);
      expect(texts).toContain("Hello?");
      expect(texts).toContain("Anyone there?");
    } finally {
      mock.server.close();
      await setAiConfig(mockBaseUrl);
    }
  });
});
