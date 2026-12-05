// 公开天梯：各家引擎和天元的代表权重互相对局，用全部战绩一起算分。纯函数。
import type { LadderPlayer, PublicLadder } from "./types";
import { int } from "./format";
import { ELO, fit } from "../src/bradley-terry";
import { LADDER_MIN_GAMES } from "../src/domain";
import { halfWidth, ladderErrors, ladderObservations, preciseEnough, ratedPairs } from "../src/ladder-rating";
import { eloOf } from "./strength";

/** 每个棋种固定一名 0 分选手，榜单增减选手时分数不会整体平移。 */
const ZERO: Record<string, string> = { xiangqi: "elephantfish@d2" };
/** 相差超过 1.65 倍标准差（单侧约 95% 把握）才算分得出高下。 */
const SURE = 1.65;
/** 新选手先和每名对手各下一组，再补下实力接近的；不到这么多盘还在定级。Hub 也按它决定天元何时换代。 */
const MIN_GAMES = LADDER_MIN_GAMES;
/** 一条训练线在榜上列出最近几代定完级的权重，更早的收起来。 */
export const RECENT_GENERATIONS = 10;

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
  /** 天元的旧权重没定完级就换了代，不会再下，只留在算分里，页面上不列 */
  retired: boolean;
}

/** 一家引擎，或一条训练线。 */
export interface Family {
  id: string;
  name: string;
  ours: boolean;
  /** 从强到弱；同一条训练线只列最近一次定完级的轮次，更早的放在 past，更新的放在 entering。没定完级就换下的旧权重都不在这里。 */
  players: RatedPlayer[];
  /** 连同 players 在内最近 RECENT_GENERATIONS 代，再早的放在 older，页面上默认收起 */
  past: RatedPlayer[];
  older: RatedPlayer[];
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
  /** a 比 b 强出几个标准差 */
  z(a: RatedPlayer, b: RatedPlayer): number;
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
  const gamesOf = (p: LadderPlayer) => [...records.get(p.id)!.values()].reduce((s, t) => s + t.games, 0);
  // Hub 只给每条训练线最新的一代排对局，更早的没定完级就不会再下了。
  const newest = new Map<string, number>();
  for (const p of ids) if (p.run_id) newest.set(p.run_id, Math.max(newest.get(p.run_id) ?? -Infinity, p.milestone ?? 0));
  const retiredOf = (p: LadderPlayer) => p.run_id !== null && gamesOf(p) < MIN_GAMES && (p.milestone ?? 0) < newest.get(p.run_id)!;
  const limits = new Map<string, Set<string>>();
  const round = (p: LadderPlayer) => `${p.engine}:${p.milestone}`;
  for (const p of ids) if (!retiredOf(p)) limits.set(round(p), (limits.get(round(p)) ?? new Set()).add(p.search_limit));
  const tieredOf = (p: LadderPlayer) => p.run_id !== null && new Set([...(limits.get(round(p)) ?? []), p.search_limit]).size > 1;
  const tagOf = (p: LadderPlayer) =>
    !p.run_id ? limitText(p.search_limit) : tieredOf(p) ? `${versionText(p)} · ${limitText(p.search_limit)}` : versionText(p);
  const players = ids.map((p, i): RatedPlayer => {
    const games = gamesOf(p);
    return {
      ...p, games, records: records.get(p.id)!, tiered: tieredOf(p), tag: tagOf(p), retired: retiredOf(p),
      name: p.run_id ? `天元 ${p.name.replace(/^\S*象棋\s*/, "")}` : p.name,
      elo: (scores[i] - scores[zero]) * ELO,
      pm: halfWidth(contrast, i, ids.length),
      ms: (spent.get(p.id) ?? 0) / games,
      provisional: games < MIN_GAMES,
    };
  });
  const errors = ladderErrors(data.players, data.pairs);
  const z = (a: RatedPlayer, b: RatedPlayer) => (a.elo - b.elo) / ELO / Math.sqrt(variance(index.get(a.id)!, index.get(b.id)!));

