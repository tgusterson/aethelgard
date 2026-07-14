---
type: character
name: Example Character
summary: One-line summary shown in the manifest when this entity isn't in the active retrieval window.
tags: [companion]
locked: [canonicalDescription, pronouns]
# pinned: true  # uncomment for a steady companion who should always have full canon (locked
#                 fields included) loaded into context, even in scenes that never name them
#                 directly — otherwise retrieval only pulls an entity's manifest summary
#                 (no locked fields) unless its name literally appears in the recent scene text.
fields:
  canonicalDescription: >
    The exact, locked physical description. Extraction can never rewrite this — only an
    explicit hand-edit (writeEntity) can change it.
  pronouns: they/them
  mood: wary
competences:
  - domain: structural-magic
    lane: in-lane
    grounding: Trained as a mason's apprentice before the war; thinks in load paths and stress fractures.
---

Freeform running notes about this character. This body is mutable — extraction may append
to it, but the locked fields above stay protected regardless of what happens here.
