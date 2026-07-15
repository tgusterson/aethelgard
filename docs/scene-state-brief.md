# Scene state — implementation brief

> **Before writing any code:** this repo's Next.js has breaking changes from what you may know.
> Read the relevant guide in `node_modules/next/dist/docs/` first. See `AGENTS.md`.

## Why

A scene in this app is currently a title and an array of strings:

```ts
export const sceneSchema = z.object({
  meta: sceneMetaSchema,        // id, index, title, startedAt, committedAt, extraction
  turns: z.array(turnSchema),   // { role, text }
});
```

There is no scene state — no roster, no positions, no open threads. Entities are long-term state
and they work. But a scene's *situation* exists only as prose in a context window, and the model
is asked to re-derive it from its own prose every turn.

It doesn't. Evidence from `campaigns/the-long-silence/scenes/0000-scene-1.md`:

- **Line 142** establishes five men: "Three figures sit around the fire. Two stand by the wagon."
- **Line 164** narrates them settling down and applies a *binary* construction to a set of three:
  "He kicks a seated man's boot... **The other** seated man pulls his cloak tight." Three seated,
  two narrated. The third is dropped in the sentence meant to place him.
- **Line 168** rebuilds a tally from the phantom: "Three sleeping. Two waking. One watching." Six,
  from five bodies.
- **Line 180** the player commits to their central tactical decision on that number: *"Six men. Too
  many to take… probably. I'll wait a bit longer."* The GM never corrects it.
- **Line 256** announces "A sixth man" in the tree as a reveal — but the tally already reached six,
  so he is the seventh.
- **Line 260** puts the tree-watcher "twenty feet up a massive pine." **Line 300** puts the player
  "*behind* the tree-watcher's tree" (distance ≈ 0). **Line 358** says "From twenty paces."
  **Line 422** says "he's shooting ***up*** at a moving target" — he is twenty feet up a tree.
- The pendant motif fires **seventeen times** (lines 22, 120, 158, 290, 336, 402, 436, 466, 502,
  522, 530, 562, 586, 612, 644, 668, 686), escalating throughout, and never resolves. The player
  eventually says so out loud at line 568.

None of this is "the GM contradicts itself by implication." All of it is **unmodeled state**.

A previous attempt (`engine/consistency.ts`, now disabled) tried to catch this with an LLM pass
that read the prose afterward and asked "does this contradict itself?" It produced 13 flags in one
session: 12 false positives, 1 catch, and one confirmed flag that corrupted the retraction ledger.
You cannot recover state from prose after the fact if you never had it. The fix is to have it.

## The principle

Split state into two categories:

1. **State the app owns and tells the model.** Deterministic, maintained by code, rendered into
   every prompt. The model reads it; it does not remember it.
2. **State the model re-derives from its own prose.** Unbounded, drifts, produces the failures above.

Everything that broke is in category 2. This work moves the load-bearing parts into category 1.

Corollary, and the reason the last attempt failed: **all out-of-fiction interaction happens at scene
boundaries. Never during a scene.** The scene boundary is a real moment that this design creates —
use it as the single place for review, drafting, and confirmation.

## Non-goals — read this before you start

This project has a history of over-building. The following are explicitly out of scope:

