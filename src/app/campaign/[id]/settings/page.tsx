import { notFound } from "next/navigation";
import { readCampaign } from "@/lib/store";
import { SettingsView } from "./settings-view";

// Campaign settings change on disk outside the build (this UI, hand edits) — always read fresh.
export const dynamic = "force-dynamic";

export default async function SettingsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const campaign = await readCampaign(id);
  if (!campaign) notFound();

  return (
    <SettingsView
      campaignId={campaign.id}
      name={campaign.name}
      description={campaign.description}
      styleNotes={campaign.styleNotes}
      immersiveModeDefault={campaign.immersiveModeDefault}
    />
  );
}
