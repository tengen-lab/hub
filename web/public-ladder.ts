// 公开天梯：各家引擎和天元的代表权重互相对局，用全部战绩一起算分。纯函数。
import type { LadderPlayer, PublicLadder } from "./types";
import { int } from "./format";
import { ELO, fit } from "../src/bradley-terry";
import { LADDER_MIN_GAMES } from "../src/domain";
import { halfWidth, ladderObservations, ratedPairs } from "../src/ladder-rating";

/** 每个棋种固定一名 0 分选手，榜单增减选手时分数不会整体平移。 */
const ZERO: Record<string, string> = { xiangqi: "elephantfish@d2" };
/** 相差超过 1.65 倍标准差（单侧约 95% 把握）才算分得出高下。 */
const SURE = 1.65;
/** 新选手先和每名对手各下一组，再补下实力接近的；不到这么多盘还在定级。Hub 也按它决定天元何时换代。 */
const MIN_GAMES = LADDER_MIN_GAMES;

export interface Tally {
  games: number;
  wins: number;
  draws: number;
  losses: number;
}
export const scoreOf = (t: Tally) => (t.wins + t.draws / 2) / t.games;
export const tallyText = (t: Tally) => `${t.wins}胜 ${t.draws}和 ${t.losses}负`;
export const sum = (list: Tally[]): Tally =>
  list.reduce((a, b) => ({ games: a.games + b.games, wins: a.wins + b.wins, draws: a.draws + b.draws, losses: a.losses + b.losses }), { games: 0, wins: 0, draws: 0, losses: 0 });

export interface RatedPlayer extends LadderPlayer {
  elo: number;
  /** 约 95% 的误差半宽，相对全榜平均 */
  pm: number;
  games: number;
  /** 平均每步毫秒 */
  ms: number;
  records: Map<string, Tally>;
  provisional: boolean;
  /** 天元同一轮有几档搜索量 */
  tiered: boolean;
  /** 在自家各选手之间分得开的短名：外部引擎是算力档，天元是轮次，同一轮有几档搜索时再带上搜索量 */
  tag: string;
}

/** 一家引擎，或一条训练线。 */
export interface Family {
  id: string;
  name: string;
  ours: boolean;
  /** 从强到弱；同一条训练线只列最近一次定完级的轮次，更早的放在 past，更新的放在 entering */
  players: RatedPlayer[];
  past: RatedPlayer[];
  entering: RatedPlayer[];
  best: RatedPlayer;
  /** 名次范围，误差分不开时是一段 */
  rank: [number, number];
}

export interface PublicBoard {
  families: Family[];
  players: Map<string, RatedPlayer>;
  zero: RatedPlayer;
  games: number;
  low: number;
  high: number;
}

export function buildPublicBoard(data: PublicLadder): PublicBoard | null {
  const records = new Map<string, Map<string, Tally>>(data.players.map((p) => [p.id, new Map()]));
  const spent = new Map<string, number>();
  const add = (a: string, b: string, wins: number, draws: number, losses: number) => {
    const old = records.get(a)!.get(b) ?? { games: 0, wins: 0, draws: 0, losses: 0 };
    records.get(a)!.set(b, {
      games: old.games + wins + draws + losses, wins: old.wins + wins, draws: old.draws + draws, losses: old.losses + losses,
    });
  };
  // 天元权重之间的对局不算分，也不列进战绩，和 Hub 判断换代一致。
  const pairs = ratedPairs(data.players, data.pairs);
  for (const p of pairs) {
    if (!records.has(p.first) || !records.has(p.second)) continue;
    add(p.first, p.second, p.wins, p.draws, p.losses);
    add(p.second, p.first, p.losses, p.draws, p.wins);
    spent.set(p.first, (spent.get(p.first) ?? 0) + p.first_ms);
    spent.set(p.second, (spent.get(p.second) ?? 0) + p.second_ms);
  }
  // 只排和多数选手连得上的：没有共同对手的分数无从比较。和 Hub 判断换代用同一份观测。
  const linked = ladderObservations(data.players, data.pairs);
  if (linked.ids.length < 2) return null;
  const byId = new Map(data.players.map((p) => [p.id, p]));
  const ids = linked.ids.map((id) => byId.get(id)!);
  const { index, obs } = linked;
  const { scores, contrast, variance } = fit(ids.length, ids.length, obs, 0);
  const weakest = scores.indexOf(Math.min(...scores));
  const zero = index.get(ZERO[data.game] ?? "") ?? weakest;
  const limits = new Map<string, Set<string>>();
  const round = (p: LadderPlayer) => `${p.engine}:${p.milestone}`;
  for (const p of ids) limits.set(round(p), (limits.get(round(p)) ?? new Set()).add(p.search_limit));
  const tieredOf = (p: LadderPlayer) => p.run_id !== null && limits.get(round(p))!.size > 1;
  const tagOf = (p: LadderPlayer) =>
    !p.run_id ? limitText(p.search_limit) : tieredOf(p) ? `${versionText(p)} · ${limitText(p.search_limit)}` : versionText(p);
  const players = ids.map((p, i): RatedPlayer => {
    const own = records.get(p.id)!;
    const games = [...own.values()].reduce((s, t) => s + t.games, 0);
    return {
      ...p, games, records: own, tiered: tieredOf(p), tag: tagOf(p),
      name: p.run_id ? `天元 ${p.name.replace(/^\S*象棋\s*/, "")}` : p.name,
      elo: (scores[i] - scores[zero]) * ELO,
      pm: halfWidth(contrast, i, ids.length),
      ms: (spent.get(p.id) ?? 0) / games,
      provisional: games < MIN_GAMES,
    };
  });

  const groups = new Map<string, RatedPlayer[]>();
  for (const p of players) groups.set(p.engine, [...(groups.get(p.engine) ?? []), p]);
  const families = [...groups.values()].map((list): Family => {
    const round = (p: RatedPlayer) => p.milestone ?? 0;
    const rated = list.filter((p) => !p.provisional);
    const newest = Math.max(...(rated.length ? rated : list).map(round));
    // 同一轮里还在定级的档排在后面，不拿来当这一家的代表。
    const current = list.filter((p) => round(p) === newest).sort((a, b) => Number(a.provisional) - Number(b.provisional) || b.elo - a.elo);
    const [best] = current;
    return {
      id: best.engine, name: best.name, ours: best.run_id !== null, players: current,
      past: list.filter((p) => round(p) < newest), entering: list.filter((p) => round(p) > newest), best, rank: [1, 1],
    };
  }).sort((a, b) => b.best.elo - a.best.elo);
  for (const f of families) {
    const ahead = (g: Family) => {
      const gap = (g.best.elo - f.best.elo) / ELO;
      return gap / Math.sqrt(variance(index.get(g.best.id)!, index.get(f.best.id)!));
    };
    const others = families.filter((g) => g !== f).map(ahead);
    f.rank = [1 + others.filter((z) => z > SURE).length, families.length - others.filter((z) => z < -SURE).length];
  }
  const shown = families.flatMap((f) => [...f.players, ...f.past]);
  return {
    families,
    players: new Map(players.map((p) => [p.id, p])),
    zero: players[zero],
    games: pairs.reduce((s, p) => s + p.wins + p.draws + p.losses, 0),
    low: Math.min(...shown.map((p) => p.elo)),
    high: Math.max(...shown.map((p) => p.elo)),
  };
}

