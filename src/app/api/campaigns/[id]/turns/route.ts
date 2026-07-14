import { createClient } from "@/lib/ai/client";
import { buildContextPayload, getOrCreateActiveScene, runExtraction } from "@/lib/engine";
import { appendTurn, readCampaign, readOrSeedAiConfig } from "@/lib/store";

export async function POST(request: Request, ctx: RouteContext<"/api/campaigns/[id]/turns">) {
  const { id: campaignId } = await ctx.params;

  const campaign = await readCampaign(campaignId);
  if (!campaign) {
    return Response.json({ error: `Unknown campaign "${campaignId}"` }, { status: 404 });
  }

  const body = await request.json().catch(() => null);
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) {
    return Response.json({ error: "message is required" }, { status: 400 });
  }

  const aiConfig = await readOrSeedAiConfig();
  if (!aiConfig) {
    return Response.json({ error: "AI provider not configured — visit /settings first." }, { status: 400 });
  }

  const scene = await getOrCreateActiveScene(campaignId, campaign);
  await appendTurn(campaignId, scene.meta.id, { role: "player", text: message });

  const { systemPrompt, history } = await buildContextPayload(campaignId, campaign);
  const client = createClient(aiConfig.generation);

  // Everything in this try block runs before any response is sent, so a failure here can
  // still return a proper error status. Once the stream below starts, the HTTP status is
  // committed — mid-stream failures are handled by the inner try/catch instead.
  try {
    const upstream = await client.chat.completions.create({
      model: aiConfig.generation.model,
      stream: true,
      messages: [{ role: "system", content: systemPrompt }, ...history, { role: "user", content: message }],
    });

    const encoder = new TextEncoder();
    let full = "";

    // Persistence happens server-side inside this stream, decoupled from whether the client
    // is still reading — the scene file is the record even if the browser tab closes mid-turn.
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const chunk of upstream) {
            const delta = chunk.choices[0]?.delta?.content ?? "";
            if (delta) {
              full += delta;
              controller.enqueue(encoder.encode(delta));
            }
          }
        } catch (err) {
          console.error("Streaming generation failed mid-stream:", err);
        } finally {
          if (full.trim()) {
            try {
              await appendTurn(campaignId, scene.meta.id, { role: "gm", text: full.trim() });
              // Fire-and-forget: never awaited, never blocks the response or the player's next
              // action. Runs on the Node event loop after this request has already finished —
              // fine for a self-hosted long-running process, not a serverless function.
              runExtraction(campaignId, scene.meta.id, aiConfig).catch((err) => {
                console.error("Background extraction failed:", err);
              });
            } catch (err) {
              console.error("Failed to persist GM turn:", err);
            }
          }
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return Response.json(
      { error: `Generation request failed: ${err instanceof Error ? err.message : String(err)}` },
      { status: 502 }
    );
  }
}
