import { expect, it } from "vitest";
import { ladderErrors, preciseEnough } from "../src/ladder-rating";

const even = (first: string, second: string, games: number) => ({ first, second, wins: games / 2, draws: 0, losses: games / 2 });

it("rates a tier once its own games pin it down, even if its opponents are still uncertain", () => {
  const ids = ["a", "b", "c", "d", "e", "f", "net"];
  // The engines have met only a little, so the board-relative error cannot shrink much however much net plays.
  const engines = [even("a", "b", 20), even("b", "c", 10), even("c", "d", 10), even("d", "e", 10), even("e", "f", 10)];
  const few = ladderErrors(ids, [...engines, even("net", "a", 52), even("b", "net", 52)]).get("net")!;
  const many = ladderErrors(ids, [...engines, even("net", "a", 300), even("b", "net", 300)]).get("net")!;
  expect(few.own).toBeGreaterThan(40);
  expect(preciseEnough(few)).toBe(false);
  expect(many.board).toBeGreaterThan(50);
  expect(many.own).toBeLessThanOrEqual(40);
  expect(preciseEnough(many)).toBe(true);
  expect(preciseEnough(undefined)).toBe(false);
});

it("leaves players with no games against the main group out", () => {
  const errors = ladderErrors(["a", "b", "x"], [even("a", "b", 100)]);
  expect([...errors.keys()]).toEqual(["a", "b"]);
});
