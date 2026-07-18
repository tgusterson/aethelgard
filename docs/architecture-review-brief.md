# Æthelgard — architecture review brief

A solo, prose-driven RPG with an LLM game master and persistent world state. Single-player, runs
locally, hobby scale, cost is a non-issue. The question I want answered is at the bottom, and it is
not rhetorical: **is this architecture sound, or am I solving the wrong problem?**

## What it is

You play by typing what your character does. An LLM narrates back in second person, present tense,
like an interactive novel. It has a dice tool (2d12 vs a difficulty, with four outcome flavours) and
a `end_scene` tool. Background passes read each exchange and maintain structured world state so the
next prompt can be told facts rather than asked to remember them.

~7,400 lines of TypeScript (Next.js, Zod-validated), ~3,900 lines of tests. Data is plain files on
disk — YAML frontmatter + markdown — so a campaign is readable and hand-editable in Obsidian.

## Models

| role | model | why |
|---|---|---|
| generation (narration) | `nvidia/nemotron-3-ultra-550b-a55b:free` via OpenRouter | prose quality, streaming, tool calls |
| extraction / state / drafts | `gemini-3.1-flash-lite` | cheap, JSON mode, runs 2–3× per turn |

OpenAI-compatible chat completions throughout. Nothing is fine-tuned. No embeddings, no vector
store, no RAG — retrieval is a keyword match on entity names against the recent transcript.

## The data model

**Entities** — characters, items, locations, factions, concepts. One markdown file each:
frontmatter (`summary`, `tags`, `locked[]`, `fields{}`, `competences[]`, `pinned`, `isPlayer`) plus
a freeform body. `locked` fields are rendered as verbatim-forever canon and the store drops writes
to them regardless of what the model proposes.

**Scene state** — per scene, in frontmatter: `purpose`, `actors[]` (each with a countable
`presence: present|departed|dead`), `props[]`, `openThreads[]`, `events[]` (append-only beat log),
`previously` (rolling compacted recap of all prior scenes).

**Hidden secrets** — GM-only, never rendered to the narrator. Countdowns with an `effectOnZero`
payload that fires when they hit zero.

**Retractions** — a permanent ledger of "this was generated wrong, never say it again", injected
into every prompt.

**Relationship logs** — per NPC, the running history between them and the player. Last 6 rendered.

## The loop, per player turn

1. `buildContextPayload` assembles the system prompt: campaign premise, style notes, retractions,
   ~3,000 words of narration rules, dice rules, Fear level, full canon for "touched" entities
   (pinned, or name appears in the recent transcript), manifest lines for the rest, the scene's
   `previously`, and the scene state.
2. Stream generation. Tool calls resolve inline and the reply continues.
3. Persist the turn, then fire two background passes: **extraction** (entity updates, new entities,
   relationship notes, contradictions-for-review) and **scene-state** (roster, props, threads,
   events).
4. On `end_scene`: commit the scene, run both passes, then compact — read the whole prior
   transcript + its `previously` + its `events`, rewrite `previously`, and draft the next scene's
   opening state for the human to approve.

**Context sizes, measured live:** a mid-campaign turn is ~10.5k tokens; the largest is ~23.7k
(41k chars of system prompt + a 79-turn scene). Against a 1M window. **Context pressure does not
exist for this app** — that matters, because it means compaction is a choice, not a necessity.

## The core problem

**The GM contradicts things it established itself, minutes earlier, well inside its own context.**
Not a memory problem — the information is right there in the prompt.

Recent examples, all real:

- A camp is drawn as five men, then tallied as six four lines later. The player makes their central
  tactical decision on the wrong number. Nobody notices for two scenes.
- A sniper is established twenty feet up a tree. Four turns later he is "shooting up" at the player,
  who is below him.
- The GM invents a cover identity in narration — *"she drills the name she's given you, Corin"* —
  and one turn later has the companion introduce herself as Corin and use the player's real name in
  front of Imperial guards. The companion is canonically a 300-year-old archmage who just spent a
  paragraph drilling that name. **This one recurred after a fix.**
- Every NPC knows everything about the player, and asks him to explain it anyway.

## What has actually been tried, and what it taught

