import { notFound } from "next/navigation";
import { readCampaign } from "@/lib/store";
import { EntitiesView } from "./entities-view";

// Entity files change on disk outside the build (this UI, hand edits, extraction) — always
// read fresh, never prerender.
export const dynamic = "force-dynamic";

export default async function EntitiesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const campaign = await readCampaign(id);
  if (!campaign) notFound();

  return <EntitiesView campaignId={campaign.id} campaignName={campaign.name} />;
}
