import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto flex w-full max-w-[64ch] flex-1 flex-col justify-center px-6 py-16">
      <p className="font-sans text-xs uppercase tracking-wide text-ink-faint">Æthelgard</p>
      <h1 className="mt-1 font-serif text-2xl text-ink">This page doesn&rsquo;t exist</h1>
      <p className="mt-4 text-ink-soft leading-relaxed">
        No campaign or scene lives at this address. It may have been renamed, or never written at all.
      </p>
      <Link href="/" className="mt-10 font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass">
        ← Campaigns
      </Link>
    </main>
  );
}