**A self-contradiction checker (deleted).** Decompose the GM's own output into atomic claims, have
a cheap model find conflicts among them, propose a retraction, human confirms. One session: **13
flags, 12 false positives.** The one true positive was already caught by the player in-fiction and
already repaired by the GM in-fiction before the checker spoke. And the single flag the human
confirmed put the player's *out-of-character complaint* into canon as world-fact. The failure mode:
the claim list had no subject binding, no time index, and no epistemic status — so "Thregar *says*
his staff are non-combatants" and "narration establishes the ambushers are trained" became a
contradiction. Most of what it flagged was characterisation working correctly.

**Structured state instead of detection (current bet).** Don't detect the contradiction — make the
fact unlosable by putting it in state the app owns and renders. This is what scene state is.

**A hierarchy with deliberate loss characteristics:**

| layer | holds | loss |
|---|---|---|
| entity canon | durable facts — who someone is, permanent state | none |
| `previously` | narrative shape of prior scenes | lossy, once per boundary |
| `events` | this scene's beats | none (append-only) |
| history | this scene's turns | none (verbatim) |

`previously` is *allowed* to be lossy only because it isn't where facts live.

**The pattern that emerged, and it is the most useful thing here.** Two classes of fix, and only one
works:

| holds | why |
|---|---|
| the headcount | the **app** counts `present` actors and asserts a number — the model never reasons about it |
| player excluded from roster | the app deletes the entry; there's nothing to obey |
| locked fields | the store drops the write regardless of what's proposed |
| identity matching | string normalisation, no judgment |
| pronoun tripwire | regex + proximity, no judgment |

| drifts | why |
|---|---|
| "never use markdown" | a rule |
| "120–200 words" | a rule |
| "never audit the player's lines" | a rule — and it put a player line into canon |
| "don't invent gear" | a rule (failed twice, two different models) |
| "vary your vocabulary" | a rule |
| "never contradict settled events" | a rule — **the fact was in the prompt, labelled settled, and it was contradicted the next turn** |

**Compute holds. Comply drifts.** Every single time.

## The unsolved problem, stated precisely

**Epistemics.** Canon records what is *true*. It has never recorded who has *heard* it. The
transcript knows who was in the room; canon is a flat set of facts any character can read. So:

- A privacy note was added: "NPCs know a fact from this section only if they learned it on screen."
  The model complied by **inventing off-screen provenance** — "my men found the carcass", "the
  prisoners described him", "the steward asked me this morning" — and recited the player's private
  history anyway. It didn't disobey; it manufactured permission.
- The alias case shows why this may not be solvable with fields. A companion calling the player by
  his real name *alone in a safehouse* is correct. The same words *at a checkpoint* are a
  catastrophe. The difference is who is present and who is a confidant — which is exactly the model
  the app doesn't have.

The honest framing: **the computable set is small.** Counting is arithmetic. Pronouns are a locked
field plus proximity. Identity is string normalisation. But "does this character know this" and "is
this the right name in this room" are not obviously computable without building a knowledge model
per character, which sounds like an infinite regress.

## What I want from you

1. **Is "structured state the app owns, rendered every turn" the right bet** for in-context
   self-contradiction — or is it a treadmill? The evidence cuts both ways: the headcount fix held
   because code does the counting; the settled-events fix failed because it's still a request.
2. **Is there a general mechanism for epistemics** that isn't per-character knowledge modelling?
   Or is "who knows what" simply the wrong thing to automate, and should it be the player's job to
   notice — the way a human table handles it?
3. **Am I fighting the model or the architecture?** One call writes narration, dialogue, and tracks
   state simultaneously. Would splitting the roles (a narrator that can't see private canon; a
   separate pass for dialogue) help, or just fragment the voice?
4. **Is a 41k-character system prompt the actual problem?** It's ~3,000 words of accreted rules,
   most of them scars from a specific failure, most of which don't hold. There is no context
   pressure forcing this. Would a radically smaller prompt plus harder structural enforcement beat
   it?
5. **Bluntly: is this worth continuing?** The prose is genuinely good — that part works. The
   failures are all coherence and epistemics, and the pattern is that every fix either (a) is
   deterministic and holds, or (b) is a prompt and drifts. If the remaining problems are all in
   category (b) and category (b) never works, that's a real answer and I'd rather hear it than keep
   patching. Is there a fundamentally different architecture for "an LLM narrator with a consistent
   world and asymmetric character knowledge" — or is this a known-hard problem where the honest
   answer is to constrain the fiction to what the machinery can hold?

Push back hard. I would rather be told the approach is wrong than get another prompt suggestion.
