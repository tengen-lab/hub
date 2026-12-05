// 内部天梯：按里程碑评测的战绩给历代权重排分。纯函数。
//
// 对全部战绩做最大似然（Bradley–Terry，和棋算半盘）。
// 每个权重另加一盘虚拟和棋，避免全胜或全负时分数无穷大。最早的权重定为 0 分；还没有内战的棋种以最弱的外部档位为 0 分。
// 棋种之间没有共同对手，五子棋不同规则也不是同一盘棋，所以各排各的。
import { ELO, fit, type Obs } from "../src/bradley-terry";
import { gameSpec } from "./boards";
import { MAX_TWO_SIGMA, MIN_GAMES } from "./strength";
import type { EvalMatch, RatedRun } from "./types";

export interface LadderRecord {
  opponent: string;
  games: number;
  score: number;
  wins: number | null;
  draws: number | null;
  losses: number | null;
}
interface Entry {
  id: string;
  elo: number;
  /** 约 95% 的误差半宽；0 分基准没有误差 */
  pm: number;
  games: number;
  records: LadderRecord[];
}
export interface AnchorEntry extends Entry {
  kind: "anchor";
  name: string;
  budget: number | null;
}
export interface NetEntry extends Entry {
  kind: "net";
  run: RatedRun;
  milestone: number;
  budget: number | null;
  confident: boolean;
  /** 这条训练线里最强 / 最新 */
  best: boolean;
  latest: boolean;
  /** 全榜最强的权重 */
  top: boolean;
}
export type LadderEntry = AnchorEntry | NetEntry;
export interface Ladder {
  /** 从高到低 */
  entries: LadderEntry[];
  /** 和其他选手没有共同对手、排不进来的权重数 */
  unlinked: number;
  /** 两名选手分数差的约 95% 误差半宽。不能用各自的误差相加：它们有共同的对手。 */
  gap(a: string, b: string): number;
}
export interface LadderPool {
  key: string;
  game: string;
  rule: string | null;
  /** 只按内战排的榜属于一条训练线；null 是几条线一起按对外部引擎的战绩排 */
  run: RatedRun | null;
  matches: { run: RatedRun; milestone: number; match: EvalMatch }[];
}

/**
 * 五子棋按规则分开。权重只和同一条线的权重下内战，所以有内战的线各自一张榜，不再看它对外部引擎的战绩；
 * 还没有内战的线靠共同的外部对手排在一起。
 */
export function ladderPools(runs: RatedRun[]): LadderPool[] {
  const pools = new Map<string, LadderPool>();
  const internal = (e: { milestone: number }, m: EvalMatch) => m.kind === "internal" && m.opponent_milestone !== undefined && m.opponent_milestone < e.milestone;
  for (const run of runs) {
    if (run.status === "archived") continue;
    const ruleOf = (m: EvalMatch) => gameSpec(run.game)?.kind === "gomoku" ? m.rule : null;
    const played = run.ratings.flatMap((e) => e.matches.filter((m) => m.games > 0).map((match) => ({ e, match })));
    const own = new Set(played.filter(({ e, match }) => internal(e, match)).map(({ match }) => ruleOf(match)));
    for (const { e, match } of played) {
      const rule = ruleOf(match);
      if (own.has(rule) ? !internal(e, match) : match.kind !== "external") continue;
      const key = `${run.game}|${rule ?? ""}${own.has(rule) ? `|${run.id}` : ""}`;
      if (!pools.has(key)) pools.set(key, { key, game: run.game, rule, run: own.has(rule) ? run : null, matches: [] });
      pools.get(key)!.matches.push({ run, milestone: e.milestone, match });
    }
  }
  return [...pools.values()];
}

/** 先剔除不可信的，再比误差下限，和训练线页的“最强”同一条规则。 */
function strongest(list: NetEntry[]): NetEntry | null {
  const sure = list.filter((e) => e.confident);
  return sure.length ? sure.reduce((a, b) => (b.elo - b.pm > a.elo - a.pm ? b : a)) : null;
}

const anchorId = (m: EvalMatch) => `${m.anchor}|${m.anchor_budget ?? ""}`;
const netId = (run: RatedRun, milestone: number, budget: number | null) => `${run.id}|${milestone}|${budget ?? ""}`;