- **No grid, hex map, or coordinates.** `where` is coarse prose ("twenty feet up a pine, twenty
  paces south-west"). The goal is to stop the GM losing track of who is above/behind whom, not to
  simulate a battlefield.
- **No new LLM judgment pass.** Nothing in this work asks a model for an opinion. Extraction reads
  *what just happened* (comprehension, which it already does successfully). It never evaluates
  whether prose is coherent.
- **No auto-applied canon changes.** Existing rule stands.
- **No token-budget monitor / "context is getting large" prompt.** A hard scene runs ~8k tokens
  against a window orders of magnitude larger. This is not a real constraint, and a boundary forced
  by token count cuts mid-beat — the opposite of what a boundary is for.
- **No mid-scene interruption of the player, for any reason.**
- **Do not build a scene-state-vs-prose consistency check.** State makes that check trivial and
  deterministic later. Resist it for now; ship the state first.

## What to drop

| Path | Action |
|---|---|
| `src/lib/engine/consistency.ts` | Delete |
| `src/lib/engine/consistency.test.ts` | Delete |
| `src/lib/schema/consistency.ts` | Delete (`consistencyClaimSchema` is already dead code — never imported) |
| `src/lib/schema/audit-flag.ts` | Remove `selfContradictionFlagSchema` and its arm of the discriminated union |
| `src/lib/schema/index.ts` | Remove the consistency re-exports |
| `src/lib/store/audit-flag-store.ts` | Remove the `self-contradiction` case in `retractionFromFlag` |
| `src/app/campaign/[id]/session-log-panel.tsx` | Remove the `self-contradiction` branches (the ternaries around lines 129–155) |
| `src/app/api/campaigns/[id]/turns/route.ts` | Remove the commented-out `runConsistencyCheck` block (lines ~246–257) |
| `src/app/campaign/[id]/chat-view.tsx` | Delete the open-flag badge (lines ~329–331) — flags accumulate silently and surface at the scene boundary |
| `campaigns/the-long-silence/state/retractions.yaml` | Hand-remove `retraction-1784088886734-z3088w`. Its `canonicalText` is a player's out-of-character line ("Muzzle flash? It's a crossbow not a gun.") and it is currently injected into every prompt as world-fact |

Keep `pronoun-mismatch` and `canon-contradiction`. Both are grounded and behave.

## What to add

### 1. Scene state schema — `src/lib/schema/scene.ts`

```ts
/**
 * One actor present in the scene right now. `where` is coarse prose, never coordinates — this
 * exists to stop the GM losing track of who is above/behind/across from whom, not to build a
 * tactical grid.
 */
export const sceneActorSchema = z.object({
  /** Set when the actor is tracked in canon; omitted for incidental ones. */
  entityId: idSchema.optional(),
  /** The name narration actually uses — "the watchman", "Joren", "the tree-watcher". */
  name: z.string().min(1),
  /** What they're doing right now: "asleep by the wagon", "watching the treeline", "dead". */
  status: z.string().min(1),
  /** Coarse position relative to the player: "twenty feet up a pine, twenty paces south-west". */
  where: z.string().default(""),
});

/** A notable object whose location matters — the lockbox, the key. */
export const scenePropSchema = z.object({
  entityId: idSchema.optional(),
  name: z.string().min(1),
  where: z.string().min(1),
});

/**
 * A question the fiction has raised and not answered. This is a debt ledger: it exists to stop
 * the GM opening threads it has no answer for (the observed failure is a scene that raised the
 * pendant seventeen times, the tree-watcher's identity, and the unknown killer, and resolved none).
 */
export const sceneThreadSchema = z.object({
  id: idSchema,
  /** Phrased as the player would ask it: "who killed the man who went to piss?" */
  question: z.string().min(1),
  resolved: z.boolean().default(false),
});

export const sceneStateSchema = z.object({
  /** What this scene is for. The GM calls end_scene when this resolves. */
  purpose: z.string().default(""),
  actors: z.array(sceneActorSchema).default([]),
  props: z.array(scenePropSchema).default([]),
  openThreads: z.array(sceneThreadSchema).default([]),
});
```

Then extend `sceneMetaSchema` with `state: sceneStateSchema.default(...)`.

**This default is load-bearing.** `readScene` and `listScenes` parse the frontmatter of every
existing scene file through `sceneMetaSchema.parse`. Without a default, every existing campaign
throws on load. Verify against `campaigns/example-hollow-wick` and `campaigns/the-long-silence`.

State belongs in frontmatter (`scene-store.ts` uses `gray-matter`; nested YAML is fine). `listScenes`
already does a full `readFile` + `matter()` per scene, so there is no additional I/O cost.

### 2. Store write path — `src/lib/store/scene-store.ts`

Add `updateSceneState(campaignId, sceneId, patch)`. `setExtractionStatus` (line 139) is the exact
template: read under `withCampaignLock`, parse, merge into meta, re-stringify, write.

### 3. Scene draft — `src/lib/engine/scene-draft.ts`

Mirror `engine/campaign-draft.ts` and `schema/campaign-draft.ts`. Your own comment there already
states the principle this reuses:

> the same "human approves, LLM never auto-applies" pattern, just exercised **at authoring time
> instead of play time**.

`generateSceneDraft(campaignId, priorSceneId?)` proposes `{ purpose, actors, props, openThreads }`
as JSON, given the prior scene's tail plus the entity manifest. The player reviews and edits it
before the scene opens — mirror the flow in `src/app/campaign/new/page.tsx` and
`src/app/api/campaigns/draft/route.ts`.

This is the *only* correct place for a confirm step. The player isn't in the fiction yet; the GM
showing them the roster before the curtain goes up is prep, and prep is welcome. The same click
mid-scene is what made the last attempt unplayable.

### 4. Render state into the generation prompt — `src/lib/engine/retrieval.ts`

Add a `## This scene` block to `renderSystemPrompt`, placed **last**, immediately before or merged
with the existing "Before you write this reply" block. Your comment at line 407 already argues for
this placement, and the argument applies verbatim here:

> Placed last, deliberately — a concrete, personalized correction about the reply the model itself
> just wrote is a far harder signal to drift past than a generic rule sitting among a dozen others
> earlier in this prompt, and this is the last thing read before it starts generating.

Render terse and factual. The count assertion is the specific fix for the line-168 bug — a concrete
personalized fact, not a general rule:

```
## This scene — what is true right now
Purpose: Scout the bandit camp and find an opening to take the lockbox.

Who is here — this list is complete. There are exactly 5 people in this scene besides you.
Never introduce a new person without narrating their arrival, and never lose track of one.
- the watchman — awake, watching the treeline — on a log by the fire, sixty paces north of you
- Joren — asleep — by the wagon
- ...

Where things are:
- the lockbox — beside the fire, three paces from the nearest sleeper

Questions you have raised and not answered:
- Who killed the man who went to piss? (raised 3 turns ago)
Prefer answering one of these to raising a new one.
```

### 5. Maintain state from extraction — `src/lib/engine/extraction.ts`

Add a `sceneStatePatch` key to `EXTRACTION_SCHEMA_EXAMPLE` and the response parse, using the
existing `extractValidItems` helper. Patch semantics, mirroring `entityPatchProposalSchema`:

```ts
export const sceneStatePatchSchema = z.object({
  /** Actors to add or update, matched by `name`. */
  upsertActors: z.array(sceneActorSchema).default([]),
  /** Actors who have left the scene entirely. Dead actors are NOT removed — a corpse is still
   *  present and can still matter (the warg pinned the player after dying). Use status "dead". */
  removeActors: z.array(z.string()).default([]),
  upsertProps: z.array(scenePropSchema).default([]),
  /** New questions this exchange raised. */
  openThreads: z.array(z.string()).default([]),
  /** Ids of threads this exchange answered. */
  resolveThreads: z.array(idSchema).default([]),
});
```

**It must be a patch, never a full rewrite.** A rewrite lets the model re-derive the roster from its
own prose every turn, which is the exact failure this whole mechanism exists to prevent.

This is comprehension ("who is here and what are they doing"), not judgment ("is this prose
coherent"). Extraction has been doing the former successfully for several phases. Do not let it
drift into the latter.

### 6. `end_scene` tool — `src/lib/ai/tools.ts`

Mirror `rollDualityTool` exactly (Phase 4 proved the GM can call tools mid-narration).

```ts
export const END_SCENE_TOOL_NAME = "end_scene";

export const endSceneArgsSchema = z.object({
  /** One line: what resolved. */
  resolution: z.string().min(1),
  /** What the next scene should be for, if the fiction suggests one. */
  nextPurpose: z.string().default(""),
});
```

Tell the GM in the prompt: call `end_scene` when the scene's stated purpose resolves.

**The tool must not interrupt the stream.** It records intent only. The handler returns immediately;
the route acts on it *after* `appendTurn`, in the same place `runExtraction` fires
(`api/campaigns/[id]/turns/route.ts` ~line 242): commit the scene, run boundary extraction, open the
next scene's draft flow.

The GM already knows how to do this. `0000-scene-1.md` lines 672–688 land a perfect curtain — dawn
breaks, the rain stops, the trail dies, and a key is sitting on a rock. The app had no idea. Keep
the existing manual "+ New scene" button as the fallback; do not add a nag.

Note this is also what makes `purpose` load-bearing rather than decorative. Scene 1 was five scenes
crammed into one (take the job → ride north → scout → fight the warg → get robbed → find the key).
With no purpose there is no stopping condition, so the GM just keeps going — which is *why* it
drifted. A purpose makes `end_scene` decidable.

## Blast radius

Scene state is transient by construction: it dies at the scene boundary, or gets summarized into
entity files by the extraction that already runs there. This is exactly the property the retraction
ledger lacked — permanent, global, unscoped, no undo. The reason the old checker corrupted canon is
that scene-local truth had nowhere to live, so it was promoted into a permanent world law.

If scene state goes wrong, it is wrong for one scene and visible in the next boundary review.

## Acceptance

1. **Every existing campaign still loads.** `example-hollow-wick` and `the-long-silence` both parse.
   Run the existing suite — `store.test.ts` and `retrieval.test.ts` will need updating for the new
   frontmatter field.
2. **Play a scene containing a group of people.** At the boundary, the roster's actor count matches
   the fiction, and stays matched across the whole scene.
3. **The diagnostic split.** This is the real payoff and worth verifying deliberately: with state,
   an incoherence is now attributable. Roster wrong → extraction bug. Roster right but prose
   disagrees → prompt bug. Today there is no way to tell those apart, which is why the last attempt
   had to ask an LLM for an opinion and got a 92% false-positive rate.

## What this replaces

The consistency checker becomes unnecessary rather than merely disabled. The one thing it correctly
caught all session — the camp count (`audit-flags.yaml`, flags `uwkl0m` and `u5c91h`) — is prevented
outright by a roster, deterministically, instead of detected wrongly after the fact by a prose critic
reading the same lossy channel that dropped the data in the first place.

Once state exists, a large amount of the system prompt in `retrieval.ts` becomes redundant — a good
share of those ~3,000 words exist to compensate for the model not knowing things it can now simply
be told. That trim is a follow-on, not part of this work, but it is the reason this phase should
make the prompt *shorter*, not longer.
