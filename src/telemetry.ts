const seconds = [
  "download",
  "decompress",
  "load_model",
  "compile",
  "run",
  "train",
  "self_check",
  "publish",
  "compress",
  "upload_grant",
  "upload",
  // 学习轮里原本没计时、只能落进“其他”的环节（带 engine 这次改动的客户端才上报，旧客户端没有这些字段）。
  "p2p",
  "wait_predecessor",
  "setup",
  "metrics",
  "diag",
  "cleanup",
] as const;
/** “其他”里能叫出名字的部分。剩下没计时的记作 unlisted。 */
const otherParts = ["diag", "metrics", "setup", "cleanup", "publish", "load_model"] as const;
const learnerSteps = ["setup", "metrics", "diag", "cleanup"] as const;
const values = [
  ...seconds,
  "wait_before",
  "total",
  // 学习轮自己量出的两段：foreground 从收到租约到交给后台交付（前台交付则到发出交单），background 是后台交付本身。
  "foreground",
  "background",
  // 豁免分片在上一轮训练期间于后台校验的用时。与训练重叠，不计入任何前台阶段，也不从“其他”里扣。
  "verify_background",
  "avg_game_length",
  "avg_batch_size",
  "avg_inference_batch",
  "inference",
  "gpu_util_pct",
  "gpu_power_w",
  "lr",
  "loss_total",
  "loss_policy",
  "loss_value",
  "grad_norm",
  "weight_norm",
  "max_deviation_ratio",
  "game_length_p10",
  "game_length_p50",
  "game_length_p90",
  "fresh_loss_policy",
  "fresh_loss_value",
  "fresh_policy_top1",
  "fresh_value_accuracy",
  "policy_top1",
] as const;
const counts = [
  "evals",
  "rows",
  "games",
  "download_bytes",
  "download_raw_bytes",
  "upload_bytes",
  "upload_raw_bytes",
  "gpu_peak_bytes",
  "rss_peak_bytes",
  "steps",
  "replay_window",
  "buffer_rows",
  "shards_accepted",
  "shards_rejected",
  "spotcheck_moves",
  "self_check_outliers",
  "first_wins",
  "draws",
  "first_losses",
  "fresh_positions",
] as const;
const MAX: Partial<Record<(typeof values)[number], number>> = { gpu_util_pct: 100, fresh_policy_top1: 1, fresh_value_accuracy: 1, policy_top1: 1 };
// forward 是根节点前向；旧客户端不报 forward，把它算进 recompute。两种报法的合计都是校验总用时。
const verification = ["replay", "forward", "recompute", "research"] as const;
type NumericKey = (typeof values)[number] | (typeof counts)[number];
export type Timings = Partial<Record<NumericKey, number>> & {
  gpu_model?: string;
  actor_backend?: string;
  verify?: Partial<Record<(typeof verification)[number], number>>;
  deliver_retries?: { count?: number; seconds?: number };
};
const object = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);
const number = (v: unknown): v is number =>
  typeof v === "number" &&
  Number.isFinite(v) &&
  v >= 0 &&
  v <= Number.MAX_SAFE_INTEGER;

export const actorBackend = (value: unknown): string | null =>
  typeof value === "string" && /^[a-z0-9-]{1,32}$/.test(value) ? value : null;

// Only copy bounded, recognized primitive fields. Never serialize an untrusted telemetry subtree.
export function cleanTimings(input: unknown): Timings | null {
  if (!object(input)) return null;
  const t: Timings = {};
  for (const k of values) {
    const v = input[k];
    if (number(v) && v <= (MAX[k] ?? Infinity)) t[k] = v;
  }
  for (const k of counts) {
    const v = input[k];
    if (number(v) && Number.isInteger(v) && (k !== "self_check_outliers" || v <= 64)) t[k] = v;
  }
  if (
    typeof input.gpu_model === "string" &&
    input.gpu_model.length <= 96 &&
    /^[\p{L}\d ._()+/-]+$/u.test(input.gpu_model)
  )
    t.gpu_model = input.gpu_model;
  const backend = actorBackend(input.actor_backend);
  if (backend !== null) t.actor_backend = backend;
  if (object(input.verify))
    for (const k of verification) {
      const v = input.verify[k];
      if (number(v)) (t.verify ??= {})[k] = v;
    }
  if (object(input.deliver_retries)) {
    const { count, seconds } = input.deliver_retries;
    if (number(count) && Number.isInteger(count))
      (t.deliver_retries ??= {}).count = count;
    if (number(seconds)) (t.deliver_retries ??= {}).seconds = seconds;
  }
  return Object.keys(t).length ? t : null;
}

