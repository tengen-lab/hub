// 公开天梯的算分，网页和 Hub 共用一份：Hub 按它判断天元的一代何时定级、可以换下一代。
import { ELO, fit, type Obs } from "./bradley-terry";
import type { LadderPair } from "./domain";

/** 一名选手的分数误差（约 95% 的半宽，相对全榜平均）缩到这么小，Hub 才换天元的下一代上榜。 */
export const LADDER_TARGET_PM = 50;

/**
 * 只排和多数选手连得上的选手（没有共同对手的分数无从比较），按 ids 的顺序；
 * 每对选手的两种先后手合成一条观测，从编号较小的一方记分。
 */
export function ladderObservations(ids: string[], pairs: Pick<LadderPair, "first" | "second" | "wins" | "draws" | "losses">[]) {
  const known = new Set(ids);
  const met = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]));
  for (const p of pairs) {
    if (!known.has(p.first) || !known.has(p.second) || p.wins + p.draws + p.losses === 0) continue;
    met.get(p.first)!.add(p.second);
    met.get(p.second)!.add(p.first);
  }
  let linked = new Set<string>();
  for (const id of ids) {
    if (linked.has(id)) continue;
    const seen = new Set([id]);
    for (const x of seen) for (const y of met.get(x)!) seen.add(y);
    if (seen.size > linked.size) linked = seen;
  }
  const rated = ids.filter((id) => linked.has(id));
  const index = new Map(rated.map((id, i) => [id, i]));
  const totals = new Map<string, { games: number; score: number }>();
  for (const p of pairs) {
    const a = index.get(p.first), b = index.get(p.second);
    if (a === undefined || b === undefined) continue;
    const games = p.wins + p.draws + p.losses;
    if (!games) continue;
    const firstScore = p.wins + p.draws / 2;
    const [lo, hi, score] = a < b ? [a, b, firstScore] : [b, a, games - firstScore];
    const key = `${lo},${hi}`;
    const t = totals.get(key) ?? { games: 0, score: 0 };
    totals.set(key, { games: t.games + games, score: t.score + score });
  }
  const obs: Obs[] = [...totals].map(([key, t]) => {
    const [first, second] = key.split(",").map(Number);
    return { first, second, games: t.games, score: t.score / t.games };
  });
  return { ids: rated, index, obs };
}

/** 给每名连得上的选手算分数误差（Elo，约 95% 半宽，相对全榜平均）。连不上或不到两人时为空。 */
export function ladderErrors(ids: string[], pairs: Pick<LadderPair, "first" | "second" | "wins" | "draws" | "losses">[]) {
  const { ids: rated, obs } = ladderObservations(ids, pairs);
  const errors = new Map<string, number>();
  if (rated.length < 2) return errors;
  const { contrast } = fit(rated.length, rated.length, obs, 0);
  rated.forEach((id, i) => errors.set(id, halfWidth(contrast, i, rated.length)));
  return errors;
}

export const halfWidth = (contrast: (weight: (k: number) => number) => number, i: number, n: number) =>
  2 * Math.sqrt(contrast((k) => Number(k === i) - 1 / n)) * ELO;
