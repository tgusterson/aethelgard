import Link from "next/link";
import { listCampaigns } from "@/lib/store";

// Campaign folders change on disk outside the Next.js build (import CLI, hand edits, live
// play) — this must read fresh on every request, never a build-time static snapshot.
export const dynamic = "force-dynamic";

export default async function Home() {
  const campaigns = await listCampaigns();

  return (
    <main className="mx-auto flex w-full max-w-[64ch] flex-1 flex-col justify-start px-6 py-16 sm:justify-center">
      <p className="font-sans text-xs uppercase tracking-wide text-ink-faint">Æthelgard</p>
      <h1 className="mt-1 font-serif text-2xl text-ink">
        {campaigns.length === 0 ? "No campaigns yet" : "Campaigns"}
      </h1>

      {campaigns.length === 0 ? (
        <p className="mt-4 text-ink-soft leading-relaxed">
          Import a campaign with <code className="font-sans text-sm">npm run import</code>, or configure a
          provider in{" "}
          <Link href="/settings" className="text-brass hover:underline">
            Settings
          </Link>
          .
        </p>
      ) : (
        <ul className="mt-6 flex flex-col gap-3">
          {campaigns.map((c) => (
            <li key={c.id}>
              <Link href={`/campaign/${c.id}`} className="group">
                <span className="font-serif text-lg text-ink group-hover:text-brass">{c.name}</span>
                <p className="font-sans text-sm text-ink-soft">{c.description || "no description"}</p>
              </Link>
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