/** /publish 上报的后台计时：真正的后台上传、重领链接和二者合计（docs/learner-pipeline.md）。 */
const publishSeconds = ["upload", "upload_regrant", "background"] as const;
export type PublishTimings = Partial<Record<(typeof publishSeconds)[number], number>>;
export function cleanPublishTimings(input: unknown): PublishTimings | null {
  if (!object(input)) return null;
  const t: PublishTimings = {};
  for (const k of publishSeconds) if (number(input[k])) t[k] = input[k];
  return Object.keys(t).length ? t : null;
}

export function timingFields(t: Timings | null) {
  const measured =
    seconds.reduce((s, k) => s + (t?.[k] ?? 0), 0) +
    verification.reduce((s, k) => s + (t?.verify?.[k] ?? 0), 0);
  const residual = t?.total === undefined ? null : t.total - measured;
  return {
    ...Object.fromEntries(
      [...values, ...counts].map((k) => [k, t?.[k] ?? null]),
    ),
    gpu_model: t?.gpu_model ?? null,
    actor_backend: t?.actor_backend ?? null,
    verify: Object.fromEntries(
      verification.map((k) => [k, t?.verify?.[k] ?? null]),
    ),
    deliver_retries: {
      count: t?.deliver_retries?.count ?? null,
      seconds: t?.deliver_retries?.seconds ?? null,
    },
    other: residual === null ? null : Math.max(0, residual),
    other_raw: residual,
  };
}

export function versions(c: Record<string, unknown>) {
  const v: Record<string, unknown> = {};
  if (number(c.client_version)) v.client_version = c.client_version;
  if (typeof c.engine_dirty === "boolean") v.engine_dirty = c.engine_dirty;
  if (
    typeof c.engine_commit === "string" &&
    /^[a-f\d]{7,64}$/i.test(c.engine_commit)
  )
    v.engine_commit = c.engine_commit;
  for (const k of ["torch_version", "driver_version"])
    if (typeof c[k] === "string" && /^[a-z\d.+_-]{1,64}$/i.test(c[k]))
      v[k] = c[k];
  return v;
}

