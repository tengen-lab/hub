// 示例实况预览的数据。全部是编造的演示数据，只在用户主动打开预览时使用，
// 绝不与真实接口的返回混排。结构与 GET /api/v1/dashboard/overview、/api/v1/runs/:id 及其 /timing、/games 一致。

import { DEMO_GAMES, type DemoGameKey } from "./demo-games";
import type {
  ClusterNode,
  Contributor,
  EvalMatch,
  EvalRow,
  FinishedTask,
  LeaseRow,
  Notice,
  NoticeKind,
  Overview,
  RatedRun,
  RoundMetric,
  RunDetail,
  RunGames,
  RunTiming,
  SampleGame,
  WorkerRole,
} from "./types";

/** from / to 是首末里程碑的期望得分率，draw 是五五开时的和棋率。 */
interface AnchorConf extends Pick<
  EvalMatch,
  "anchor" | "kind" | "our_budget" | "anchor_budget" | "rule" | "games"
> {
  draw: number;
  from: number;
  to: number;
}
interface RunConf {
  id: string;
  seed: number;
  title: string;
  game: string;
  arm: string;
  status: RatedRun["status"];
  priority: number;
  round: number;
  target: number;
  milestone: number;
  startedH: number;
  endH?: number;
  evalsPerRound: number;
  evalsPerGame: number;
  rowsPerGame: number;
  flopsPerEval: number;
  policy: [number, number];
  value: [number, number];
  wall: number;
  shards: number;
  gpuHours: number;
  evaluator: string;
  sha: string;
  bumps?: { at: number; size: number; decay: number }[];
  stalls?: number[];
  /** 让最后几个里程碑回落，用来演示“最新 ≠ 最强” */
  dips?: { from: number; size: number }[];
  /** 最后一次评测只有这么多盘 */
  thin?: number;
  /** 最后一个里程碑还在评测 */
  pending?: boolean;
  anchors: AnchorConf[];
  samples: Record<number, DemoGameKey[]>;
  notices?: { kind: NoticeKind; round: number; body: string }[];
  leases: LeaseRow[];
}
export interface DemoData {
  overview: Overview;
  details: Record<string, RunDetail>;
  /** 资源页另取的每轮用时和机器速度 */
  timing: Record<string, RunTiming>;
  /** 棋谱页、棋力页另取的样局 */
  games: Record<string, RunGames>;
}

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

let cache: DemoData | null = null;

export const isDemoId = (id: string) => id.startsWith("demo-");

