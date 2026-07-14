import type { CompetenceLane, RollOutcome } from "@/lib/schema";

/** Flat bonus/penalty from a competence lane, Daggerheart-experience-style. */
export function laneModifier(lane: CompetenceLane): number {
  switch (lane) {
    case "in-lane":
      return 2;
    case "adjacent":
      return 0;
    case "out-of-lane":
      return -2;
  }
}

export interface DualityRollResult {
  hopeDie: number;
  fearDie: number;
  total: number;
  outcome: RollOutcome;
}

function rollD12(rng: () => number): number {
  return Math.floor(rng() * 12) + 1;
}

/**
 * 2d12 (Hope die, Fear die) vs. difficulty. Matching dice is always a Critical Success
 * regardless of difficulty — everything else depends on total-vs-difficulty and which die
 * is higher. `rng` is injectable so this is deterministically testable; defaults to Math.random.
 */
export function resolveDualityRoll(difficulty: number, modifier: number, rng: () => number = Math.random): DualityRollResult {
  const hopeDie = rollD12(rng);
  const fearDie = rollD12(rng);
  const total = hopeDie + fearDie + modifier;

  let outcome: RollOutcome;
  if (hopeDie === fearDie) {
    outcome = "critical-success";
  } else if (total >= difficulty) {
    outcome = hopeDie > fearDie ? "success-with-hope" : "success-with-fear";
  } else {
    outcome = hopeDie > fearDie ? "failure-with-hope" : "failure-with-fear";
  }

  return { hopeDie, fearDie, total, outcome };
}