export interface TaskTelemetry {
  node_id: string;
  versions: Record<string, unknown>;
  wait_reason: string | null;
  timings: Timings | null;
}
export interface RoundTelemetry {
  learner: TaskTelemetry;
  actors: ActorSummary[];
  before_learning: number | null;
  background_delivery?: boolean;
  /** 延后发布的轮次：/publish 写入的后台计时。 */
  published?: PublishTimings;
}
interface ShardObservation {
  node_id: string;
  rows_count: number;
  model_round: number;
  telemetry_json: string | null;
  evals_verified: number;
  games_verified: number;
}
export interface ActorSummary {
  node_id: string;
  actor_backends: string[];
  self_check_outliers: number | null;
  inference: number | null;
  avg_inference_batch: number | null;
  shards: number;
  evals: number;
  rows: number;
  games: number;
  avg_age: number;
  evals_per_sec: number | null;
  seconds: Record<string, number>;
  gpu_util_pct: number | null;
  busy_pct: number | null;
  bytes: Record<string, number>;
  versions: Record<string, unknown>;
  wait_reason: string | null;
}
export function summarizeActors(
  shards: ShardObservation[],
  modelRound: number,
): ActorSummary[] {
  const grouped = new Map<string, ShardObservation[]>();
  for (const s of shards) {
    const group = grouped.get(s.node_id) ?? [];
    group.push(s);
    grouped.set(s.node_id, group);
  }
  return [...grouped].map(([node_id, group]) => {
    const backends = new Set<string>();
    const times: Record<string, number> = {},
      bytes: Record<string, number> = {};
    let evals = 0,
      rows = 0,
      games = 0,
      age = 0,
      measuredEvals = 0,
      gpuTime = 0,
      gpuWeight = 0,
      occupied = 0,
      observed = 0,
      outliers: number | null = null,
      inference: number | null = null,
      weightedBatchSize = 0,
      batchEvals = 0,
      reason: string | null = null,
      version = {};
    for (const s of group) {
      rows += s.rows_count;
      evals += s.evals_verified;
      games += s.games_verified;
      age += modelRound - s.model_round;
      const meta: TaskTelemetry | null = JSON.parse(s.telemetry_json ?? "null");
      if (!meta) continue;
      version = meta.versions;
      reason = meta.wait_reason ?? reason;
      const t = meta.timings;
      if (!t) continue;
      if (t.actor_backend) backends.add(t.actor_backend);
      if (t.self_check_outliers !== undefined) outliers = (outliers ?? 0) + t.self_check_outliers;
      if (t.inference !== undefined) inference = (inference ?? 0) + t.inference;
      if (t.avg_inference_batch !== undefined) {
        weightedBatchSize += t.avg_inference_batch * s.evals_verified;
        batchEvals += s.evals_verified;
      }
      if (t.run) measuredEvals += s.evals_verified;
      for (const k of [...seconds, "wait_before", "total"] as const)
        if (t[k] !== undefined) times[k] = (times[k] ?? 0) + t[k];
      for (const k of [
        "download_bytes",
        "upload_bytes",
        "download_raw_bytes",
        "upload_raw_bytes",
      ] as const)
        if (t[k] !== undefined) bytes[k] = (bytes[k] ?? 0) + t[k];
      if (t.gpu_util_pct !== undefined && t.total) {
        gpuTime += t.gpu_util_pct * t.total;
        gpuWeight += t.total;
      }
      if (t.total !== undefined && t.wait_before !== undefined) {
        occupied += t.total;
        observed += t.total + t.wait_before;
      }
    }
    return {
      node_id,
      actor_backends: [...backends].sort(),
      self_check_outliers: outliers,
      inference,
      avg_inference_batch: batchEvals > 0 ? weightedBatchSize / batchEvals : null,
      shards: group.length,
      evals,
      rows,
      games,
      avg_age: age / group.length,
      evals_per_sec: times.run ? measuredEvals / times.run : null,
      seconds: times,
      bytes,
      gpu_util_pct: gpuWeight ? gpuTime / gpuWeight : null,
      busy_pct: observed ? (100 * occupied) / observed : null,
      versions: version,
      wait_reason: reason,
    };
  });
}
/** 训练页画图用的一轮指标。这一轮没有上报的不放进来。 */
const CHARTED = [
  "grad_norm", "lr", "weight_norm", "steps", "avg_game_length", "game_length_p10", "game_length_p90", "replay_window", "max_deviation_ratio", "shards_rejected",
  "first_wins", "draws", "first_losses", "fresh_loss_policy", "fresh_loss_value", "fresh_policy_top1", "fresh_value_accuracy", "policy_top1",
] as const;
function learning(t: Timings | null, actors: ActorSummary[]) {
  const out: Partial<Record<(typeof CHARTED)[number] | "model_age", number>> = {};
  for (const k of CHARTED) {
    const v = t?.[k];
    if (v !== undefined) out[k] = Number(v.toPrecision(5));
  }
  const shards = actors.reduce((n, a) => n + a.shards, 0);
  if (shards) out.model_age = actors.reduce((n, a) => n + a.avg_age * a.shards, 0) / shards;
  return out;
}
export function overviewTelemetry(raw: string | null) {
  if (!raw) return null;
  const { learner, actors, before_learning, background_delivery, published }: RoundTelemetry = JSON.parse(raw);
  const t = learner.timings;
  const verify = t && [t.self_check, ...verification.map((k) => t.verify?.[k])];
  const inTransfer = t && [t.download, t.decompress, t.p2p];
  const outTransfer = t && [t.compress, t.upload_grant, t.upload];
  const sum = (xs: (number | undefined)[] | null) =>
    !xs?.some((v) => v !== undefined)
      ? null
      : xs.reduce<number>((n, v) => n + (v ?? 0), 0);
  const v = sum(verify),
    xIn = sum(inTransfer),
    xOut = sum(outTransfer),
    x = xIn === null && xOut === null ? null : (xIn ?? 0) + (xOut ?? 0);
  // 客户端量了这一轮自己的前台用时，就直接用它，后台交付是另量的一段；旧客户端只报 total，沿用按预领记录推断的算法。
  const measured = t?.foreground !== undefined;
  // 延后发布的轮次（docs/learner-pipeline.md）：/complete 报的打包和首次登记是前台输出传输，后台只算 /publish 报的那部分。
  const bg = published ? (published.background ?? (published.upload ?? 0) + (published.upload_regrant ?? 0))
    : measured ? (t?.background ?? 0) : background_delivery && xOut ? xOut : 0;
  const span = measured ? t?.foreground : t?.total;
  // 后台交付只占一个槽位：上一轮还没交付完（含交单后的收尾），这一轮训练完要在这里等它。这段是这一轮真花掉的时间，单独画出来。
  const waitPredecessor = t?.wait_predecessor ?? 0;
  // 前台用时里没有后台交付的压缩上传；延后发布的轮次压缩和首次登记仍在前台。
  const spent = measured && bg > 0 && !published ? xIn : x;
  const other = span === undefined ? 0 : Math.max(0, span - (v ?? 0) - (spent ?? 0) - (t?.train ?? 0) - waitPredecessor);
  // 新客户端把“其他”拆开报；旧客户端没有这些字段，返回的结构和以前完全一样。
  const split =
    t && learnerSteps.some((k) => t[k] !== undefined)
      ? Object.fromEntries(otherParts.flatMap((k) => (t[k] !== undefined ? [[k, t[k]]] : [])))
      : null;
  const phases =
    t?.total === undefined
      ? null
      : {
          wait: before_learning,
          verify: v,
          train: t.train ?? null,
          transfer: x === null ? null : bg > 0 && !published ? (xIn ?? 0) : x,
          other,
          ...(bg > 0 ? { background_transfer: bg } : {}),
          ...(t.verify_background ? { verify_background: t.verify_background } : {}),
          ...(waitPredecessor > 0 ? { wait_predecessor: waitPredecessor } : {}),
          ...(split
            ? {
                other_parts: {
                  ...split,
                  unlisted: Math.max(0, other - Object.values(split).reduce((a, b) => a + b, 0)),
                } as Partial<Record<(typeof otherParts)[number] | "unlisted", number>>,
              }
            : {}),
        };
  return {
    phases,
    learning: learning(t, actors),
    machines: [
      machineTiming(learner, "learner"),
      ...actors.map((a) => ({
        node_id: a.node_id,
        role: "actor" as const,
        rows: a.rows,
        rate: a.evals_per_sec,
        busy_pct: a.busy_pct,
        wait_sec: a.seconds.wait_before ?? null,
        wait_reason: a.wait_reason,
      })),
    ],
  };
}