export function demoData(): DemoData {
  if (cache) return cache;
  const now = Date.now();
  const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3600e3).toISOString();
  const details: Record<string, RunDetail> = {};
  const timing: Record<string, RunTiming> = {};
  const gamesOf: Record<string, RunGames> = {};

  function record(key: DemoGameKey, id: string, n: number): SampleGame {
    return { game_id: `${id}_g${n}`, opponent: "示例对手（脚本）", ...DEMO_GAMES[key] };
  }

  function makeRun(c: RunConf): RatedRun {
    const r = rng(c.seed);
    const startedH = c.startedH;
    const endH = c.endH || 0.3;
    const hourAt = (round: number) => startedH - ((startedH - endH) * round) / c.round;
    const metrics: RoundMetric[] = [];
    const timed: RunTiming["rounds"] = [];
    let evals = 0;
    let games = 0;
    let rows = 0;
    let flops = 0;
    for (let i = 1; i <= c.round; i++) {
      const t = i / c.round;
      const bump = (c.bumps || []).reduce(
        (a, b) => a + (i >= b.at ? b.size * Math.exp(-(i - b.at) / b.decay) : 0),
        0,
      );
      const policy =
        c.policy[1] + (c.policy[0] - c.policy[1]) * Math.exp(-4.2 * t) + bump * 0.7 + gauss(r) * 0.022;
      const value =
        c.value[1] + (c.value[0] - c.value[1]) * Math.exp(-3.1 * t) + bump * 0.3 + gauss(r) * 0.012;
      const add = i === 1 ? 0 : Math.round(c.evalsPerRound * (0.97 + r() * 0.06));
      const g = Math.round(add / c.evalsPerGame);
      evals += add;
      games += g;
      rows += g * c.rowsPerGame;
      flops += add * c.flopsPerEval;
      const stall = (c.stalls || []).includes(i) ? 2.4 : 1;
      metrics.push({
        round: i,
        evals_added: add,
        total_evals: evals,
        games_added: g,
        rows_added: g * c.rowsPerGame,
        samples_trained: Math.min(65536, 4 * g * c.rowsPerGame),
        flops_added: add * c.flopsPerEval,
        total_flops: flops,
        loss_total: policy + value,
        loss_policy: policy,
        loss_value: value,
        wall_sec: c.wall * (0.94 + r() * 0.12) * stall,
        shards_ingested: Math.max(1, c.shards + Math.round(gauss(r) * 0.8)),
        created_at: iso(hourAt(i)),
        ...(c.id === "demo-gm15" && i > c.round - 10 ? { telemetry: {
          learning: { grad_norm: 0.8 + r() * 0.3, lr: 2.5e-4, weight_norm: 400 + i / 10, steps: 128, avg_game_length: 60 + r() * 4, max_deviation_ratio: 0.1, model_age: 1 + r() },
          rows: { node_demo2: 8000 },
        } } : {}),
      });
      if (c.id === "demo-gm15" && i > c.round - 10) timed.push({ round: i, phases: {
        wait: 0, verify: 12, train: 57, transfer: 8, other: 14,
        other_parts: { diag: 11.5, metrics: 0.4, setup: 0.2, cleanup: 0.8, publish: 0.1, load_model: 0.1, unlisted: 0.9 },
        ...(i % 4 === 0 ? { wait_predecessor: 6 } : {}),
      } });
    }

    const evalRows: EvalRow[] = [];
    for (let m = c.milestone; m <= c.round; m += c.milestone) {
      const t = m / c.round;
      const pendingNow = c.pending && m + c.milestone > c.round;
      const matches: EvalMatch[] = pendingNow
        ? []
        : c.anchors.map((a) => {
            const z = 1 / (1 + Math.exp(-7 * (t - 0.45)));
            const logit = (p: number) => Math.log(p / (1 - p));
            let l = logit(a.from) + (logit(a.to) - logit(a.from)) * z;
            for (const d of c.dips || []) if (m >= d.from) l -= d.size;
            const p = 1 / (1 + Math.exp(-l));
            const n = c.thin && m + c.milestone > c.round ? c.thin : a.games;
            const draws = Math.round(n * a.draw * 4 * p * (1 - p));
            const score = Math.max(0, Math.min(1, p + gauss(r) * Math.sqrt((p * (1 - p)) / n) * 0.8));
            const wins = Math.max(0, Math.min(n - draws, Math.round(score * n - draws / 2)));
            return {
              anchor: a.anchor,
              kind: a.kind,
              our_budget: a.our_budget,
              anchor_budget: a.anchor_budget,
              rule: a.rule,
              games: n,
              wins,
              draws,
              losses: n - wins - draws,
              score: (wins + draws / 2) / n,
            };
          });
      if (c.id === "demo-xq" && !pendingNow) {
        for (const offset of [1, 4]) {
          const opponent_milestone = m - offset * c.milestone;
          if (opponent_milestone < c.milestone) continue;
          const games = 40, draws = 8;
          const wins = Math.min(30, 16 + offset * 2 + Math.round(t * 5 + gauss(r) * 2));
          matches.push({ anchor: `Checkpoint r${opponent_milestone}`, opponent_milestone, kind: "internal",
            our_budget: 64, anchor_budget: 64, rule: null, games, wins, draws, losses: games - wins - draws,
            score: (wins + draws / 2) / games });
        }
      }
      const samples = (c.samples[m] || []).map((k, i) => record(k, `${c.id}_m${m}`, i + 1));
      evalRows.push({
        id: evalRows.length + 1,
        milestone: m,
        status: pendingNow ? "running" : "completed",
        completed_at: pendingNow ? null : iso(Math.max(0.2, hourAt(m) - 0.6)),
        evaluator_owner: pendingNow ? null : c.evaluator,
        matches,
      });
      if (!pendingNow) (gamesOf[c.id] ??= { rounds: [] }).rounds.push({ milestone: m, completed_at: evalRows.at(-1)!.completed_at, games: samples });
    }

    const last = metrics[metrics.length - 1];
    const shardEvals = Math.round(c.evalsPerRound / c.shards);
    const run: RatedRun = {
      id: c.id,
      title: c.title,
      game: c.game,
      arm: c.arm,
      seed: 17,
      status: c.status,
      current_round: c.round,
      target_rounds: c.target,
      samples_per_round: 65536, reuse: 4,
      total_samples_trained: metrics.reduce((n,m) => n + m.samples_trained, 0),
      milestone_interval: c.milestone,
      max_model_lag_rounds: 4,
      total_evals: evals,
      total_games: games,
      total_rows: rows,
      total_flops: flops,
      latest_actor_model_sha256: c.sha,
      created_at: iso(startedH),
      updated_at: last.created_at,
      ratings: evalRows.map((e) => ({
        milestone: e.milestone,
        status: e.status,
        completed_at: e.completed_at,
        matches: e.matches,
      })),
    };
    const notices = (c.notices || [])
      .map((n, i): Notice => ({
        id: c.priority * 100 + i,
        run_id: c.id,
        run_title: c.title,
        kind: n.kind,
        round: n.round,
        body: n.body,
        author_name: n.kind === "restart" || n.kind === "preemption" ? null : "示例管理员",
        occurred_at: iso(hourAt(n.round)),
        created_at: iso(hourAt(n.round)),
      }))
      .sort((a, b) => (a.occurred_at < b.occurred_at ? 1 : -1));
    const gpuSec = c.gpuHours * 3600;
    const live = c.status === "active";
    gamesOf[c.id] ??= { rounds: [] };
    timing[c.id] = {
      rounds: timed,
      rates: timed.length ? [{ node_id: "node_demo1", role: "learner", rate: 24 }, { node_id: "node_demo2", role: "actor", rate: 9820 }] : [],
    };
    details[c.id] = {
      run,
      metrics,
      evals: evalRows,
      notices,
      recent_shards: Array.from({ length: live ? 10 : 6 }, (_, i) => ({
        id: `sh_demo${(c.seed * 100 + i).toString(16)}`,
        model_round: c.round - (i > 6 ? 1 : 0),
        evals_spent: shardEvals,
        games_count: Math.round(shardEvals / c.evalsPerGame),
        rows_count: Math.round((shardEvals / c.evalsPerGame) * c.rowsPerGame),
        status: live && i < 3 ? "pending" : i === 5 ? "quarantined" : "consumed",
        quarantine_reason: i === 5 ? "stale_on_arrival" : null,
        consumed_in_round: live && i < 3 ? null : c.round,
        created_at: iso(endH + i * 0.22),
        node_name: ["spin-a100-01", "lab-2080ti-a", "wsl-4090"][i % 3],
      })),
      active_leases: live ? c.leases : [],
      ...(live ? { supply: {
        pending_rows: 7210,
        in_flight_rows: 33120,
        limit_rows: 110000,
        needed_rows: 16384,
        round_seconds: c.wall,
        shard_seconds: 86,
      } } : {}),
      usage: {
        lease_seconds: gpuSec,
        breakdown: [
          { role: "actor", status: "completed", leases: c.round * c.shards, seconds: gpuSec * 0.71 },
          { role: "actor", status: "expired", leases: 9, seconds: gpuSec * 0.02 },
          { role: "learner", status: "completed", leases: c.round, seconds: gpuSec * 0.21 },
          { role: "learner", status: "failed", leases: (c.stalls || []).length, seconds: gpuSec * 0.01 },
          { role: "evaluator", status: "completed", leases: evalRows.length, seconds: gpuSec * 0.05 },
        ],
        cost: { gpu_hour_rate: 2.2, currency: "CNY", basis: "示例单价", estimated: c.gpuHours * 2.2 },
      },
    };
    return run;
  }

  const rapfi = (budget: number, rule: string, from: number, to: number): AnchorConf => ({
    anchor: "Rapfi",
    kind: "external",
    anchor_budget: budget,
    our_budget: 64,
    rule,
    draw: 0.06,
    from,
    to,
    games: 100,
  });
  const allRuns = [
    makeRun({
      id: "demo-gm15",
      seed: 41,
      title: "五子棋 b6c512",
      game: "gomoku15_multirule",
      arm: "GM15_b6c512",
      status: "active",
      priority: 30,
      round: 188,
      target: 0,
      milestone: 8,
      startedH: 12.2 * 24,
      evalsPerRound: 2097152,
      evalsPerGame: 1180,
      rowsPerGame: 31,
      flopsPerEval: 3.1e9,
      policy: [4.9, 1.62],
      value: [0.98, 0.41],
      wall: 1480,
      shards: 8,
      gpuHours: 1126,
      evaluator: "星位",
      sha: "9c41e07b2d5f8a66",
      bumps: [
        { at: 121, size: 0.42, decay: 9 },
        { at: 170, size: 0.2, decay: 14 },
      ],
      stalls: [67, 121],
      dips: [{ from: 176, size: 0.42 }],
      thin: 24,
      anchors: [
        rapfi(1024, "freestyle", 0.02, 0.69),
        rapfi(256, "freestyle", 0.06, 0.88),
        rapfi(4096, "freestyle", 0.005, 0.38),
        rapfi(1024, "standard", 0.02, 0.65),
        rapfi(256, "standard", 0.05, 0.86),
        rapfi(1024, "renju", 0.015, 0.61),
        rapfi(256, "renju", 0.04, 0.84),
      ],
      samples: { 168: ["gmB", "gmW"], 184: ["gmW", "gmB"] },
      notices: [
        {
          kind: "hyperparam",
          round: 170,
          body: "把策略温度从 1.0 降到 0.8，想让对局更果断。之后两次评测的胜率都掉了，正在判断是这次改动的问题还是正常波动，暂时不把新权重标为最强。",
        },
        {
          kind: "opening_book",
          round: 121,
          body: "三种规则的开局库从各 200 个换成各 1,000 个平衡开局。新开局网络没见过，损失会先跳高再回落，这是预期现象，不是训练坏了。",
        },
        {
          kind: "preemption",
          round: 67,
          body: "云端显卡被平台收回，学习节点停了约 50 分钟。从第 66 轮检查点恢复，没有丢数据，这一轮的耗时偏高就是这个原因。",
        },
        {
          kind: "data",
          round: 30,
          body: "发现一台节点提交的棋谱里有重复对局，已隔离 4 个分片，未进入训练。",
        },
      ],
      leases: [
        {
          id: "lease_demo1",
          node_id: "node_demo1",
          role: "learner",
          status: "leased",
          model_round: 189,
          milestone: null,
          last_evals_done: 0,
          last_games_done: 0,
          last_sps: 0,
          leased_at: iso(0.2),
          heartbeat_at: iso(0.002),
          node_name: "spin-a100-01",
        },
        {
          id: "lease_demo2",
          node_id: "node_demo2",
          role: "actor",
          status: "leased",
          model_round: 188,
          milestone: null,
          last_evals_done: 148200,
          last_games_done: 126,
          last_sps: 9820,
          leased_at: iso(0.1),
          heartbeat_at: iso(0.003),
          node_name: "wsl-4090",
        },
      ],
    }),
    makeRun({
      id: "demo-gm15s",
      seed: 23,
      title: "五子棋 b4c384",
      game: "gomoku15_multirule",
      arm: "GM15_b4c384",
      status: "paused",
      priority: 25,
      round: 120,
      target: 0,
      milestone: 8,
      startedH: 15 * 24,
      endH: 3 * 24,
      evalsPerRound: 1048576,
      evalsPerGame: 1180,
      rowsPerGame: 31,
      flopsPerEval: 1.4e9,
      policy: [4.9, 1.83],
      value: [0.98, 0.47],
      wall: 820,
      shards: 4,
      gpuHours: 342,
      evaluator: "小目",
      sha: "77aa0c3e51d9b204",
      anchors: [
        rapfi(1024, "freestyle", 0.02, 0.47),
        rapfi(256, "freestyle", 0.06, 0.74),
        rapfi(4096, "freestyle", 0.005, 0.2),
        rapfi(1024, "renju", 0.015, 0.4),
        rapfi(256, "renju", 0.04, 0.69),
      ],
      samples: { 120: ["gmB"] },
      leases: [],
    }),
    makeRun({
      id: "demo-xq",
      seed: 77,
      title: "象棋 b3c320",
      game: "xiangqi",
      arm: "XQ_b3c320",
      status: "active",
      priority: 20,
      round: 101,
      target: 0,
      milestone: 8,
      startedH: 7.6 * 24,
      evalsPerRound: 1048576,
      evalsPerGame: 5200,
      rowsPerGame: 84,
      flopsPerEval: 1.7e9,
      policy: [5.6, 2.31],
      value: [0.94, 0.62],
      wall: 1120,
      shards: 4,
      gpuHours: 418,
      evaluator: "楚河",
      sha: "51b8d0c9e37a42f1",
      bumps: [{ at: 58, size: 0.3, decay: 6 }],
      stalls: [58],
      pending: true,
      anchors: [{
        anchor: "Pikafish", kind: "external", anchor_budget: 1, our_budget: 64, rule: null,
        draw: 0, from: 0.00001, to: 0.00001, games: 100,
      }],
      samples: { 88: ["xqR", "xqB"] },
      notices: [
        {
          kind: "restart",
          round: 58,
          body: "学习节点因显存不足崩溃了一次。把每批局面数从 1,024 降到 768 后重启，从第 57 轮继续训练。",
        },
        {
          kind: "eval",
          round: 40,
          body: "评测改用不平衡开局。之前从初始局面下，几乎全是和棋，分不出强弱。这次改动前后的胜率不要直接比。",
        },
      ],
      leases: [
        {
          id: "lease_demo3",
          node_id: "node_demo4",
          role: "evaluator",
          status: "leased",
          model_round: null,
          milestone: 96,
          last_evals_done: 0,
          last_games_done: 37,
          last_sps: 0,
          leased_at: iso(0.5),
          heartbeat_at: iso(0.004),
          node_name: "lab-2080ti-b",
        },
      ],
    }),
    makeRun({
      id: "demo-go9",
      seed: 9,
      title: "9 路围棋 b3c128",
      game: "go9",
      arm: "Go9_b3c128",
      status: "completed",
      priority: 10,
      round: 128,
      target: 128,
      milestone: 8,
      startedH: 16 * 24,
      endH: 9 * 24,
      evalsPerRound: 524288,
      evalsPerGame: 3900,
      rowsPerGame: 58,
      flopsPerEval: 3.2e8,
      policy: [4.1, 1.94],
      value: [0.96, 0.55],
      wall: 610,
      shards: 4,
      gpuHours: 196,
      evaluator: "天元",
      sha: "e2076f3aa91c5d48",
      anchors: [
        {
          anchor: "KataGo 同机对照网络",
          kind: "external",
          anchor_budget: 16,
          our_budget: 16,
          rule: null,
          draw: 0,
          from: 0.01,
          to: 0.64,
          games: 200,
        },
        {
          anchor: "KataGo 同机对照网络",
          kind: "external",
          anchor_budget: 48,
          our_budget: 16,
          rule: null,
          draw: 0,
          from: 0.006,
          to: 0.38,
          games: 200,
        },
        {
          anchor: "KataGo 同机对照网络",
          kind: "external",
          anchor_budget: 128,
          our_budget: 16,
          rule: null,
          draw: 0,
          from: 0.004,
          to: 0.19,
          games: 200,
        },
      ],
      samples: { 120: ["go2"], 128: ["go1", "go2"] },
      notices: [
        {
          kind: "note",
          round: 128,
          body: "跑满 128 轮，按计划停止。这条线采用标准基础配置，后续改动都会拿它作对照。",
        },
      ],
      leases: [],
    }),
    makeRun({
      id: "demo-ot8",
      seed: 5,
      title: "8 路黑白棋接入验证",
      game: "othello8",
      arm: "mini",
      status: "completed",
      priority: 2,
      round: 4,
      target: 4,
      milestone: 2,
      startedH: 17.4 * 24,
      endH: 17.3 * 24,
      evalsPerRound: 4096,
      evalsPerGame: 60,
      rowsPerGame: 60,
      flopsPerEval: 2e6,
      policy: [2.1, 1.8],
      value: [0.9, 0.8],
      wall: 6,
      shards: 2,
      gpuHours: 0.2,
      evaluator: "天元",
      sha: "0a77c1",
      anchors: [
        {
          anchor: "rust_rollout_baseline",
          kind: "smoke",
          anchor_budget: null,
          our_budget: null,
          rule: null,
          draw: 0,
          from: 0.5,
          to: 0.51,
          games: 8,
        },
      ],
      samples: { 4: ["ot8"] },
      leases: [],
    }),
    makeRun({
      id: "demo-ot4",
      seed: 6,
      title: "4 路黑白棋最小验证",
      game: "othello4",
      arm: "mini",
      status: "archived",
      priority: 1,
      round: 2,
      target: 2,
      milestone: 2,
      startedH: 17.8 * 24,
      endH: 17.7 * 24,
      evalsPerRound: 640,
      evalsPerGame: 12,
      rowsPerGame: 12,
      flopsPerEval: 1e6,
      policy: [1.4, 1.2],
      value: [0.8, 0.7],
      wall: 2,
      shards: 2,
      gpuHours: 0.05,
      evaluator: "天元",
      sha: "0b12f9",
      anchors: [
        {
          anchor: "rust_rollout_baseline",
          kind: "smoke",
          anchor_budget: null,
          our_budget: null,
          rule: null,
          draw: 0,
          from: 0.5,
          to: 0.5,
          games: 8,
        },
      ],
      samples: { 2: ["ot4"] },
      notices: [{ kind: "note", round: 2, body: "这条流程验证线已归档。" }],
      leases: [],
    }),
  ];
  const runs = allRuns.filter((r) => r.status !== "archived");

  const node = (
    id: number,
    name: string,
    owner: string,
    gpu: string,
    roles: WorkerRole[],
    st: string,
    run: string | null,
    role: WorkerRole | null,
    sps: number,
    evals: number,
    games: number,
    seenH: number,
  ): ClusterNode => ({
    id: `node_demo${id}`,
    node_name: name,
    owner_name: owner,
    gpu_name: gpu,
    actor_backend: null,
    roles_json: JSON.stringify(roles),
    status: st,
    current_run_id: run,
    current_role: role,
    last_sps: sps,
    actor_sps: st === "online" && role === "actor" && sps > 0 ? sps : null,
    learner_round_seconds: st === "online" && role === "learner" ? 84 : null,
    evals_contributed: evals,
    games_contributed: games,
    last_seen_at: iso(seenH),
  });
  const nodes = [
    node(
      1,
      "spin-a100-01",
      "天元",
      "NVIDIA A100 80GB",
      ["learner", "actor"],
      "online",
      "demo-gm15",
      "learner",
      0,
      130e6,
      64000,
      0.002,
    ),
    node(
      2,
      "wsl-4090",
      "星位",
      "GeForce RTX 4090",
      ["actor", "evaluator"],
      "online",
      "demo-gm15",
      "actor",
      9820,
      165e6,
      140000,
      0.003,
    ),
    node(
      3,
      "lab-2080ti-a",
      "天元",
      "GeForce RTX 2080 Ti",
      ["actor", "evaluator"],
      "online",
      "demo-xq",
      "actor",
      3140,
      98e6,
      49000,
      0.004,
    ),
    node(
      4,
      "lab-2080ti-b",
      "天元",
      "GeForce RTX 2080 Ti",
      ["actor", "evaluator"],
      "online",
      "demo-xq",
      "evaluator",
      0,
      92e6,
      47000,
      0.004,
    ),
    node(
      5,
      "colab-l4",
      "楚河",
      "NVIDIA L4",
      ["actor"],
      "online",
      "demo-gm15",
      "actor",
      2610,
      61e6,
      52000,
      0.006,
    ),
    node(6, "mini-m4", "小目", "Apple M4", ["evaluator"], "idle", null, null, 0, 8.1e6, 7800, 0.01),
    node(7, "old-1080", "小目", "GeForce GTX 1080", ["actor"], "offline", null, null, 0, 13.1e6, 12200, 31),
  ];
  const person = (
    id: number,
    name: string,
    role: Contributor["role"],
    evals: number,
    games: number,
    matches: number,
    gpuH: number,
    active: number,
  ): Contributor => ({
    user_id: `demo-u${id}`,
    display_name: name,
    role,
    evals_contributed: evals,
    games_contributed: games,
    eval_matches_contributed: matches,
    gpu_seconds: gpuH * 3600,
    active_nodes: active,
  });
  const leaderboard = [
    person(1, "天元", "admin", 320e6, 160000, 6400, 921, 3),
    person(2, "星位", "contributor", 165e6, 140000, 5900, 498, 1),
    person(3, "楚河", "contributor", 61e6, 52000, 1100, 262, 1),
    person(4, "小目", "contributor", 21.2e6, 20000, 420, 59.3, 1),
  ];
  const seconds = leaderboard.reduce((a, u) => a + u.gpu_seconds, 0);
  const online = nodes.filter((n) => n.status === "online" || n.status === "idle");
  const overview: Overview = {
    summary: {
      active_runs: runs.filter((r) => r.status === "active").length,
      total_runs: allRuns.length,
      online_nodes: online.length,
      total_nodes: nodes.length,
      approved_contributors: leaderboard.length,
      live_sps: nodes.reduce((a, n) => a + (n.actor_sps ?? 0), 0),
      total_evals: allRuns.reduce((a, r) => a + r.total_evals, 0),
      total_games: allRuns.reduce((a, r) => a + r.total_games, 0),
      total_flops: allRuns.reduce((a, r) => a + r.total_flops, 0),
      registration_mode: "invite",
      board_url: null,
      total_gpu_seconds: seconds,
      cost: {
        gpu_hour_rate: 2.2,
        currency: "CNY",
        basis: "示例单价",
        estimated: Math.round((seconds / 3600) * 2.2),
      },
      streaming_since: allRuns.map((r) => r.created_at).sort()[0],
      server_time: new Date(now).toISOString(),
    },
    runs,
    nodes,
    leaderboard,
    games: [],
    notices: runs
      .flatMap((r) => details[r.id].notices)
      .filter((n) => n.author_name || !["restart", "preemption"].includes(n.kind))
      .sort((a, b) => (a.occurred_at < b.occurred_at ? 1 : -1)),
    latest_sample: {
      run_id: "demo-go9",
      run_title: "9 路围棋 b3c128",
      game: "go9",
      milestone: 128,
      completed_at: details["demo-go9"].evals.at(-1)!.completed_at,
      record: record("go1", "demo-go9_m128", 1),
    },
  };
  // 资源页的机器泳道：最近半小时结束的任务，和这些机器下公开天梯的时段。
  // wsl-4090 在两批对弈之间下了几盘天梯，最后一段和正在跑的对弈重叠；colab-l4 评测完以后一直在下天梯。
  {
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const gm = details["demo-gm15"];
    const done = (id: string, node: string, name: string, role: WorkerRole, from: number, to: number, more: Partial<FinishedTask> = {}): FinishedTask => ({
      id, node_id: node, node_name: name, role, task_kind: null, model_round: 188, milestone: null, leased_at: at(from), completed_at: at(to), wasted: 0, ...more,
    });
    gm.recent_tasks = [
      done("t_demo1", "node_demo1", "spin-a100-01", "learner", 31, 24, { model_round: 187 }),
      done("t_demo2", "node_demo1", "spin-a100-01", "learner", 24, 12, { model_round: 188 }),
      done("t_demo3", "node_demo2", "wsl-4090", "actor", 29, 21),
      done("t_demo4", "node_demo2", "wsl-4090", "actor", 18.5, 9),
      done("t_demo5", "node_demo5", "colab-l4", "evaluator", 33, 19, { milestone: 180, task_kind: "eval_milestone" }),
    ];
    timing["demo-gm15"].ladder = [
      { node_id: "node_demo2", started_at: at(21), ended_at: at(18.5), games: 0 },
      { node_id: "node_demo2", started_at: at(8.6), ended_at: at(4.5), games: 0 },
      { node_id: "node_demo5", started_at: at(18.7), ended_at: null, games: 4 },
    ];
  }
  cache = { overview, details, timing, games: gamesOf };
  return cache;
}
