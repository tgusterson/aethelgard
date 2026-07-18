import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nowIso } from "@/lib/schema";
import { parseTurnStream } from "@/lib/engine/stream-protocol";
import type * as StoreModule from "@/lib/store";
import type { POST as PostType } from "./route";

let store: typeof StoreModule;
let POST: typeof PostType;
let mockServer: Server;
let requestBodies: Record<string, unknown>[];
let campaignsRoot: string;
let configRoot: string;

type MockStyle = "openai" | "gemini";

/**
 * Round 1: narrates a bit, then calls roll_duality via streamed tool_call deltas.
 * Round 2 (once the request includes a tool-result message): narrates the outcome.
 *
 * `style: "gemini"` reproduces what Gemini's real OpenAI-compat endpoint actually sends,
 * confirmed live: the tool call arrives as a single complete delta with no `index` field, and
 * `finish_reason` is "stop" even though a tool was called — not the "tool_calls" OpenAI itself
 * reports. The route must handle both.
 */
function startToolCallingMockServer(style: MockStyle): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          messages?: { role: string }[];
        };
        requestBodies.push(parsedBody);
        const hasToolResult = (parsedBody.messages ?? []).some((m) => m.role === "tool");

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const send = (delta: Record<string, unknown>, finishReason: string | null = null) => {
          const chunk = {
            id: "mock",
            object: "chat.completion.chunk",
            created: 0,
            model: "mock-model",
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        };

        if (!hasToolResult) {
          send({ role: "assistant", content: "You reach for the ledge. " });
          if (style === "openai") {
            send({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "roll_duality", arguments: "" } }] });
            send({ tool_calls: [{ index: 0, function: { arguments: '{"action":"climb the crumbling wall",' } }] });
            send({ tool_calls: [{ index: 0, function: { arguments: '"difficulty":10,"lane":"in-lane"}' } }] });
            send({}, "tool_calls");
          } else {
            send(
              {
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "roll_duality",
                      arguments: '{"action":"climb the crumbling wall","difficulty":10,"lane":"in-lane"}',
                    },
                  },
                ],
              },
              null
            );
            send({}, "stop");
          }
        } else {
          send({ content: "Your fingers find purchase and you haul yourself up, scraped but sure." });
          send({}, "stop");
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
  campaignsRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-tools-route-campaigns-"));
  configRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-tools-route-config-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = campaignsRoot;
  process.env.AETHELGARD_CONFIG_ROOT = configRoot;

  store = await import("@/lib/store");
  ({ POST } = await import("./route"));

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

afterEach(async () => {
  mockServer?.close();
  await rm(path.join(campaignsRoot, "the-hollow-wick", "scenes"), { recursive: true, force: true });
  await rm(path.join(campaignsRoot, "the-hollow-wick", "state"), { recursive: true, force: true });
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  delete process.env.AETHELGARD_CONFIG_ROOT;
  await rm(campaignsRoot, { recursive: true, force: true });
  await rm(configRoot, { recursive: true, force: true });
});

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

describe.each([["openai" as const], ["gemini" as const]])("POST /api/campaigns/[id]/turns — tool calling (%s style)", (style) => {
  it("executes a real dice roll mid-stream, logs it, and lets the model narrate the outcome", async () => {
    requestBodies = [];
    const mock = await startToolCallingMockServer(style);
    mockServer = mock.server;
    await mkdir(configRoot, { recursive: true });
    await writeFile(
      path.join(configRoot, "ai.json"),
      JSON.stringify({
        generation: { baseUrl: mock.baseUrl, apiKey: "test-key", model: "mock-model" },
        cacheEnabled: false,
      })
    );

    const request = new Request("http://localhost/api/campaigns/the-hollow-wick/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "I try to climb the crumbling wall." }),
    });

    const res = await POST(request, ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);

    // Buffered turn delivery (see stream-protocol.ts): draft tokens still stream for liveness
    // (including across the tool-call round trip), but the reply is the text after the final
    // sentinel — same content here since nothing violated the gate, just wrapped in the new protocol.
    const streamed = await readAll(res);
    expect(parseTurnStream(streamed).finalText).toBe(
      "You reach for the ledge. Your fingers find purchase and you haul yourself up, scraped but sure."
    );

    // Two round-trips: the initial call that produced the tool call, and the follow-up with the result.
    expect(requestBodies).toHaveLength(2);
    const secondCallMessages = requestBodies[1].messages as { role: string; content?: string }[];
    const toolMessage = secondCallMessages.find((m) => m.role === "tool");
    expect(toolMessage).toBeDefined();
    const toolResult = JSON.parse(toolMessage!.content!);
    expect(toolResult.modifier).toBe(2); // in-lane
    expect(["success-with-hope", "success-with-fear", "failure-with-hope", "failure-with-fear", "critical-success"]).toContain(
      toolResult.outcome
    );

    const rolls = await store.listRolls("the-hollow-wick");
    expect(rolls).toHaveLength(1);
    expect(rolls[0]).toMatchObject({ action: "climb the crumbling wall", difficulty: 10, lane: "in-lane", modifier: 2 });

    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns.at(-1)).toEqual({
      role: "gm",
      text: "You reach for the ledge. Your fingers find purchase and you haul yourself up, scraped but sure.",
      ooc: false,
    });
  });
});

