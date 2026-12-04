// 内部天梯：按里程碑评测的战绩给历代权重排分。纯函数。
//
// 对全部战绩做最大似然（Bradley–Terry，和棋算半盘）。
// 每个权重另加一盘虚拟和棋，避免全胜或全负时分数无穷大。最早的权重定为 0 分；还没有内战的棋种以最弱的外部档位为 0 分。
// 棋种之间没有共同对手，五子棋不同规则也不是同一盘棋，所以各排各的。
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

export interface Obs {
  first: number;
  second: number;
  games: number;
  score: number;
}
export const ELO = 400 / Math.LN10;
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

// Cholesky 分解。只更新同一列中的非零项，早期权重通常只连到附近几轮和少数外部档位。
function factor(info: Float64Array[]) {
  return info.map((row, col) => {
    const diagonal = Math.sqrt(row[col]);
    const below: { index: number; value: number }[] = [];
    for (let index = col + 1; index < info.length; index++) {
      if (info[index][col]) below.push({ index, value: info[index][col] / diagonal });
    }
    for (let i = 0; i < below.length; i++) {
      const { index, value } = below[i];
      for (let j = 0; j <= i; j++) info[index][below[j].index] -= value * below[j].value;
    }
    return { diagonal, below };
  });
}

type Factor = ReturnType<typeof factor>;

// 解 Lx=b，参数向量原地更新。
function forward(l: Factor, x: Float64Array) {
  for (let i = 0; i < l.length; i++) {
    x[i] /= l[i].diagonal;
    for (const { index, value } of l[i].below) x[index] -= value * x[i];
  }
  return x;
}

/** 前 nets 名选手各加一盘虚拟和棋；第 ref 名固定为 0。 */
export function fit(nets: number, size: number, obs: Obs[], ref: number) {
  const total = new Float64Array(size);
  for (const o of obs) {
    total[o.first] += o.games;
    total[o.second] += o.games;
  }
  const slot = (i: number) => i === ref ? -1 : i < ref ? i : i - 1;
  const rows = obs.map(o => {
    // 每份权重的一盘虚拟和棋，按实际盘数分摊给它的所有对手。
    const prior = (o.first < nets ? o.games / total[o.first] : 0) + (o.second < nets ? o.games / total[o.second] : 0);
    return { a: slot(o.first), b: slot(o.second), won: o.score * o.games + prior / 2,
      lost: (1 - o.score) * o.games + prior / 2, games: o.games + prior };
  });
  const theta = new Float64Array(size - 1);
  const information = (gradient: Float64Array) => {
    const lower = Array.from(theta, (_, i) => new Float64Array(i + 1));
    for (const { a, b, won, lost, games } of rows) {
      const diff = (theta[a] ?? 0) - (theta[b] ?? 0);
      const p = sigmoid(diff), q = sigmoid(-diff);
      const g = won * q - lost * p;
      const h = games * p * q;
      if (a >= 0) {
        gradient[a] += g;
        lower[a][a] += h;
      }
      if (b >= 0) {
        gradient[b] -= g;
        lower[b][b] += h;
      }
      if (a >= 0 && b >= 0) lower[Math.max(a, b)][Math.min(a, b)] -= h;
    }
    return factor(lower);
  };
  for (let iter = 0; iter < 200; iter++) {
    const step = new Float64Array(theta.length);
    const l = information(step);
    forward(l, step);
    for (let i = step.length - 1; i >= 0; i--) {
      for (const { index, value } of l[i].below) step[i] -= value * step[index];
      step[i] /= l[i].diagonal;
    }
    const largest = Math.max(...step.map(Math.abs));
    if (largest < 1e-9) break;
    const scale = Math.max(1, largest);
    for (let i = 0; i < theta.length; i++) theta[i] += step[i] / scale;
  }
  const l = information(new Float64Array(theta.length));
  const scores = Array.from({ length: size }, (_, i) => theta[slot(i)] ?? 0);
  /** 分数的线性组合 Σ wᵢθᵢ（权重和为 0）的方差 ‖L⁻¹w‖²，包含共同对手带来的协方差。 */
  const contrast = (weight: (i: number) => number) => {
    const delta = new Float64Array(theta.length);
    for (let i = 0; i < size; i++) if (i !== ref) delta[slot(i)] = weight(i);
    return forward(l, delta).reduce((sum, x) => sum + x * x, 0);
  };
  const variance = (i: number, base: number) => i === base ? 0 : contrast(k => k === i ? 1 : k === base ? -1 : 0);
  return { scores, variance, contrast };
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
  if (!nets.size) return { entries: [], unlinked: 0 };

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
  };
}

export interface CheckpointHistory {
  rule: string | null;
  points: NetEntry[];
}

export function checkpointHistory(run: RatedRun, pools: LadderPool[], getLadder: (pool: LadderPool) => Ladder = buildLadder): CheckpointHistory | null {
  let best: CheckpointHistory | null = null;
  for (const pool of pools) {
    const latest = pool.matches.findLast(m => m.run.id === run.id && m.match.kind === "internal");
    if (!latest) continue;
    const pointsFrom = (board: Ladder) => board.entries.filter((e): e is NetEntry =>
      e.kind === "net" && e.run.id === run.id && e.budget === latest.match.our_budget);
    const focus = netId(run, latest.milestone, latest.match.our_budget);
    let points = pointsFrom(getLadder(pool));
    if (!points.some(e => e.id === focus)) points = pointsFrom(buildLadder(pool, focus));
    if (points.length >= 2 && points.length > (best?.points.length ?? 0)) {
      best = { rule: pool.rule, points: points.sort((a, b) => a.milestone - b.milestone) };
    }
  }
  return best;
}
