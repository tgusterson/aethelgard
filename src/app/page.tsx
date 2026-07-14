import Link from "next/link";
import { listCampaigns } from "@/lib/store";

export default async function Home() {
  const campaigns = await listCampaigns();

  return (
    <main className="mx-auto flex w-full max-w-[64ch] flex-1 flex-col justify-center px-6 py-16">
      <p className="font-sans text-xs uppercase tracking-wide text-ink-faint">Æthelgard</p>
      <h1 className="mt-1 font-serif text-2xl text-ink">
        {campaigns.length === 0 ? "No campaigns yet" : "Campaigns"}
      </h1>

      {campaigns.length === 0 ? (
        <p className="mt-4 text-ink-soft leading-relaxed">
          The data model and file layer are wired up, but the chat surface itself is Phase 2. For now,
          import a campaign with <code className="font-sans text-sm">npm run import</code>, or configure
          a provider in{" "}
          <Link href="/settings" className="text-brass hover:underline">
            Settings
          </Link>
          .
        </p>
      ) : (
        <ul className="mt-6 flex flex-col gap-2">
          {campaigns.map((c) => (
            <li key={c.id} className="font-sans text-sm text-ink-soft">
              <span className="text-ink">{c.name}</span> — {c.description || "no description"}
            </li>
          ))}
        </ul>
      )}

      <Link href="/settings" className="mt-10 font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass">
        Settings →
      </Link>
    </main>
  );
}