/** 档案接口只带训练页用的部分：学习指标和各台对弈机交来的局面数。每轮用时和机器速度只有资源页用，另取。 */
export function trainingTelemetry(t: ReturnType<typeof overviewTelemetry>) {
  if (!t) return null;
  const rows: Record<string, number> = {};
  for (const m of t.machines) if (m.role === "actor") rows[m.node_id] = (rows[m.node_id] ?? 0) + m.rows;
  return { learning: t.learning, rows };
}

export function machineTiming(task: TaskTelemetry, role: "learner" | "evaluator") {
  const t = task.timings;
  const work = role === "learner" ? t?.train : t?.run;
  const units = role === "learner" ? t?.steps : t?.games;
  const total = t?.total;
  const wait = t?.wait_before;
  return {
    node_id: task.node_id,
    role,
    rate: work && units !== undefined ? units / work : null,
    busy_pct: total !== undefined && wait !== undefined && total + wait > 0 ? 100 * total / (total + wait) : null,
    wait_sec: wait ?? null,
    wait_reason: task.wait_reason,
  };
}

export function diagnostic(text: string) {
  return text
    .replace(/https?:\/\/[^\s]+/gi, "[url]")
    .replace(
      /Bearer\s+\S+|tengen_[a-zA-Z0-9_-]+|(?:X-Amz-Signature|sig|token|secret|password)=[^\s&]+/gi,
      "[redacted]",
    )
    .slice(0, 2000);
}
