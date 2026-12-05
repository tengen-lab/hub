import { expect, it } from "vitest";
import { ladderErrors, preciseEnough } from "../src/ladder-rating";

const as = (ids: string[], ours: string[] = []) => ids.map((id) => ({ id, run_id: ours.includes(id) ? "run" : null }));
const even = (first: string, second: string, games: number) => ({ first, second, wins: games / 2, draws: 0, losses: games / 2 });

it("rates a tier once its own games pin it down, even if its opponents are still uncertain", () => {
  const ids = ["a", "b", "c", "d", "e", "f", "net"];
  // The engines have met only a little, so the board-relative error cannot shrink much however much net plays.
  const engines = [even("a", "b", 20), even("b", "c", 10), even("c", "d", 10), even("d", "e", 10), even("e", "f", 10)];
  const few = ladderErrors(as(ids, ["net"]), [...engines, even("net", "a", 52), even("b", "net", 52)]).get("net")!;
  const many = ladderErrors(as(ids, ["net"]), [...engines, even("net", "a", 300), even("b", "net", 300)]).get("net")!;
  expect(few.own).toBeGreaterThan(40);
  expect(preciseEnough(few)).toBe(false);
  expect(many.board).toBeGreaterThan(50);
  expect(many.own).toBeLessThanOrEqual(40);
  expect(preciseEnough(many)).toBe(true);
  expect(preciseEnough(undefined)).toBe(false);
});

it("leaves players with no games against the main group out", () => {
  const errors = ladderErrors(as(["a", "b", "x"]), [even("a", "b", 100)]);
  expect([...errors.keys()]).toEqual(["a", "b"]);
});

it("rates our weights on their games against other engines only", () => {
  const ids = ["a", "b", "c", "net64", "net800"];
  const engines = [even("a", "b", 200), even("b", "c", 200)];
  const external = [even("net64", "a", 100), even("b", "net64", 100), even("net800", "b", 100), even("c", "net800", 100)];
  // The bigger budget of the same net crushes the smaller one far beyond what their games against engines predict.
  const crush = { first: "net800", second: "net64", wins: 80, draws: 0, losses: 0 };
  const players = as(ids, ["net64", "net800"]);
  const without = ladderErrors(players, [...engines, ...external]);
  const withCrush = ladderErrors(players, [...engines, ...external, crush]);
  expect(withCrush.get("net64")).toEqual(without.get("net64"));
  expect(withCrush.get("net800")).toEqual(without.get("net800"));
  // Between engines the same result still counts.
  const engineCrush = ladderErrors(as(ids), [...engines, ...external, crush]);
  expect(engineCrush.get("net800")!.own).toBeLessThan(without.get("net800")!.own);
});
