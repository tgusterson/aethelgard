import type { Campaign, Scene } from "@/lib/schema";
import { listScenes, readScene } from "@/lib/store";

/** A clean, LLM- and human-readable rendering of one scene — no frontmatter, no ids, just the
 *  played transcript. This is deliberately the same "GM: / Player:" convention used internally
 *  for extraction prompts, since it's already proven to read unambiguously. */
export function formatSceneTranscript(scene: Scene): string {
  const heading = `## Scene ${scene.meta.index + 1}: ${scene.meta.title}`;
  const body = scene.turns.map((t) => `${t.role === "gm" ? "GM" : "Player"}: ${t.text.trim()}`).join("\n\n");
  return body ? `${heading}\n\n${body}` : `${heading}\n\n(no turns played yet)`;
}

function transcriptHeader(campaign: Campaign): string {
  const lines = [`# ${campaign.name} — Transcript`];
  if (campaign.description) lines.push("", campaign.description);
  return lines.join("\n");
}

/** Single-scene download: just that scene's own heading and turns, no campaign-level framing. */
export function buildSceneTranscriptDocument(campaign: Campaign, scene: Scene): string {
  return `${transcriptHeader(campaign)}\n\n${formatSceneTranscript(scene)}\n`;
}

/** Full-campaign download: every scene in play order, concatenated under one document. */
export async function buildCampaignTranscriptDocument(campaignId: string, campaign: Campaign): Promise<string> {
  const metas = await listScenes(campaignId);
  const scenes = (await Promise.all(metas.map((m) => readScene(campaignId, m.id)))).filter(
    (s): s is Scene => Boolean(s)
  );
  const body = scenes.map(formatSceneTranscript).join("\n\n---\n\n");
  return `${transcriptHeader(campaign)}\n\n${body || "(no scenes yet)"}\n`;
}

/** A filesystem-safe filename stem shared by both download routes. */
export function transcriptFilenameStem(campaignName: string): string {
  return (
    campaignName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") || "campaign"
  );
}