export const rankText = ([from, to]: [number, number]) => (from === to ? String(from) : `${from}–${to}`);

const LIMIT: Record<string, [string, string]> = { nodes: ["每步", "节点"], visits: ["每步", "次搜索"], depth: ["搜", "层"], evals: ["每步", "次评估"] };
export function limitParts(limit: string): { before: string; value: string; unit: string } {
  const [kind, amount] = limit.split(" ");
  const [before, unit] = LIMIT[kind] ?? ["", kind];
  const n = Number(amount);
  return n >= 10_000 ? { before, value: int(n / 10_000), unit: `万${unit}` } : { before, value: int(n), unit };
}
export const limitText = (limit: string) => {
  const { before, value, unit } = limitParts(limit);
  return `${before} ${value} ${unit}`;
};

/** 每步用时：两位有效数字。 */
export function thinkTime(ms: number): [string, string] {
  if (ms >= 1000) return [(ms / 1000).toFixed(1), "秒"];
  return [ms >= 10 ? String(Math.round(ms)) : ms.toFixed(1), "毫秒"];
}

export const versionText = (p: LadderPlayer) => (p.milestone === null ? p.version : `第${p.milestone}轮`);
/** 按分差预期的得分率。 */
export const expected = (gap: number) => 1 / (1 + 10 ** (-gap / 400));

/** 公开天梯上一条训练线已定级的一代，分数平移到内部天梯的刻度上。 */
export interface OutsidePoint {
  milestone: number;
  elo: number;
  pm: number;
}

/**
 * 训练页的天梯分图上叠加的公开天梯分数：这条线定级了的各代，只取和内部评测同样计算量（evals budget）的那档。
 * 两种分数的零点不同，把最早一代平移到内部分数上（那一代内部没有分数时用最近的一代），之后两条线拉开多少，
 * 就是内部分数（只和自己的旧版本比）比对外部引擎的实际进步多涨了多少。内部评测换过计算量时，每档的公开分数各取对应的那几代、各自平移。
 */
export function outsidePoints(board: PublicBoard | null, runId: string, inside: { milestone: number; elo: number; budget: number | null }[]): OutsidePoint[] {
  if (!board || !inside.length) return [];
  const out: OutsidePoint[] = [];
  const budgets = [...new Set(inside.map((p) => p.budget))].filter((b): b is number => b !== null);
  for (const budget of budgets) {
    const own = inside.filter((p) => p.budget === budget);
    const from = Math.min(...own.map((p) => p.milestone));
    const later = budgets.filter((b) => b !== budget).map((b) => Math.min(...inside.filter((p) => p.budget === b).map((p) => p.milestone))).filter((m) => m > from);
    const until = later.length ? Math.min(...later) : Infinity;
    const rated = [...board.players.values()]
      .filter((p) => p.run_id === runId && p.milestone !== null && p.search_limit === `evals ${budget}` && !p.provisional)
      .sort((a, b) => a.milestone! - b.milestone!);
    if (!rated.length) continue;
    const first = rated[0].milestone!;
    const near = (first >= from && first < until ? own : inside).reduce((a, b) => (Math.abs(b.milestone - first) < Math.abs(a.milestone - first) ? b : a));
    const shift = near.elo - rated[0].elo;
    out.push(...rated.map((p) => ({ milestone: p.milestone!, elo: p.elo + shift, pm: p.pm })));
  }
  return out.sort((a, b) => a.milestone - b.milestone);
}
