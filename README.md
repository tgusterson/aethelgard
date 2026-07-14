# Æthelgard

A persistent-memory RPG engine: world state lives in plain files on disk, not in the model's
context window. The chat is a draft; the files are the record.

Self-hosted, single-user, no auth — meant to run on a home machine and be reached over Tailscale.

## Status

Phase 1 (data model + file layer) is done: campaign/entity schemas, field-level locked-content
enforcement, hidden GM-only secrets with countdowns and a clue ledger, retractions, relationship
logs, Fear state, the roll log, and a markdown import path for bootstrapping campaigns — all with
no LLM involved yet. The chat surface itself (Gemini streaming generation, retrieval, background
extraction) is Phase 2 onward.

## Scripts

```bash
npm run dev          # start the dev server
npm run build         # production build
npm run start          # run a production build
npm run lint            # eslint
npm run test              # run the test suite once (vitest)
npm run test:watch         # vitest in watch mode
npm run import -- <campaign-id> <file-or-dir...> [--name "Campaign Name"]
```

## Importing a campaign

No LLM is involved in import — it validates hand-authored markdown frontmatter against the schema
and copies it in. See `scripts/templates/` for the expected shape (`campaign.md`, `character.md`),
and `scripts/templates/sample-campaign/` for a worked example already imported into
`campaigns/example-hollow-wick` — safe to delete once you're ready to start your own campaign.

```bash
npm run import -- my-campaign path/to/my/markdown-files/
```

## Data layout

```
campaigns/<campaign-id>/
  campaign.yaml
  entities/<id>.md        # YAML frontmatter + markdown body — legible in Obsidian, no plugin needed
  scenes/<n>-<slug>.md     # ## GM / ## Player transcript
  state/
    retractions.yaml
    fear.yaml
    rolls.jsonl
    hidden/<entity-id>.yaml       # GM-only secrets, countdowns, clue ledger — never player-visible
    relationships/<entity-id>.yaml
```

`config/ai.json` (gitignored) holds the AI provider settings — edit them from `/settings` in the
running app rather than by hand.
