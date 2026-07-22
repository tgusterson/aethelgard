# Æthelgard

An LLM game master for solo RPGs / interactive narratives. The idea was borne from trying to use LLM chat windows to run an RPG and running into narrative coherence problems, even with capable frontier models. This project essentially became a testbed for one specific problem: **keeping a
model from contradicting itself over a long session, when the contradicting fact is already sitting
in its own context window.**

You play by typing what your character does; the model narrates back in second person, like an
interactive novel, with a dice tool for resolution based on the [Daggerheart](https://www.daggerheart.com/) tabletop game system.

![Æthelgard chat screen — streamed second-person narration in a quiet, manuscript-style UI](docs/images/screenshot.png)

## The problem

This isn't a context-length problem — a mid-campaign turn runs ~10k tokens against a 1M window, so
the model isn't forgetting anything. It's a self-contradiction problem. Real examples caught in
actual play sessions:

- A camp is narrated as five men, then tallied as six four lines later. The player makes a tactical
  decision on the wrong number, and nobody notices for two scenes.
- A sniper is established twenty feet up a tree. Four turns later he's "shooting up" at the player,
  who is below him.
- A companion is given a cover identity for the player and spends a paragraph drilling it into him —
  then uses his real name in front of guards one turn later. She's canonically a 300-year-old
  archmage. This one recurred _after_ a fix.
- Every NPC in the world knows everything about the player, and asks him to explain it anyway.

The facts were all in the prompt. The model just didn't hold onto them under generation pressure.

## The approach

The first fix attempted was a self-contradiction checker: decompose the GM's own output into atomic
claims, have a cheap model look for conflicts among them. One real session produced **13 flags, 12
false positives** — no subject binding, no time index, no epistemic status, so a character _saying_
something read as a contradiction of the narration. Worse, the one flag a human confirmed took the
player's own out-of-character complaint and wrote it into canon as a world-fact.

The fix that actually held: **stop detecting contradictions and make the fact unlosable instead.**
Move it into typed state the app owns and asserts every turn, so the model is told a fact rather than
asked to remember or reason about one.

The pattern that fell out of this, across a dozen fixes:

| holds                | why                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| headcount            | the app counts `present` actors in scene state and asserts the number — the model never reasons about it |
| locked entity fields | the store drops the write regardless of what the model proposes                                          |
| identity matching    | string normalization, no judgment call                                                                   |
| pronoun consistency  | regex + proximity heuristic, no judgment call                                                            |

| drifts                                | why                                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| "never contradict settled events"     | a prompt rule — the fact was labeled settled in-prompt and contradicted the next turn anyway                                    |
| "don't invent gear"                   | a prompt rule, failed twice, two different models                                                                               |
| "only recite facts learned on-screen" | a prompt rule — the model complied by _inventing_ off-screen provenance ("my men found the carcass") rather than staying silent |

**Compute holds. Comply drifts.** Every fix that survived contact with real play was one where code
made a fact true, not one where a rule asked the model to behave.

## Architecture

```
per player turn:
  1. buildContextPayload — system prompt assembled from campaign premise, an active retraction
     ledger, full canon for "touched" entities (pinned, or named in recent transcript), manifest
     lines for everything else, the scene's rolling "previously", and current scene state
  2. stream generation — tool calls (dice, end_scene) resolve inline
  3. persist the turn, then fire two background passes:
       - extraction: entity updates, new entities, relationship notes, self-reported contradictions
       - scene-state: roster (with presence: present/departed/dead), props, open threads, events
  4. a deterministic coherence gate runs post-generation against typed state — headcount inflation,
     non-present speakers, pronoun reintroduction, the alias tripwire — before a reply is committed
  5. on end_scene: compact — rewrite "previously" from the full prior transcript + its own recap +
     its event log, then draft the next scene's opening state for human approval
```

**Data model** — campaigns are plain files on disk (YAML frontmatter + markdown), readable and
hand-editable, no database. Entities carry a `locked[]` list of fields that render as
verbatim-forever canon; the store enforces this at the write layer, not as a prompted convention.
Hidden GM-only secrets (countdowns, clue ledgers) are never sent to the narration model at all.

## What the coherence gate actually checks

Four deterministic checks run against every draft reply before it's shown to the player, each
scoped to one specific, observed failure — not a general contradiction detector (see above for why
that failed):

- **Headcount inflation** — the app counts `present` roster actors and caps any number mentioned
  in the reply at that count. Under-counting isn't flagged (prose legitimately narrows focus to
  part of a crowd); only a number that exceeds what's actually in the scene trips it.