export function buildLadder(pool: LadderPool, focusNet?: string): Ladder {
  const nets = new Map<string, { run: RatedRun; milestone: number; budget: number | null }>();
  const anchors = new Map<string, { name: string; budget: number | null }>();
  const pairs = new Map<string, { first: string; second: string; rec: Omit<LadderRecord, "opponent"> }>();
  for (const { run, milestone, match: m } of pool.matches) {
    const first = netId(run, milestone, m.our_budget);
    nets.set(first, { run, milestone, budget: m.our_budget });
    let second: string;
    if (m.opponent_milestone !== undefined) {
      second = netId(run, m.opponent_milestone, m.anchor_budget);
      nets.set(second, { run, milestone: m.opponent_milestone, budget: m.anchor_budget });
    } else {
      second = anchorId(m);
      anchors.set(second, { name: m.anchor, budget: m.anchor_budget });
    }
    const key = JSON.stringify([first, second]);
    const old = pairs.get(key)?.rec;
    const add = (a: number | null | undefined, b: number | null) => (a === null || b === null ? null : (a ?? 0) + b);
    const games = (old?.games ?? 0) + m.games;
    pairs.set(key, {
      first,
      second,
      rec: {
        games,
        score: ((old?.score ?? 0) * (old?.games ?? 0) + m.score * m.games) / games,
        wins: add(old?.wins, m.wins),
        draws: add(old?.draws, m.draws),
        losses: add(old?.losses, m.losses),
      },
    });
  }
  if (!nets.size) return { entries: [], unlinked: 0, gap: () => 0 };

  // 只有连在一起的战绩才能比较。优先选有外部档位的一组，再比较权重数。
  const parent = new Map<string, string>([...nets.keys(), ...anchors.keys()].map(k => [k, k]));
  const root = (k: string): string => {
    while (parent.get(k) !== k) {
      const next = parent.get(parent.get(k)!)!;
      parent.set(k, next);
      k = next;
    }
    return k;
  };
  for (const p of pairs.values()) parent.set(root(p.first), root(p.second));
  const size = new Map<string, number>();
  for (const k of nets.keys()) {
    const group = root(k);
    size.set(group, (size.get(group) ?? 0) + 1);
  }
  const anchored = new Set([...anchors.keys()].map(root));
  const main = focusNet && nets.has(focusNet) ? root(focusNet) : [...size].reduce((a, b) => {
    const external = Number(anchored.has(b[0])) - Number(anchored.has(a[0]));
    return (external || b[1] - a[1]) > 0 ? b : a;
  })[0];
  const netIds = [...nets.keys()].filter(k => root(k) === main).sort((a, b) => nets.get(a)!.milestone - nets.get(b)!.milestone);
  const ancIds = [...anchors.keys()].filter(k => root(k) === main);
  const ids = [...netIds, ...ancIds];
  const index = new Map(ids.map((k, i) => [k, i]));
  const records: LadderRecord[][] = ids.map(() => []);
  const obs: Obs[] = [];
  for (const { first, second, rec } of pairs.values()) {
    const a = index.get(first), b = index.get(second);
    if (a === undefined || b === undefined) continue;
    obs.push({ first: a, second: b, games: rec.games, score: rec.score });
    records[a].push({ opponent: second, ...rec });
    records[b].push({ opponent: first, ...rec, score: 1 - rec.score, wins: rec.losses, losses: rec.wins });
  }

  const ref = ancIds.length ? netIds.length : 0;
  const { scores, variance, contrast } = fit(netIds.length, ids.length, obs, ref);
  let base = ref;
  for (let i = ref + 1; ancIds.length && i < ids.length; i++) if (scores[i] < scores[base]) base = i;
  const entry = (id: string): Entry => {
    const i = index.get(id)!;
    // 历代权重之间的误差相对全体平均；以最早的权重为准，会把它自己的误差算到每一个权重头上。
    const spread = ancIds.length ? variance(i, base) : contrast((k) => Number(k === i) - 1 / ids.length);
    return { id, elo: (scores[i] - scores[base]) * ELO, pm: 2 * Math.sqrt(spread) * ELO,
      games: records[i].reduce((s, r) => s + r.games, 0), records: records[i] };
  };
  const entries: LadderEntry[] = ancIds.map(id => ({ kind: "anchor", ...anchors.get(id)!, ...entry(id) }));
  const rated = netIds.map((id): NetEntry => {
    const result = entry(id);
    return {
      ...result,
      kind: "net",
      ...nets.get(id)!,
      confident: result.games >= MIN_GAMES && result.pm <= MAX_TWO_SIGMA,
      best: false,
      latest: false,
      top: false,
    };
  });
  // 每条训练线、每档算力各自标出最强和最新
  const groups = new Map<string, NetEntry[]>();
  for (const e of rated) {
    const k = `${e.run.id}|${e.budget ?? ""}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  for (const list of groups.values()) {
    list.reduce((a, b) => (b.milestone > a.milestone ? b : a)).latest = true;
    const best = strongest(list);
    if (best) best.best = true;
  }
  for (const b of new Set(rated.map((e) => e.budget))) {
    const top = strongest(rated.filter((e) => e.budget === b));
    if (top) top.top = true;
  }
  return {
    entries: [...entries, ...rated].sort((a, b) => b.elo - a.elo),
    unlinked: nets.size - netIds.length,
    gap: (a, b) => 2 * Math.sqrt(variance(index.get(a)!, index.get(b)!)) * ELO,
  };
}

export interface CheckpointHistory {
  rule: string | null;
  points: NetEntry[];
  gap: Ladder["gap"];
}

/**
 * 一条线历代权重的内部分数。评测换过每步评估次数时，每档各自一张榜（不同档的对局不能互相比），
 * 新一档最早几次评测的对手是上一档评测过的权重，同一轮的权重在两档里都有分：按这些共同的轮次把新一段平移接到旧一段后面。
 * 接不上（没有共同的轮次）时只画最新一档。
 */
export function checkpointHistory(run: RatedRun, pools: LadderPool[], getLadder: (pool: LadderPool) => Ladder = buildLadder): CheckpointHistory | null {
  let best: CheckpointHistory | null = null;
  for (const pool of pools) {
    const own = pool.matches.filter(m => m.run.id === run.id && m.match.kind === "internal");
    if (!own.length) continue;
    // 每档最后一次评测，按出现先后排
    const lastOf = new Map<number | null, (typeof own)[number]>();
    for (const m of own) {
      lastOf.delete(m.match.our_budget);
      lastOf.set(m.match.our_budget, m);
    }
    const segments = [...lastOf.values()].sort((a, b) => a.milestone - b.milestone).map((latest) => {
      const pointsFrom = (board: Ladder) => board.entries.filter((e): e is NetEntry =>
        e.kind === "net" && e.run.id === run.id && e.budget === latest.match.our_budget);
      const focus = netId(run, latest.milestone, latest.match.our_budget);
      let board = getLadder(pool);
      if (!pointsFrom(board).some(e => e.id === focus)) board = buildLadder(pool, focus);
      return { points: pointsFrom(board).sort((a, b) => a.milestone - b.milestone), board };
    });
    let points = segments[0].points;
    const owner = new Map(points.map(p => [p.id, segments[0].board]));
    // 跨段的分差经过接缝那一轮：两段各自的误差合起来
    const bridges: { from: NetEntry; to: NetEntry }[] = [];
    for (const seg of segments.slice(1)) {
      const byMilestone = new Map(points.map(p => [p.milestone, p]));
      const shared = seg.points.filter(p => byMilestone.has(p.milestone));
      if (!shared.length) {
        points = seg.points;
        owner.clear();
        bridges.length = 0;
        for (const p of points) owner.set(p.id, seg.board);
        continue;
      }
      const shift = shared.reduce((s, p) => s + byMilestone.get(p.milestone)!.elo - p.elo, 0) / shared.length;
      const last = Math.max(...points.map(p => p.milestone));
      const bridge = shared.reduce((a, b) => (b.milestone > a.milestone ? b : a));
      bridges.push({ from: byMilestone.get(bridge.milestone)!, to: { ...bridge, elo: bridge.elo + shift } });
      const added = seg.points.filter(p => p.milestone > last).map(p => ({ ...p, elo: p.elo + shift }));
      for (const p of [...added, bridge]) owner.set(p.id, seg.board);
      points = [...points, ...added];
    }
    const segmentOf = (id: string) => owner.get(id);
    const gap = (a: string, b: string): number => {
      const sa = segmentOf(a), sb = segmentOf(b);
      if (!sa || !sb) return 0;
      if (sa === sb) return sa.gap(a, b);
      // a 在前一段、b 在后一段：a → 接缝（旧档）+ 接缝（新档）→ b，两段的对局互相独立
      const [early, late] = points.findIndex(p => p.id === a) < points.findIndex(p => p.id === b) ? [a, b] : [b, a];
      const link = bridges.find(l => segmentOf(l.to.id) === segmentOf(late)) ?? bridges.at(-1)!;
      const before = gap(early, link.from.id), after = segmentOf(late)!.gap(link.to.id, late);
      return Math.sqrt(before ** 2 + after ** 2);
    };
    if (points.length >= 2 && points.length > (best?.points.length ?? 0)) {
      best = { rule: pool.rule, points, gap };
    }
  }
  return best;
}
