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

it("joins the internal history across a change of search budget at the generations rated under both", () => {
  const at = (budget: number) => (opponent: number, games: number, score: number): EvalMatch => ({
    ...match(opponent, games, score), our_budget: budget, anchor_budget: budget,
  });
  const m64 = at(64), m129 = at(129);
  const switched = { id: "s", game: "xiangqi", title: "S", status: "active", ratings: [
    { milestone: 32, status: "completed", completed_at: null, matches: [m64(16, 400, 0.6)] },
    { milestone: 48, status: "completed", completed_at: null, matches: [m64(32, 400, 0.6), m64(16, 400, 0.7)] },
    // 换成 129 后第一次评测：对手是 64 档评过的第 48、32 轮
    { milestone: 64, status: "completed", completed_at: null, matches: [m129(48, 400, 0.6), m129(32, 400, 0.7)] },
    { milestone: 80, status: "completed", completed_at: null, matches: [m129(64, 400, 0.6), m129(48, 400, 0.7)] },
  ] } as unknown as RatedRun;
  const { points, gap } = checkpointHistory(switched, ladderPools([switched]), buildLadder)!;
  expect(points.map((p) => [p.milestone, p.budget])).toEqual([[16, 64], [32, 64], [48, 64], [64, 129], [80, 129]]);
  const by = new Map(points.map((p) => [p.milestone, p]));
  // 新一段按共同的第 32、48 轮平移，接上之后仍是一路上涨
  for (let i = 1; i < points.length; i++) expect(points[i].elo).toBeGreaterThan(points[i - 1].elo);
  expect(by.get(64)!.elo - by.get(48)!.elo).toBeGreaterThan(30);
  expect(by.get(64)!.elo - by.get(48)!.elo).toBeLessThan(120);
  // 跨段的误差不小于段内的
  expect(gap(by.get(80)!.id, by.get(16)!.id)).toBeGreaterThan(gap(by.get(80)!.id, by.get(64)!.id));
  expect(gap(by.get(16)!.id, by.get(80)!.id)).toBeCloseTo(gap(by.get(80)!.id, by.get(16)!.id));
});

it("turns a difference into how sure it is", () => {
  expect(normal(0)).toBeCloseTo(0.5, 6);
  expect(normal(1.6449)).toBeCloseTo(0.95, 4);
  expect(normal(-1.6449)).toBeCloseTo(0.05, 4);
});