- **Non-present speaker** — an actor marked `departed` or `dead` can still be mentioned (a corpse
  is evidence, a departed character can return) but can't be given a quoted line. Shape-based, not
  proximity-based: it requires a real attribution tag (name *and* speech verb, adjacent, near a
  quote), so a dead character merely mentioned inside someone else's dialogue never trips it.
- **Alias tripwire** — if the player has an active alias, their real name spoken *in narration* is
  fine, but real name inside quoted dialogue in front of anyone who isn't an established confidant
  is a leak. Caught live: a companion drilled a cover identity into the player for a paragraph,
  then used his real name in front of guards one turn later.
- **Pronoun reintroduction** — catches the model re-describing a walk-on character from genre
  priors instead of what was actually established (a gate guard set up as "the human" — implicitly
  male in context — later re-introduced as "a woman, weather-lined" in the same appositive-noun
  shape). Deliberately narrow: one exact re-description pattern, not general coreference.

All four are regex/string-normalization over typed state the app already owns — no model call, no
judgment, microseconds per turn.

**The critic** is the fifth check and the only one that involves judgment: when a strong model is
configured for it, it re-reads everything the narrator's own prompt contained — briefing, full
transcript, tool results — plus the draft, and looks for contradictions no regex can reach (a
changed eye color, a door walked through then described as bolted, a stranger using a cover name
invented after they'd last met). It's held to a grounding rule: it may only report a contradiction
it can quote verbatim on both sides, or it isn't allowed to report it at all. It never writes to
canon — a false positive costs one retried reply, which is the direct fix for the deleted checker's
worst failure (a false positive that got promoted straight to world-fact by a human reviewer).

**On any violation** (deterministic or critic), one targeted regeneration runs — instructed to
change only what's flagged and leave everything else verbatim, never "rewrite from scratch" (an
earlier version of this prompt caused the retry to silently drop an established plot beat while
fixing an unrelated violation). The turn is never blocked: if the retry still has issues, it's
persisted anyway and flagged into an audit log for human review, because a held-up turn is worse
than an imperfect one.

## Campaign generation

Starting a campaign from a one-line pitch is itself an LLM-assisted, human-reviewed step, not
freeform generation: a draft pass proposes a description, style notes, and a first batch of
entities against the same Zod schemas everything else in the app uses, and a scene-draft pass does
the same for a scene's opening state (roster, props, open threads). Both land in a review screen —
nothing is committed to campaign files until a human approves it.

## Stack

Next.js 16 / React 19 / TypeScript, Zod-validated schemas throughout, file-backed storage (no DB),
OpenAI-compatible chat completions against any provider. 370 tests (vitest) across the engine, store,
and API layers.

## Status

Playable end-to-end: streaming generation, background extraction, scene-state tracking, a
deterministic coherence gate, and scene-boundary compaction all run live. Self-hosted, single-user,
no auth — meant to run on a home machine.

## Running it

```bash
npm install
npm run dev          # dev server
npm run test          # vitest, once
npm run test:watch     # vitest, watch mode
npm run lint             # eslint
```

Configure an OpenAI-compatible provider (base URL, key, model) from `/settings` in the running app —
stored in `config/ai.json`, gitignored.

## Importing a campaign

No LLM involved in import — it validates hand-authored markdown frontmatter against the schema and
copies it in. See `scripts/templates/` for the expected shape (`campaign.md`, `character.md`), and
`scripts/templates/sample-campaign/` for a worked example.

```bash
npm run import -- my-campaign path/to/my/markdown-files/
```

## Data layout

```
campaigns/<campaign-id>/
  campaign.yaml
  entities/<id>.md        # YAML frontmatter + markdown body
  scenes/<n>-<slug>.md     # ## GM / ## Player transcript
  state/
    retractions.yaml
    fear.yaml
    rolls.jsonl
    hidden/<entity-id>.yaml       # GM-only secrets, countdowns, clue ledger
    relationships/<entity-id>.yaml
```

`campaigns/` is gitignored — campaign content is player-specific and not part of this repo.
