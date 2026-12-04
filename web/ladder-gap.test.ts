import { expect, it } from "vitest";
import { buildLadder, checkpointHistory, ladderPools } from "./ladder";
import { normal } from "./strength";
import type { EvalMatch, RatedRun } from "./types";

const match = (opponent: number, games: number, score: number): EvalMatch => ({
  anchor: `Checkpoint r${opponent}`, kind: "internal", our_budget: 64, anchor_budget: 64, rule: null, opponent_milestone: opponent, games, score,
  wins: games * score, draws: 0, losses: games * (1 - score),
});
const run = { id: "r", game: "xiangqi", title: "R", status: "active", ratings: [
  { milestone: 32, status: "completed", completed_at: null, matches: [match(16, 400, 0.6)] },
  { milestone: 48, status: "completed", completed_at: null, matches: [match(32, 400, 0.6), match(16, 4, 0.5)] },
] } as unknown as RatedRun;

it("measures the error of a difference between two generations, not of each one", () => {
  const { points, gap } = checkpointHistory(run, ladderPools([run]), buildLadder)!;
  const [first, middle, last] = points;
  // 两倍标准差：2 × 173.7 / sqrt(400 × 0.6 × 0.4) ≈ 35 分。
  expect(gap(last.id, middle.id)).toBeGreaterThan(30);
  expect(gap(last.id, middle.id)).toBeLessThan(40);
  expect(gap(last.id, middle.id)).toBeCloseTo(gap(middle.id, last.id));
  expect(gap(last.id, first.id)).toBeGreaterThan(gap(last.id, middle.id) * 1.3);
  expect(gap(last.id, last.id)).toBe(0);
});

it("turns a difference into how sure it is", () => {
  expect(normal(0)).toBeCloseTo(0.5, 6);
  expect(normal(1.6449)).toBeCloseTo(0.95, 4);
  expect(normal(-1.6449)).toBeCloseTo(0.05, 4);
});
