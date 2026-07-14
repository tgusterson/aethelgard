import { describe, expect, it } from "vitest";
import { laneModifier, resolveDualityRoll } from "./dice";

/** Deterministic rng: each call returns the next value, mapping to a specific d12 result
 *  via Math.floor(v*12)+1. Value v for desired die d must satisfy (d-1)/12 <= v < d/12. */
function fixedRng(dice: number[]): () => number {
  let i = 0;
  return () => {
    const die = dice[i++];
    return (die - 1) / 12 + 0.041; // safely inside the bucket for that die
  };
}

describe("laneModifier", () => {
  it("maps lanes to flat bonuses", () => {
    expect(laneModifier("in-lane")).toBe(2);
    expect(laneModifier("adjacent")).toBe(0);
    expect(laneModifier("out-of-lane")).toBe(-2);
  });
});

describe("resolveDualityRoll", () => {
  it("is a critical success on matching dice, regardless of difficulty", () => {
    const result = resolveDualityRoll(100, 0, fixedRng([6, 6]));
    expect(result).toMatchObject({ hopeDie: 6, fearDie: 6, outcome: "critical-success" });
  });

  it("is success-with-hope when hope > fear and total meets difficulty", () => {
    const result = resolveDualityRoll(10, 0, fixedRng([9, 5]));
    expect(result).toMatchObject({ hopeDie: 9, fearDie: 5, total: 14, outcome: "success-with-hope" });
  });

  it("is success-with-fear when fear > hope and total meets difficulty", () => {
    const result = resolveDualityRoll(10, 0, fixedRng([5, 9]));
    expect(result).toMatchObject({ hopeDie: 5, fearDie: 9, total: 14, outcome: "success-with-fear" });
  });

  it("is failure-with-hope when hope > fear and total misses difficulty", () => {
    const result = resolveDualityRoll(12, 0, fixedRng([5, 3]));
    expect(result).toMatchObject({ hopeDie: 5, fearDie: 3, total: 8, outcome: "failure-with-hope" });
  });

  it("is failure-with-fear when fear > hope and total misses difficulty", () => {
    const result = resolveDualityRoll(12, 0, fixedRng([3, 5]));
    expect(result).toMatchObject({ hopeDie: 3, fearDie: 5, total: 8, outcome: "failure-with-fear" });
  });

  it("applies the modifier to the total", () => {
    const result = resolveDualityRoll(10, 3, fixedRng([2, 4]));
    expect(result.total).toBe(2 + 4 + 3);
  });
});
