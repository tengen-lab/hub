import { describe, expect, it } from "vitest";
import { allocatePairs, milestonePairCounts } from "../src/eval-opponents";

describe("milestone opening pairs", () => {
  it("allocates all available pairs deterministically, including tied remainders", () => {
    const milestones = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    expect(milestonePairCounts(milestones, [], "go9")).toEqual(Array(10).fill(8));
    const counts = [3, 3, 3, 3, 3, 3, 2, 2, 2, 2];
    expect(milestonePairCounts(milestones, [], "gomoku15_multirule")).toEqual(counts);
    expect(milestonePairCounts(milestones, [], "gomoku15_multirule")).toEqual(counts);
    expect(milestonePairCounts([1], [], "xiangqi")).toEqual([50]);
    expect(milestonePairCounts([1], [], "gomoku15_multirule")).toEqual([26]);
    expect(milestonePairCounts([], [], "xiangqi")).toEqual([]);
  });

  it("reserves a pair per opponent and redistributes any quota above 50", () => {
    expect(allocatePairs([1, 0.001, 0], "go9")).toEqual([50, 29, 1]);
    expect(allocatePairs([1, 0], "go9")).toEqual([50, 30]);
    expect(allocatePairs([1, 1, 0], "go9")).toEqual([40, 39, 1]);
  });

  it("favors an even match and estimates unmeasured opponents from adjacent generations", () => {
    const history = [
      { milestone: 4, opponent: 2, games: 100, score: 0.5 },
      { milestone: 4, opponent: 1, games: 100, score: 0.95 },
    ];
    const counts = milestonePairCounts([5, 4, 3, 2, 1], history, "go9");
    expect(counts).toEqual(milestonePairCounts([5, 4, 3, 2, 1], history, "go9"));
    expect(counts.reduce((a, b) => a + b)).toBe(80);
    expect(counts.slice(0, 4).every(n => Math.abs(n - counts[0]) <= 1)).toBe(true);
    expect(counts[4]).toBeLessThan(counts[0]);
  });
});
