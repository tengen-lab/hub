// 公开天梯的算分，网页和 Hub 共用一份：Hub 按它判断天元的一代何时定级、可以换下一代。
import { ELO, fit, sigmoid, type Obs } from "./bradley-terry";
import type { LadderPair, LadderPlayer } from "./domain";

type Rated = Pick<LadderPlayer, "id" | "run_id">;
type Tally = Pick<LadderPair, "first" | "second" | "wins" | "draws" | "losses">;

/**
 * 天元的权重之间（同一代的两档、不同代、不同训练线）下的棋既不算分，也不再安排。自家权重打自家权重的胜负会被放大：
 * 第 1984 轮 64 次计算那档对 800 次那档 0 胜 80 负，按两档各自对外部引擎的战绩它该拿到约 17% 的分。
 * 算进去会拉大两档分差，还会让误差显得比实际小。天元的分数只由对外部引擎的对局决定。
 */
export function sameFamily(players: Rated[]) {
  const ours = new Set(players.filter((p) => p.run_id !== null).map((p) => p.id));
  return (a: string, b: string) => ours.has(a) && ours.has(b);
}

/** 算分用的对局：去掉天元权重之间的。 */
export function ratedPairs<P extends Pick<LadderPair, "first" | "second">>(players: Rated[], pairs: P[]): P[] {
  const both = sameFamily(players);
  return pairs.filter((p) => !both(p.first, p.second));
}

/** 一名选手的分数误差（约 95% 的半宽，相对全榜平均，即网页上的 ±）缩到这么小，Hub 才换天元的下一代上榜。 */
export const LADDER_TARGET_PM = 50;
/**
 * 或者只由它自己的对局决定的那部分误差（把对手分数当作已知）缩到这么小。剩下的误差来自对手本身的分数，
 * 这一代再多下也缩不掉：实力相近的对手各下满一组后，±50 可能要很多盘才到，或者到不了。
 */
export const LADDER_TARGET_OWN_PM = 40;

/**
 * 只排和多数选手连得上的选手（没有共同对手的分数无从比较），按 players 的顺序；天元权重之间的对局不算（见 sameFamily）；
 * 每对选手的两种先后手合成一条观测，从编号较小的一方记分。
 */
export function ladderObservations(players: Rated[], allPairs: Tally[]) {
  const ids = players.map((p) => p.id);
  const pairs = ratedPairs(players, allPairs);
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

/**
 * 给每名连得上的选手算分数误差（Elo，约 95% 半宽）：board 相对全榜平均，和网页一致；
 * own 只算这名选手自己的对局提供的信息 Σ nᵢⱼ·pᵢⱼ·(1−pᵢⱼ)。连不上或不到两人时为空。
 */
export function ladderErrors(players: Rated[], pairs: Tally[]) {
  const { ids: rated, obs } = ladderObservations(players, pairs);
  const errors = new Map<string, { board: number; own: number }>();
  if (rated.length < 2) return errors;
  const { scores, contrast } = fit(rated.length, rated.length, obs, 0);
  const information = new Float64Array(rated.length);
  for (const o of obs) {
    const p = sigmoid(scores[o.first] - scores[o.second]);
    information[o.first] += o.games * p * (1 - p);
    information[o.second] += o.games * p * (1 - p);
  }
  rated.forEach((id, i) => errors.set(id, { board: halfWidth(contrast, i, rated.length), own: (2 * ELO) / Math.sqrt(information[i]) }));
  return errors;
}

/** 一档定级了：盘数够，误差缩到目标以内。 */
export const preciseEnough = (e: { board: number; own: number } | undefined) =>
  e !== undefined && (e.board <= LADDER_TARGET_PM || e.own <= LADDER_TARGET_OWN_PM);

export const halfWidth = (contrast: (weight: (k: number) => number) => number, i: number, n: number) =>
  2 * Math.sqrt(contrast((k) => Number(k === i) - 1 / n)) * ELO;
