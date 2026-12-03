// 天梯：把外部引擎的各个档位和我们评测过的权重放到同一把 Elo 尺子上。纯函数。
//
// 我们的权重之间没有直接对局，靠共同的外部对手联系起来：对所有战绩一起做最大似然（Bradley–Terry，和棋算半盘）。
// 每个权重另加一盘虚拟和棋，避免全胜或全负时分数无穷大。最弱的外部档位定为 0 分。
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
  matches: { run: RatedRun; milestone: number; match: EvalMatch }[];
}

/** 一个棋种一张榜；只收外部引擎的战绩。 */
export function ladderPools(runs: RatedRun[]): LadderPool[] {
  const pools = new Map<string, LadderPool>();
  for (const run of runs) {
    if (run.status === "archived") continue;
    for (const e of run.ratings)
      for (const match of e.matches) {
        if (match.kind !== "external" || match.games <= 0) continue;
        const rule = gameSpec(run.game)?.kind === "gomoku" ? match.rule : null;
        const key = `${run.game}|${rule ?? ""}`;
        if (!pools.has(key)) pools.set(key, { key, game: run.game, rule, matches: [] });
        pools.get(key)!.matches.push({ run, milestone: e.milestone, match });
      }
  }
  return [...pools.values()];
}

interface Obs {
  net: number;
  anchor: number;
  games: number;
  score: number;
}
const ELO = 400 / Math.LN10;
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** 解对称正定方程组，并给出逆矩阵；规模是外部档位数，很小。 */
function invert(a: number[][]): number[][] {
  const n = a.length;
  const m = a.map((row, i) => [...row, ...row.map((_, j) => Number(i === j))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    [m[c], m[p]] = [m[p], m[c]];
    const d = m[c][c];
    for (let j = 0; j < 2 * n; j++) m[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r][c];
      if (f) for (let j = 0; j < 2 * n; j++) m[r][j] -= f * m[c][j];
    }
  }
  return m.map((row) => row.slice(n));
}

/**
 * 牛顿法。每个权重只和外部档位相连，权重那一块是对角阵，先消去它，只需解档位数大小的方程组。
 * ref 是固定为 0 的档位。返回自然对数单位的分数和标准差。
 */
function fit(nets: number, anchors: number, obs: Obs[], ref: number) {
  const total = new Array<number>(nets).fill(0);
  for (const o of obs) total[o.net] += o.games;
  const rows = obs.map((o) => {
    const prior = o.games / total[o.net];
    const n = o.games + prior;
    return { ...o, n, s: (o.score * o.games + prior / 2) / n };
  });
  const free = [...Array(anchors).keys()].filter((a) => a !== ref);
  const slot = new Map(free.map((a, i) => [a, i]));
  const net = new Array<number>(nets).fill(0);
  const anc = new Array<number>(anchors).fill(0);
  let cov: number[][] = [];
  let diag: number[] = [];
  let cross: number[][] = [];
  for (let iter = 0; iter < 200; iter++) {
    const gn = new Array<number>(nets).fill(0);
    const ga = free.map(() => 0);
    diag = new Array<number>(nets).fill(0);
    cross = Array.from({ length: nets }, () => free.map(() => 0));
    const schur = free.map(() => free.map(() => 0));
    for (const o of rows) {
      const p = sigmoid(net[o.net] - anc[o.anchor]);
      const g = o.n * (o.s - p);
      const h = o.n * p * (1 - p);
      gn[o.net] += g;
      diag[o.net] += h;
      const k = slot.get(o.anchor);
      if (k === undefined) continue;
      ga[k] -= g;
      cross[o.net][k] += h;
      schur[k][k] += h;
    }
    const rhs = [...ga];
    for (let i = 0; i < nets; i++)
      for (let a = 0; a < free.length; a++) {
        if (!cross[i][a]) continue;
        rhs[a] += (cross[i][a] * gn[i]) / diag[i];
        for (let b = 0; b < free.length; b++) schur[a][b] -= (cross[i][a] * cross[i][b]) / diag[i];
      }
    cov = invert(schur);
    const da = cov.map((row) => row.reduce((s, v, j) => s + v * rhs[j], 0));
    const dn = net.map((_, i) => (gn[i] + cross[i].reduce((s, h, a) => s + h * da[a], 0)) / diag[i]);
    const big = Math.max(...[...da, ...dn].map(Math.abs));
    const step = big > 1 ? 1 / big : 1; // 一步最多走 1 个自然对数单位，避免跑飞
    da.forEach((d, i) => (anc[free[i]] += step * d));
    dn.forEach((d, i) => (net[i] += step * d));
    if (big < 1e-9) break;
  }
  const netSd = net.map((_, i) => {
    const w = cross[i].map((h) => h / diag[i]);
    const shared = w.reduce((s, wa, a) => s + wa * w.reduce((t, wb, b) => t + wb * cov[a][b], 0), 0);
    return Math.sqrt(1 / diag[i] + shared);
  });
  const ancSd = anc.map((_, a) => (a === ref ? 0 : Math.sqrt(cov[slot.get(a)!][slot.get(a)!])));
  return { net, anc, netSd, ancSd };
}

