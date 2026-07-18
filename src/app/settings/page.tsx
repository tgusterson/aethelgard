"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

interface ProviderFormState {
  baseUrl: string;
  apiKey: string;
  model: string;
}

const EMPTY_PROVIDER: ProviderFormState = { baseUrl: "", apiKey: "", model: "" };
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";

type Status = { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "error"; message: string };

export default function SettingsPage() {
  const [generation, setGeneration] = useState<ProviderFormState>(EMPTY_PROVIDER);
  const [useSeparateExtraction, setUseSeparateExtraction] = useState(false);
  const [extraction, setExtraction] = useState<ProviderFormState>(EMPTY_PROVIDER);
  const [useCritic, setUseCritic] = useState(false);
  const [critic, setCritic] = useState<ProviderFormState>(EMPTY_PROVIDER);
  const [cacheEnabled, setCacheEnabled] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/settings/ai")
      .then((res) => res.json())
      .then(
        (data: {
          config: null | {
            generation: ProviderFormState;
            extraction?: ProviderFormState;
            critic?: ProviderFormState;
            cacheEnabled: boolean;
          };
        }) => {
          if (data.config) {
            setGeneration(data.config.generation);
            if (data.config.extraction) {
              setUseSeparateExtraction(true);
              setExtraction(data.config.extraction);
            }
            if (data.config.critic) {
              setUseCritic(true);
              setCritic(data.config.critic);
            }
            setCacheEnabled(data.config.cacheEnabled);
          }
          setLoaded(true);
        }
      )
      .catch(() => setLoaded(true));
  }, []);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setStatus({ kind: "saving" });
    const body = {
      generation,
      extraction: useSeparateExtraction ? extraction : undefined,
      critic: useCritic ? critic : undefined,
      cacheEnabled,
    };
    const res = await fetch("/api/settings/ai", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      setStatus({ kind: "saved" });
    } else {
      const data = await res.json().catch(() => ({}));
      setStatus({ kind: "error", message: data.error ? "Check the fields below." : "Save failed." });
    }
  }

  if (!loaded) return null;

  return (
    <main className="mx-auto w-full max-w-[64ch] px-6 py-16">
      <Link href="/" className="font-sans text-xs uppercase tracking-wide text-ink-faint hover:text-brass">
        ← Æthelgard
      </Link>
      <p className="mt-3 font-sans text-xs uppercase tracking-wide text-ink-faint">Settings</p>
      <h1 className="mt-1 font-serif text-2xl [font-variant:small-caps] text-ink">AI Provider</h1>
      <p className="mt-3 text-ink-soft leading-relaxed">
        Any OpenAI-compatible endpoint works here — Gemini&rsquo;s compatibility layer, OpenAI itself, or a local
        server. Switching providers later is just editing these fields again.
      </p>

      <form onSubmit={handleSave} className="mt-10 flex flex-col gap-10">
        <fieldset className="flex min-w-0 flex-col gap-4">
          <legend className="font-serif [font-variant:small-caps] text-lg text-ink">Generation</legend>
          <Field label="Base URL" hint={`e.g. ${GEMINI_BASE_URL}`}>
            <input
              type="text"
              required
              value={generation.baseUrl}
              onChange={(e) => setGeneration({ ...generation, baseUrl: e.target.value })}
              className={inputClass}
            />
          </Field>
          <Field label="API key">
            <input
              type="password"
              required
              value={generation.apiKey}
              onChange={(e) => setGeneration({ ...generation, apiKey: e.target.value })}
              className={inputClass}
            />
          </Field>
          <Field label="Model" hint="e.g. gemini-flash-latest">
            <input
              type="text"
              required
              value={generation.model}
              onChange={(e) => setGeneration({ ...generation, model: e.target.value })}
              className={inputClass}
            />
          </Field>
        </fieldset>

        <label className="flex items-center gap-2 font-sans text-sm text-ink-soft">
          <input
            type="checkbox"
            checked={useSeparateExtraction}
            onChange={(e) => setUseSeparateExtraction(e.target.checked)}
            className="h-4 w-4 accent-accent"
          />
          Use a different provider for background extraction
        </label>

        {useSeparateExtraction && (
          <fieldset className="flex min-w-0 flex-col gap-4">
            <legend className="font-serif [font-variant:small-caps] text-lg text-ink">Extraction</legend>
            <Field label="Base URL">
              <input
                type="text"
                value={extraction.baseUrl}
                onChange={(e) => setExtraction({ ...extraction, baseUrl: e.target.value })}
                className={inputClass}
              />
            </Field>
            <Field label="API key">
              <input
                type="password"
                value={extraction.apiKey}
                onChange={(e) => setExtraction({ ...extraction, apiKey: e.target.value })}
                className={inputClass}
              />
            </Field>
            <Field label="Model" hint="e.g. gemini-flash-lite-latest">
              <input
                type="text"
                value={extraction.model}
                onChange={(e) => setExtraction({ ...extraction, model: e.target.value })}
                className={inputClass}
              />
            </Field>
          </fieldset>
        )}

        <label className="flex items-center gap-2 font-sans text-sm text-ink-soft">
          <input
            type="checkbox"
            checked={useCritic}
            onChange={(e) => setUseCritic(e.target.checked)}
            className="h-4 w-4 accent-accent"
          />
          Enable the continuity critic
        </label>

        {useCritic && (
          <fieldset className="flex min-w-0 flex-col gap-4">
            <legend className="font-serif [font-variant:small-caps] text-lg text-ink">Critic</legend>
            <p className="font-sans text-xs leading-relaxed text-ink-faint">
              Reviews every reply against the full scene for contradictions before it&rsquo;s committed, and
              triggers one rewrite when it finds any. Point this at the strongest model you have access to —
              a weak critic rejects good replies, which is worse than no critic at all.
            </p>
            <Field label="Base URL">
              <input
                type="text"
                value={critic.baseUrl}
                onChange={(e) => setCritic({ ...critic, baseUrl: e.target.value })}
                className={inputClass}
              />
            </Field>
            <Field label="API key">
              <input
                type="password"
                value={critic.apiKey}
                onChange={(e) => setCritic({ ...critic, apiKey: e.target.value })}
                className={inputClass}
              />
            </Field>
            <Field label="Model" hint="the strongest model available, not necessarily the narrator's">
              <input
                type="text"
                value={critic.model}
                onChange={(e) => setCritic({ ...critic, model: e.target.value })}
                className={inputClass}
              />
            </Field>
          </fieldset>
        )}

        <label className="flex items-center gap-2 font-sans text-sm text-ink-soft">
          <input
            type="checkbox"
            checked={cacheEnabled}
            onChange={(e) => setCacheEnabled(e.target.checked)}
            className="h-4 w-4 accent-accent"
          />
          Enable Gemini context caching (no-ops on other providers)
        </label>

        <div className="flex items-center gap-4">
          <button
            type="submit"
            disabled={status.kind === "saving"}
            className="border border-line px-5 py-2 font-sans text-xs uppercase tracking-wide text-ink hover:border-brass hover:text-brass transition-colors"
          >
            {status.kind === "saving" ? "Saving…" : "Save"}
          </button>
          {status.kind === "saved" && <span className="font-sans text-xs text-brass">Saved.</span>}
          {status.kind === "error" && <span className="font-sans text-xs text-accent">{status.message}</span>}
        </div>
      </form>
    </main>
  );
}

const inputClass =
  "w-full border-b border-line bg-transparent py-1.5 font-sans text-sm text-ink focus:outline-none focus:border-brass";

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="font-sans text-xs uppercase tracking-wide text-ink-faint">{label}</span>
      {children}
      {hint && <span className="font-sans text-xs text-ink-faint">{hint}</span>}
    </label>
  );
}