  const groups = new Map<string, RatedPlayer[]>();
  for (const p of players) if (!p.retired) groups.set(p.engine, [...(groups.get(p.engine) ?? []), p]);
  const families = [...groups.values()].map((list): Family => {
    const round = (p: RatedPlayer) => p.milestone ?? 0;
    const ours = list[0].run_id !== null;
    // 天元按代定级：一代的每一档都下够盘数、误差也达标（和 Hub 换代同一条标准），这一代才算定级。
    // 代表取最新定级那一代里分数最高的档，标题不会因为新一代某一档先下够盘数就来回跳；还在定级的新一代列在 entering。
    // 外部引擎没有代，照旧取已下够盘数的档里分数最高的。
    // Hub 已经换上更新的一代，说明这一代当时已经定级（或到了上榜时限），不再按现在的误差重判。
    const latest = Math.max(...list.map(round));
    const settled = (p: RatedPlayer) => !p.provisional && (!ours || round(p) < latest || preciseEnough(errors.get(p.id)));
    const done = [...new Set(list.map(round))].filter((r) => list.every((p) => round(p) !== r || settled(p)));
    const rated = list.filter((p) => !p.provisional);
    const newest = ours && done.length ? Math.max(...done) : Math.max(...(rated.length ? rated : list).map(round));
    // 同一轮里还在定级的档排在后面，不拿来当这一家的代表。
    const current = list.filter((p) => round(p) === newest).sort((a, b) => Number(a.provisional) - Number(b.provisional) || Number(!settled(a)) - Number(!settled(b)) || b.elo - a.elo);
    const [best] = current;
    const past = list.filter((p) => round(p) < newest);
    const recent = new Set([...new Set(past.map(round))].sort((a, b) => b - a).slice(0, RECENT_GENERATIONS - 1));
    return {
      id: best.engine, name: best.name, ours: best.run_id !== null, players: current,
      past: past.filter((p) => recent.has(round(p))), older: past.filter((p) => !recent.has(round(p))),
      entering: list.filter((p) => round(p) > newest), best, rank: [1, 1],
    };
  }).sort((a, b) => b.best.elo - a.best.elo);
  const ranks = rankRanges(families.map((f) => f.best), z);
  families.forEach((f, i) => (f.rank = ranks[i]));
  return {
    families,
    players: new Map(players.map((p) => [p.id, p])),
    zero: players[zero],
    games: pairs.reduce((s, p) => s + p.wins + p.draws + p.losses, 0),
    z,
  };
}

/** 名次范围：确定排在前面的有几个、确定排在后面的有几个，中间分不开的并列。 */
export function rankRanges(list: RatedPlayer[], z: PublicBoard["z"]): [number, number][] {
  return list.map((p) => {
    const others = list.filter((q) => q !== p).map((q) => z(q, p));
    return [1 + others.filter((x) => x > SURE).length, list.length - others.filter((x) => x < -SURE).length];
  });
}

/** 一家里的各代，新的在前：先是正在定级的，再是最近定完级的几代；older 是收起来的更早几代，按轮次分组时有几代。 */
export function generations(f: Family): { recent: RatedPlayer[]; older: RatedPlayer[]; olderCount: number } {
  const newer = (a: RatedPlayer, b: RatedPlayer) => (b.milestone ?? 0) - (a.milestone ?? 0) || b.elo - a.elo;
  return {
    recent: [...f.entering.toSorted(newer), ...f.players, ...f.past.toSorted(newer)],
    older: f.older.toSorted(newer),
    olderCount: new Set(f.older.map((p) => p.milestone)).size,
  };
}