/**
 * Regression test for a real failure hit live: round 1 (the tool call) succeeds, but round 2
 * (asking the model to narrate the roll's outcome) fails upstream — e.g. a rate limit. Before
 * the fix, this left the player staring at nothing: no GM turn persisted, no error shown,
 * despite a real dice roll having already happened.
 */
function startRoundTwoFailingMockServer(): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          messages?: { role: string }[];
        };
        const hasToolResult = (parsedBody.messages ?? []).some((m) => m.role === "tool");

        if (!hasToolResult) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          const send = (delta: Record<string, unknown>, finishReason: string | null = null) => {
            const chunk = {
              id: "mock",
              object: "chat.completion.chunk",
              created: 0,
              model: "mock-model",
              choices: [{ index: 0, delta, finish_reason: finishReason }],
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          };
          send({
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "roll_duality", arguments: '{"action":"force the door","difficulty":10,"lane":"adjacent"}' },
              },
            ],
          });
          send({}, "stop");
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          // Simulate a rate limit / upstream failure on the follow-up request.
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "rate limited" } }));
        }
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1/` });
    });
  });
}

describe("POST /api/campaigns/[id]/turns — tool call succeeds, follow-up narration fails", () => {
  it("still persists the player turn and a GM turn with a visible failure notice, not silence", async () => {
    const mock = await startRoundTwoFailingMockServer();
    mockServer = mock.server;
    await mkdir(configRoot, { recursive: true });
    await writeFile(
      path.join(configRoot, "ai.json"),
      JSON.stringify({
        generation: { baseUrl: mock.baseUrl, apiKey: "test-key", model: "mock-model" },
        cacheEnabled: false,
      })
    );

    const request = new Request("http://localhost/api/campaigns/the-hollow-wick/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "I try to force the door." }),
    });

    const res = await POST(request, ctxFor("the-hollow-wick"));
    expect(res.status).toBe(200);

    const streamed = await readAll(res);
    expect(streamed.length).toBeGreaterThan(0); // the player sees *something*, not a blank stream
    expect(streamed).toMatch(/faltered|try.*again/i);

    // The roll still happened and is still on the record, even though narration failed.
    const rolls = await store.listRolls("the-hollow-wick");
    expect(rolls).toHaveLength(1);

    // And the scene isn't left with an orphaned player turn and no reply.
    const scene = await store.readScene("the-hollow-wick", "scene-0000");
    expect(scene?.turns).toHaveLength(2);
    expect(scene?.turns[0].role).toBe("player");
    expect(scene?.turns[1].role).toBe("gm");
    expect(scene?.turns[1].text.length).toBeGreaterThan(0);
  });
});