/** 先剔除不可信的，再比误差下限，和训练线页的“最强”同一条规则。 */
function strongest(list: NetEntry[]): NetEntry | null {
  const sure = list.filter((e) => e.confident);
  return sure.length ? sure.reduce((a, b) => (b.elo - b.pm > a.elo - a.pm ? b : a)) : null;
}

const anchorId = (m: EvalMatch) => `${m.anchor}|${m.anchor_budget ?? ""}`;

export function buildLadder(pool: LadderPool): Ladder {
  const nets = new Map<string, { run: RatedRun; milestone: number; budget: number | null }>();
  const anchors = new Map<string, { name: string; budget: number | null }>();
  const pairs = new Map<string, { net: string; anchor: string; rec: Omit<LadderRecord, "opponent"> }>();
  for (const { run, milestone, match: m } of pool.matches) {
    const net = `${run.id}|${milestone}|${m.our_budget ?? ""}`;
    const anchor = anchorId(m);
    nets.set(net, { run, milestone, budget: m.our_budget });
    anchors.set(anchor, { name: m.anchor, budget: m.anchor_budget });
    const key = `${net}>${anchor}`;
    const old = pairs.get(key)?.rec;
    const add = (a: number | null | undefined, b: number | null) => (a === null || b === null ? null : (a ?? 0) + b);
    const games = (old?.games ?? 0) + m.games;
    pairs.set(key, {
      net,
      anchor,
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

  // 只有连在一起的战绩才能比较，取权重最多的那一块
  const parent = new Map<string, string>([...nets.keys(), ...anchors.keys()].map((k) => [k, k]));
  const root = (k: string): string => {
    while (parent.get(k) !== k) k = parent.get(k)!;
    return k;
  };
  for (const p of pairs.values()) parent.set(root(p.net), root(p.anchor));
  const size = new Map<string, number>();
  for (const k of nets.keys()) size.set(root(k), (size.get(root(k)) ?? 0) + 1);
  const main = [...size].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  const netIds = [...nets.keys()].filter((k) => root(k) === main);
  const ancIds = [...anchors.keys()].filter((k) => root(k) === main);
  const ni = new Map(netIds.map((k, i) => [k, i]));
  const ai = new Map(ancIds.map((k, i) => [k, i]));
  const used = [...pairs.values()].filter((p) => ni.has(p.net));
  const obs = used.map((p) => ({
    net: ni.get(p.net)!,
    anchor: ai.get(p.anchor)!,
    games: p.rec.games,
    score: p.rec.score,
  }));
  const first = fit(netIds.length, ancIds.length, obs, 0);
  const weakest = first.anc.indexOf(Math.min(...first.anc));
  const r = weakest === 0 ? first : fit(netIds.length, ancIds.length, obs, weakest);

  const collect = (side: "net" | "anchor", id: string) =>
    used
      .filter((p) => p[side] === id)
      .map((p) => ({ opponent: side === "net" ? p.anchor : p.net, ...p.rec }));
  const sum = (records: LadderRecord[]) => records.reduce((s, x) => s + x.games, 0);

  const entries: LadderEntry[] = ancIds.map((id, i) => {
    const records = collect("anchor", id);
    return {
      kind: "anchor",
      id,
      ...anchors.get(id)!,
      elo: r.anc[i] * ELO,
      pm: 2 * r.ancSd[i] * ELO,
      games: sum(records),
      records,
    };
  });
  const rated = netIds.map((id, i): NetEntry => {
    const records = collect("net", id);
    const games = sum(records);
    const pm = 2 * r.netSd[i] * ELO;
    return {
      kind: "net",
      id,
      ...nets.get(id)!,
      elo: r.net[i] * ELO,
      pm,
      games,
      records,
      confident: games >= MIN_GAMES && pm <= MAX_TWO_SIGMA,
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