/** 平铺：每档算力、每代权重各占一行，按自己的分数排。withOlder 不含的训练线只列最近几代。 */
export interface FlatRow {
  p: RatedPlayer;
  family: Family;
  rank: [number, number];
}
export function flatRows(board: PublicBoard, withOlder: ReadonlySet<string> = new Set()): FlatRow[] {
  const rows = board.families.flatMap((family) =>
    [...family.entering, ...family.players, ...family.past, ...(withOlder.has(family.id) ? family.older : [])].map((p) => ({ p, family })))
    .sort((a, b) => b.p.elo - a.p.elo);
  const ranks = rankRanges(rows.map((r) => r.p), board.z);
  return rows.map((r, i) => ({ ...r, rank: ranks[i] }));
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

export const threadsText = (n: number) => (n === 1 ? "单线程" : `${n} 线程`);
export const versionText = (p: LadderPlayer) => (p.milestone === null ? p.version : `第${p.milestone}轮`);
/** 按分差预期的得分率。 */
export const expected = (gap: number) => 1 / (1 + 10 ** (-gap / 400));

/** 公开天梯上一条训练线已定级的一代，按内部评测算力分段平移到内部天梯刻度上。 */
export interface OutsidePoint {
  milestone: number;
  budget: number;
  elo: number;
  pm: number;
}

/**
 * 训练页天梯图叠加的对外部引擎曲线：各代按当时内部评测同一计算量（evals budget）从公开榜取值。
 * 第一段最早一点对齐内部分数；内部评测中途提高计算量时，若公开榜有同一轮同时测过新旧两档，
 * 直接按同轮精确桥接，否则新段起点承接上一段末尾与内部分数的差距（避免把之前拉开的虚胖差清零）。
 */
export function outsidePoints(board: PublicBoard | null, runId: string, inside: { milestone: number; elo: number; budget: number | null }[]): OutsidePoint[] {
  if (!board || !inside.length) return [];
  const ordered = [...inside].sort((a, b) => a.milestone - b.milestone);
  const nearest = (m: number) => ordered.reduce((a, b) => (Math.abs(b.milestone - m) < Math.abs(a.milestone - m) ? b : a));
  const budgets = [...new Set(ordered.map((p) => p.budget))].filter((b): b is number => b !== null);
  const out: OutsidePoint[] = [];
  let prevSeg: OutsidePoint[] | null = null;

  for (const budget of budgets) {
    const rated = [...board.players.values()]
      .filter((p) => p.run_id === runId && p.milestone !== null && p.search_limit === `evals ${budget}` && !p.provisional)
      .sort((a, b) => a.milestone! - b.milestone!);
    if (!rated.length) continue;

    let shift: number;
    if (!prevSeg) {
      shift = nearest(rated[0].milestone!).elo - rated[0].elo;
    } else {
      const prevByMilestone = new Map(prevSeg.map((p) => [p.milestone, p]));
      const shared = rated.filter((p) => prevByMilestone.has(p.milestone!));
      if (shared.length) {
        shift = shared.reduce((s, p) => s + prevByMilestone.get(p.milestone!)!.elo - p.elo, 0) / shared.length;
      } else {
        const lastPrev = prevSeg[prevSeg.length - 1];
        const prevGap = nearest(lastPrev.milestone).elo - lastPrev.elo;
        shift = nearest(rated[0].milestone!).elo - prevGap - rated[0].elo;
      }
    }

    const after = prevSeg ? prevSeg[prevSeg.length - 1].milestone : -Infinity;
    const emit = rated.filter((p) => p.milestone! > after);
    if (!emit.length) continue;
    const seg: OutsidePoint[] = emit.map((p) => ({ milestone: p.milestone!, budget, elo: p.elo + shift, pm: p.pm }));
    out.push(...seg);
    prevSeg = seg;
  }
  return out.sort((a, b) => a.milestone - b.milestone);
}


// ---------------------------------------------------------------- 表现分：逐个对手看发挥

/**
 * 一名选手对一个对手的表现分：只看这一组对局，按得分率反推它该有多少分。和它的总分比，
 * 看对这个对手是正常发挥，还是明显偏强、偏弱。误差范围用得分率的精确二项区间（Clopper-Pearson）换算：
 * 画出来的是 95% 范围；要超出 99.8% 范围才算明显偏离（和漏斗图的两条控制线一样），
 * 一次看十几二十个对手，按 95% 判会平均冒出一个假的，几盘棋的对手也不会因为区间算窄而被误判。
 */
export interface ForestRow {
  /** 对手 */
  p: RatedPlayer;
  id: string;
  /** “象眼 每步 1 万节点” */
  name: string;
  t: Tally;
  score: number;
  /** 按双方总分预计的得分率 */
  expected: number;
  /** 表现分；全胜或全负时没有，为 null */
  perf: number | null;
  /** 约 95% 的范围；全负时没有下限，全胜时没有上限 */
  lo: number | null;
  hi: number | null;
  /** 表现分减总分，以及它的范围 */
  deviation: number | null;
  devLo: number | null;
  devHi: number | null;
  /** 范围整个落在总分的一侧：1 明显偏强，-1 明显偏弱，0 和总分一致 */
  side: -1 | 0 | 1;
  significant: boolean;
}

/** 二项分布 P(X ≤ k)：n 盘、每盘赢的概率 p。 */
function binomCdf(k: number, n: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  // 对数里累加，几百盘时 (1 − p)^n 不会下溢成 0
  const logs: number[] = [];
  let t = n * Math.log1p(-p);
  const step = Math.log(p) - Math.log1p(-p);
  for (let i = 0; i <= k; i++) {
    if (i > 0) t += Math.log((n - i + 1) / i) + step;
    logs.push(t);
  }
  const top = Math.max(...logs);
  return Math.min(1, Math.exp(top) * logs.reduce((s, v) => s + Math.exp(v - top), 0));
}

/** 得分率 score、games 盘的精确二项区间，置信度 1 − alpha。和棋算半盘：下界按向下取整、上界按向上取整，偏保守。 */
export function exactInterval(score: number, games: number, alpha: number): [number, number] {
  const k = score * games;
  const kLo = Math.floor(k + 1e-9), kHi = Math.ceil(k - 1e-9);
  const solve = (f: (p: number) => number) => {
    let a = 0, b = 1;
    for (let i = 0; i < 60; i++) { const m = (a + b) / 2; if (f(m) < 0) a = m; else b = m; }
    return (a + b) / 2;
  };
  const lo = kLo <= 0 ? 0 : solve((p) => 1 - binomCdf(kLo - 1, games, p) - alpha / 2);
  const hi = kHi >= games ? 1 : solve((p) => alpha / 2 - binomCdf(kHi, games, p));
  return [lo, hi];
}

/** 判明显偏离用的置信度：99.8%，约三个标准差。 */
export const FOREST_ALPHA = 0.002;

/** 对得分率 score 的对手 opp 下了 games 盘：表现分及范围（默认 95%）。 */
export function performance(opp: number, score: number, games: number, alpha = 0.05): { perf: number | null; lo: number | null; hi: number | null } {
  const [a, b] = exactInterval(score, games, alpha);
  const at = (s: number) => {
    const e = eloOf(s);
    return Number.isFinite(e) ? opp + e : null;
  };
  return { perf: at(score), lo: at(a), hi: at(b) };
}

/** me 的每个对手（不含自家各档、不含换下的旧权重），从强到弱。 */
export function forestRows(board: PublicBoard, me: RatedPlayer): ForestRow[] {
  const ref = me.elo;
  return [...me.records]
    .map(([id, t]) => ({ p: board.players.get(id), t }))
    .filter((r): r is { p: RatedPlayer; t: Tally } => !!r.p && r.p.engine !== me.engine && !r.p.retired && r.t.games > 0)
    .sort((a, b) => b.p.elo - a.p.elo)
    .map(({ p, t }): ForestRow => {
      const score = scoreOf(t);
      const { perf, lo, hi } = performance(p.elo, score, t.games);
      const strict = performance(p.elo, score, t.games, FOREST_ALPHA);
      const side = strict.lo !== null && strict.lo > ref ? 1 : strict.hi !== null && strict.hi < ref ? -1 : 0;
      const minus = (v: number | null) => (v === null ? null : v - ref);
      return {
        p, id: p.id, name: `${p.name} ${p.tag}`, t, score, expected: expected(ref - p.elo),
        perf, lo, hi, deviation: minus(perf), devLo: minus(lo), devHi: minus(hi), side, significant: side !== 0,
      };
    });
}

/** 偏离总分多少：有表现分时是它减总分；全胜、全负时是能确定的那一端。 */
export const forestGap = (r: ForestRow) => r.deviation ?? (r.side > 0 ? r.devLo : r.devHi) ?? 0;
/** 误差半宽；全胜、全负时为 null */
export const forestPm = (r: ForestRow) => (r.devLo !== null && r.devHi !== null ? (r.devHi - r.devLo) / 2 : null);

/** 写进结论的分数取整到十位，不显得比误差还精确。 */
const roughly = (v: number) => Math.max(10, Math.round(Math.abs(v) / 10) * 10);

/** 一句话结论：有几个对手和总分一致，偏离最大的两个是谁、差多少。 */
export function forestSummary(rows: ForestRow[]): string {
  if (!rows.length) return "";
  const off = rows.filter((r) => r.significant).sort((a, b) => Math.abs(forestGap(b)) - Math.abs(forestGap(a)));
  if (!off.length) return rows.length === 1 ? "对这个对手的表现和总分一致。" : "对每个对手的表现都和总分一致。";
  const one = (r: ForestRow) => {
    const word = r.side > 0 ? "强" : "弱";
    const pm = forestPm(r);
    if (pm === null) return `对${r.name}${r.side > 0 ? "全胜" : "全负"}，至少${word} ${roughly(forestGap(r))} 分`;
    return `对${r.name}明显偏${word}，约${word} ${roughly(forestGap(r))} 分（±${roughly(pm)}）`;
  };
  const ok = rows.length - off.length;
  const head = ok ? `对 ${rows.length} 个对手，${ok} 个和总分一致；` : "";
  const rest = off.length > 2 ? `；另有 ${off.length - 2} 个也明显偏离` : "";
  return `${head}${off.slice(0, 2).map(one).join("；")}${rest}。`;
}
