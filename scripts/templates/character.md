---
type: character
name: Example Character
summary: One-line summary shown in the manifest when this entity isn't in the active retrieval window.
tags: [companion]
locked: [canonicalDescription, pronouns]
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
