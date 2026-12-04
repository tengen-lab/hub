import { expect, it } from "vitest";
import { bins, hourly, reuse } from "./training";
import type { RoundMetric } from "./types";

const round = (n: number, more: Partial<RoundMetric> = {}) => ({ round: n, rows_added: 100, samples_trained: 400, created_at: new Date(n * 60_000).toISOString(), ...more }) as RoundMetric;

it("averages how often new positions are learned over a stretch, not a single round", () => {
  const ms = [round(1), round(2, { rows_added: 0 }), round(3, { rows_added: 200 }), round(4)];
  expect(reuse(ms, 2)).toEqual([null, 8, 4, 800 / 300]);
  expect(reuse([round(1, { rows_added: 0 })], 1)).toEqual([null]);
});

it("groups rounds so that the last group ends at the newest one", () => {
  expect(bins([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4, 5]]);
  expect(bins([1, 2], 5)).toEqual([[1], [2]]);
  expect(bins([], 5)).toEqual([]);
});

it("counts rounds per hour from round numbers, even when some rounds were left out", () => {
  const ms = [0, 30, 60, 119, 150].map((n) => round(n));
  expect(hourly(ms, 180 * 60_000, 3)).toEqual([60, 59, 31]);
});
