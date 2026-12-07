import { actorBackend, machineTiming, overviewTelemetry, trainingTelemetry } from "./telemetry";
import { runSupply } from "./supply";
import type { TrainingRunRow } from "./domain";
// 公开只读接口的数据：首页总览与单条训练线档案。
import { GAME_CATALOG } from "./games";
import { onlineSince } from "./timing";
import { sampledMetrics } from "./metrics";
import { estimateCostFromGpus } from "./cost";
import { getServiceSettings } from "./settings";
import { IDLE_OPPONENT, matchesForRow, samplesForRow } from "./strength";
import { activeLadderNodes, applyLadderPresence, compareNodePresence, ladderSpans } from "./public-ladder";
import type { Env } from "./types";

/**
 * 在途租约 l 的计时起点。和同一台机器上重叠的前驱（predecessor_id）只计一次：从前驱实际计费的终点算起，
 * 前驱已交单或失败取 completed_at，否则取最后一次心跳。与 account_finished_lease 触发器的规则一致。
 */
const LIVE_LEASE_START = `MAX(l.leased_at, COALESCE((SELECT CASE WHEN p.status IN ('completed','failed') THEN p.completed_at ELSE p.heartbeat_at END
               FROM task_leases p WHERE p.id = json_extract(l.payload_json, '$.predecessor_id')), ''))`;

const evalStatus = `CASE
  WHEN e.rejections >= 3 OR (e.slice_count > 0 AND e.status = 'running' AND EXISTS (
    SELECT 1 FROM eval_slices s WHERE s.evaluation_id = e.id AND s.rejections >= 3
  )) THEN 'needs_review'
  WHEN e.slice_count > 0 AND e.status = 'running' THEN CASE
    WHEN EXISTS (SELECT 1 FROM task_leases t WHERE t.run_id = e.run_id AND t.role = 'evaluator'
      AND t.evaluation_id = e.id AND t.status = 'leased' AND t.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      THEN 'running'
    WHEN EXISTS (SELECT 1 FROM task_leases t WHERE t.run_id = e.run_id AND t.role = 'learner'
      AND t.evaluation_id = e.id AND t.status = 'leased' AND t.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      THEN 'verifying'
    WHEN EXISTS (SELECT 1 FROM eval_slices s WHERE s.evaluation_id = e.id AND s.status IN ('pending','running'))
      THEN 'pending'
    WHEN EXISTS (SELECT 1 FROM eval_slices s WHERE s.evaluation_id = e.id AND s.status IN ('awaiting_verification','verifying'))
      THEN 'awaiting_verification'
    ELSE 'running'
  END
  WHEN e.status IN ('running','verifying') AND NOT EXISTS(SELECT 1 FROM task_leases t WHERE t.run_id=e.run_id
    AND t.role=CASE WHEN e.status='running' THEN 'evaluator' ELSE 'learner' END AND t.evaluation_id=e.id AND t.status='leased'
    AND t.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')) THEN CASE WHEN e.status='running' THEN 'pending' ELSE 'awaiting_verification' END
  ELSE e.status END`;

export async function getDashboardOverview(env: Env) {
  const nowIso = new Date().toISOString();
  const since = onlineSince();
  const [settings, runsRes, runTotals, nodesRes, ladderNodes, leaderboardRes, latestMetricsRes, evalsRes, noticesRes, sampleRow, gpuUsageRes] =
    await Promise.all([
      getServiceSettings(env.DB),
      env.DB.prepare(
        `SELECT r.*,
         (SELECT loss_total FROM round_metrics m WHERE m.run_id = r.id ORDER BY round DESC LIMIT 1) AS latest_loss,
         (SELECT elo_estimate FROM eval_results e WHERE e.run_id = r.id AND e.status = 'completed' ORDER BY milestone DESC LIMIT 1) AS latest_elo,
         (SELECT win_rate FROM eval_results e WHERE e.run_id = r.id AND e.status = 'completed' ORDER BY milestone DESC LIMIT 1) AS latest_win_rate,
         (SELECT COALESCE(SUM(s.rows_count),0) FROM selfplay_shards s WHERE s.run_id = r.id AND s.status = 'pending') AS pending_rows
       FROM training_runs r
       WHERE r.status <> 'archived'
       ORDER BY CASE WHEN r.status = 'active' THEN 0 WHEN r.status = 'paused' THEN 1 ELSE 2 END, r.priority DESC, r.updated_at DESC`,
      ).all(),
      env.DB.prepare(
        `SELECT COUNT(*) AS total_runs, COALESCE(SUM(total_evals), 0) AS total_evals,
                COALESCE(SUM(total_games), 0) AS total_games, COALESCE(SUM(total_flops), 0) AS total_flops,
                MIN(created_at) AS streaming_since
         FROM training_runs`,
      ).first<{ total_runs: number; total_evals: number; total_games: number; total_flops: number; streaming_since: string | null }>(),
      env.DB.prepare(
        `SELECT n.id, n.user_id, n.node_name, p.display_name AS owner_name, n.gpu_name, n.capabilities_json->>'$.actor_backend' AS actor_backend,
              n.roles_json, CASE WHEN n.status <> 'quarantined' AND n.last_seen_at<?1 THEN 'offline' ELSE n.status END AS status, n.wait_reason, n.current_run_id, n.current_role,
              n.last_sps, n.evals_contributed, n.games_contributed, n.last_seen_at,
              CASE WHEN n.status='online' AND n.last_seen_at>=?1 AND n.current_role='actor'
                THEN speed.actor_evals / NULLIF(speed.actor_seconds, 0) END AS actor_sps,
              CASE WHEN n.status='online' AND n.last_seen_at>=?1 AND n.current_role='learner'
                THEN speed.learner_seconds END AS learner_round_seconds
       FROM node_presence n
       JOIN user_profiles p ON p.user_id = n.user_id
       LEFT JOIN node_run_speeds speed ON speed.run_id = n.current_run_id AND speed.node_id = n.id
       ORDER BY CASE WHEN n.status = 'online' THEN 0 WHEN n.status = 'idle' THEN 1 ELSE 2 END, n.last_seen_at DESC`,
      ).bind(since).all<Record<string, unknown> & { id: string; user_id: string; status: string; current_role: string | null; current_run_id: string | null; wait_reason: string | null; last_seen_at: string }>(),
      activeLadderNodes(env.DB, nowIso),
      env.DB.prepare(
        `SELECT p.user_id, p.display_name, p.role, p.evals_contributed,
              p.games_contributed, p.eval_matches_contributed, p.gpu_seconds
       FROM user_profiles p
       WHERE p.approval_status = 'approved'
       ORDER BY p.evals_contributed DESC, p.eval_matches_contributed DESC
       LIMIT 30`,
      ).all<Record<string, unknown> & { user_id: string }>(),
      env.DB.prepare(
        `SELECT COUNT(CASE WHEN approval_status = 'approved' THEN 1 END) AS total_users,
              COALESCE(SUM(gpu_seconds), 0) AS total_gpu_seconds
       FROM user_profiles`,
      ).first<{ total_users: number; total_gpu_seconds: number }>(),
      env.DB.prepare(
        `SELECT run_id, milestone, ${evalStatus} AS status, win_rate, elo_estimate, games_played, completed_at, matches_json,
              CASE WHEN matches_json IS NULL THEN summary_json END AS summary_json,
              CASE WHEN matches_json IS NULL THEN json_extract(sample_games_json, '$[0].opponent') END AS sample_opponent
       FROM eval_results e
       WHERE e.run_id IN (SELECT id FROM training_runs WHERE status <> 'archived')
         AND (e.status = 'completed' OR (attempt = 1 AND status NOT IN ('retired', 'disputed')))
       ORDER BY run_id, milestone ASC`,
      ).all<Record<string, unknown>>(),
      env.DB.prepare(
        `SELECT n.id, n.run_id, n.kind, n.round, n.body, n.occurred_at, n.created_at,
              r.title AS run_title, p.display_name AS author_name
       FROM run_notices n
       JOIN training_runs r ON r.id = n.run_id
       LEFT JOIN user_profiles p ON p.user_id = n.author_user_id
       WHERE r.status <> 'archived'
         AND (n.author_user_id IS NOT NULL OR n.kind IN ('opening_book', 'hyperparam', 'data', 'eval'))
       ORDER BY n.occurred_at DESC, n.id DESC LIMIT 12`,
      ).all(),
      env.DB.prepare(
        `SELECT e.run_id, e.milestone, e.completed_at, r.game, r.title AS run_title,
              (SELECT g.value FROM json_each(e.sample_games_json) g WHERE g.value->>'$.opponent' IS NOT ?1 ORDER BY g.key LIMIT 1) AS record_json
       FROM eval_results e JOIN training_runs r ON r.id = e.run_id
       WHERE r.status <> 'archived' AND e.status = 'completed' AND EXISTS (SELECT 1 FROM json_each(e.sample_games_json) g WHERE g.value->>'$.opponent' IS NOT ?1)
       ORDER BY e.completed_at DESC LIMIT 1`,
      ).bind(IDLE_OPPONENT).first<Record<string, unknown> & { record_json: string }>(),
      env.DB.prepare(
        `SELECT gpu_name, SUM(leases) AS leases, SUM(seconds) AS seconds FROM (
           SELECT gpu_name, leases, seconds FROM run_usage
           UNION ALL
           SELECT COALESCE(NULLIF(TRIM(w.gpu_name), ''), 'CPU') AS gpu_name, 1,
             MAX(0, (julianday(l.heartbeat_at) - julianday(${LIVE_LEASE_START})) * 86400)
           FROM task_leases l
           LEFT JOIN worker_nodes w ON w.id = l.node_id
           WHERE l.status = 'leased'
         ) GROUP BY gpu_name`,
      ).all<{ gpu_name: string; leases: number; seconds: number }>(),
    ]);

  const ratingsByRun = new Map<string, unknown[]>();
  for (const e of evalsRes.results ?? []) {
    const runId = String(e.run_id);
    if (!ratingsByRun.has(runId)) ratingsByRun.set(runId, []);
    ratingsByRun.get(runId)!.push({
      milestone: e.milestone,
      status: e.status,
      completed_at: e.completed_at,
      elo_estimate: e.status === "completed" ? e.elo_estimate : null,
      matches: matchesForRow(e),
    });
  }
  const runs: Record<string, unknown>[] = (runsRes.results ?? []).map((r) => ({
    ...Object.fromEntries(Object.entries(r).filter(([k]) => k !== "session_id")),
    ratings: ratingsByRun.get(String(r.id)) ?? [],
  }));
  const gpuSeconds = latestMetricsRes?.total_gpu_seconds ?? 0;
  const mergedNodes = nodesRes.results
    .map((n) => applyLadderPresence({ ...n, actor_backend: actorBackend(n.actor_backend) }, ladderNodes))
    .sort(compareNodePresence);
  const activeNodesByUser = new Map<string, number>();
  for (const n of mergedNodes) {
    if (n.status === "online" || n.status === "idle") {
      activeNodesByUser.set(n.user_id, (activeNodesByUser.get(n.user_id) ?? 0) + 1);
    }
  }
  const nodes: Record<string, unknown>[] = mergedNodes.map(({ user_id: _uid, ...rest }) => rest);
  const onlineNodes = nodes.filter(
    (n: Record<string, unknown>) => n.status === "online" || n.status === "idle",
  );
  const liveSps = nodes.reduce(
    (acc, n) => acc + Number(n.actor_sps ?? 0),
    0,
  );
  const leaderboard = (leaderboardRes.results ?? []).map((u) => ({
    ...u,
    active_nodes: activeNodesByUser.get(u.user_id) ?? 0,
  }));
  return {
    summary: {
      ...runTotals!,
      active_runs: runs.filter((r: Record<string, unknown>) => r.status === "active").length,
      online_nodes: onlineNodes.length,
      total_nodes: nodes.length,
      approved_contributors: latestMetricsRes?.total_users ?? 0,
      live_sps: Math.round(liveSps * 10) / 10,
      registration_mode: settings.registration_mode,
      board_url: env.BOARD_URL || null,
      total_gpu_seconds: gpuSeconds,
      cost: estimateCostFromGpus(settings, gpuUsageRes.results ?? [], gpuSeconds).cost,
      server_time: nowIso,
    },
    runs,
    nodes,
    leaderboard,
    games: GAME_CATALOG,
    notices: noticesRes.results ?? [],
    latest_sample: sampleRow
      ? {
          run_id: sampleRow.run_id,
          run_title: sampleRow.run_title,
          game: sampleRow.game,
          milestone: sampleRow.milestone,
          completed_at: sampleRow.completed_at,
          record: JSON.parse(sampleRow.record_json),
        }
      : null,
  };
}

/** 档案里的一轮：训练页的图要用的学习指标和局面来源，不带每轮用时和机器速度。 */
const archiveMetric = ({ telemetry_json, ...m }: Record<string, unknown>) =>
  ({ ...m, telemetry: trainingTelemetry(overviewTelemetry(telemetry_json as string | null)) });

/** 放大曲线图时取某一段的每一轮。训练页和资源页都用，所以另带每轮用时。 */
export async function getRunMetrics(env: Env, runId: string, from: number, to: number) {
  const run = await env.DB.prepare("SELECT EXISTS(SELECT 1 FROM run_imports WHERE run_id=?1) AS imported FROM training_runs WHERE id=?1").bind(runId).first<{ imported: number }>();
  return run && { metrics: (await sampledMetrics(env.DB, runId, Boolean(run.imported), [from, to])).map(({ telemetry_json, ...m }) => {
    const t = overviewTelemetry(telemetry_json as string | null);
    return { ...m, telemetry: t && { ...trainingTelemetry(t)!, phases: t.phases } };
  }) };
}

type MetricRow = Record<string, unknown>;
/** 最近 10 轮里评测机的速度，按评测完成时所在的轮次归位。 */
function evaluationMachines(currentRound: number, metrics: MetricRow[], evals: MetricRow[]) {
  const recentRounds = metrics.filter(m => Number(m.round) > currentRound - 10);
  const previous = metrics.filter(m => Number(m.round) <= currentRound - 10).at(-1);
  return evals.flatMap(e => {
    if (typeof e.eval_telemetry !== "string") return [];
    const completed = typeof e.evaluated_at === "string" ? e.evaluated_at : typeof e.completed_at === "string" ? e.completed_at : null;
    if (completed && previous && completed <= String(previous.created_at)) return [];
    const round = completed
      ? Number(recentRounds.find(m => String(m.created_at) >= completed)?.round ?? currentRound)
      : Number(e.milestone);
    return round > currentRound - 10 ? [{ round, ...machineTiming(JSON.parse(e.eval_telemetry), "evaluator") }] : [];
  });
}

/**
 * 资源页另取的每轮用时和机器速度，档案接口不带。
 * 轮次自己抽样，不和档案接口按轮次拼：两边缓存和轮询各自进行，抽到的轮次可能不同。
 * 机器速度只留每台机器每种角色最近一次测到的，泳道图只用这个。
 */
export async function getRunTiming(env: Env, runId: string) {
  const run = await env.DB.prepare("SELECT current_round, EXISTS(SELECT 1 FROM run_imports WHERE run_id=?1) AS imported FROM training_runs WHERE id=?1")
    .bind(runId).first<{ current_round: number; imported: number }>();
  if (!run) return null;
  const now = Date.now();
  const [metrics, evals, ladder] = await Promise.all([
    sampledMetrics(env.DB, runId, Boolean(run.imported)),
    env.DB.prepare(
      `SELECT milestone, completed_at, eval_telemetry, evaluated_at FROM (
         SELECT e.milestone, e.completed_at, e.eval_telemetry, report.created_at AS evaluated_at
         FROM eval_results e LEFT JOIN uploads report ON report.id = e.report_key
         WHERE e.run_id = ?1 AND e.slice_count = 0 AND e.eval_telemetry IS NOT NULL
           AND (e.status = 'completed' OR (e.attempt = 1 AND e.status <> 'retired'))
         UNION ALL
         SELECT e.milestone, s.completed_at, s.eval_telemetry, report.created_at AS evaluated_at
         FROM eval_slices s
         JOIN eval_results e ON e.id = s.evaluation_id
         LEFT JOIN uploads report ON report.id = s.report_key
         WHERE e.run_id = ?1 AND s.eval_telemetry IS NOT NULL AND e.status <> 'retired'
       ) ORDER BY milestone ASC, COALESCE(evaluated_at, completed_at, '') ASC`,
    ).bind(runId).all(),
    // 机器泳道上的天梯时段：天梯不属于哪条线，这条线泳道上的机器在同一段时间下的都算。
    ladderSpans(env.DB, new Date(now - RECENT_TASKS_MS).toISOString(), new Date(now).toISOString()),
  ]);
  const telemetry = metrics.map(m => ({ round: Number(m.round), t: overviewTelemetry(m.telemetry_json as string | null) }));
  const rates = new Map<string, { node_id: string; role: "learner" | "actor" | "evaluator"; rate: number }>();
  for (const n of [...telemetry.flatMap(({ t }) => t?.machines ?? []), ...evaluationMachines(run.current_round, metrics, evals.results)])
    if (n.rate !== null) rates.set(`${n.node_id}\0${n.role}`, { node_id: n.node_id, role: n.role, rate: n.rate });
  return {
    rounds: telemetry.flatMap(({ round, t }) => (t?.phases ? [{ round, phases: t.phases }] : [])),
    rates: [...rates.values()],
    ladder,
  };
}

/** 棋谱页一次取的轮数，往下翻再取更早的。 */
export const GAME_ROUNDS_PAGE = 8;

/**
 * 评测留下的样局。给了 milestone 只取那一轮（棋力页选中的一轮）；
 * 否则从新到旧分页，每页 GAME_ROUNDS_PAGE 轮，before 是上一页最后一轮，next 是下一页的 before。
 */
export async function getRunGames(env: Env, runId: string, opts: { milestone?: number; before?: number } = {}) {
  const run = await env.DB.prepare("SELECT 1 FROM training_runs WHERE id=?").bind(runId).first();
  if (!run) return null;
  let milestones: number[];
  let next: number | null = null;
  if (opts.milestone !== undefined) milestones = [opts.milestone];
  else {
    const picked = await env.DB.prepare(
      `SELECT DISTINCT milestone FROM eval_results
       WHERE run_id = ?1 AND status = 'completed' AND (?2 IS NULL OR milestone < ?2) ORDER BY milestone DESC LIMIT ?3`,
    ).bind(runId, opts.before ?? null, GAME_ROUNDS_PAGE + 1).all<{ milestone: number }>();
    milestones = picked.results.map((r) => r.milestone);
    if (milestones.length > GAME_ROUNDS_PAGE) {
      milestones.pop();
      next = milestones.at(-1)!;
    }
  }
  if (!milestones.length) return { rounds: [], next };
  const rows = await env.DB.prepare(
    `SELECT milestone, completed_at, sample_games_json FROM eval_results
     WHERE run_id = ?1 AND status = 'completed' AND milestone BETWEEN ?2 AND ?3 ORDER BY milestone DESC, id ASC`,
  ).bind(runId, milestones.at(-1)!, milestones[0]).all<{ milestone: number; completed_at: string | null; sample_games_json: string | null }>();
  return {
    rounds: rows.results.map(r => ({
      milestone: r.milestone,
      completed_at: r.completed_at,
      games: JSON.parse(samplesForRow(r.sample_games_json) ?? "[]") as Record<string, unknown>[],
    })),
    next,
  };
}

const RECENT_TASKS_MS = 30 * 60_000;

export async function getRunDetail(env: Env, runId: string) {
  const run = await env.DB.prepare(`SELECT r.*,i.round AS import_round,i.total_rows AS import_rows,i.samples_trained AS import_samples
    FROM training_runs r LEFT JOIN run_imports i ON i.run_id=r.id WHERE r.id=?`).bind(runId)
    .first<TrainingRunRow & {import_round:number|null;import_rows:number|null;import_samples:number|null}>();
  if (!run) return null;

  const [settings, metricsRes, evalsRes, shardsRes, leasesRes, finishedRes, noticesRes, usageRes] = await Promise.all([
    getServiceSettings(env.DB),
    sampledMetrics(env.DB, runId,run.import_round!==null),
    env.DB.prepare(
      `SELECT e.*, ${evalStatus} AS computed_status, p.display_name AS evaluator_owner, report.created_at AS evaluated_at,
              CASE WHEN e.slice_count > 0 THEN (SELECT COUNT(*) FROM eval_slices s WHERE s.evaluation_id = e.id AND s.status = 'completed') ELSE 0 END AS slices_done,
              CASE WHEN e.slice_count > 0 THEN (SELECT COALESCE(SUM(2 * s.pairs), 0) FROM eval_slices s WHERE s.evaluation_id = e.id AND s.status IN ('awaiting_verification', 'verifying', 'completed')) ELSE 0 END AS slice_games_done,
              CASE WHEN e.slice_count > 0 THEN (SELECT COALESCE(SUM(2 * s.pairs), 0) FROM eval_slices s WHERE s.evaluation_id = e.id) ELSE 0 END AS slice_games_total
       FROM eval_results e
       LEFT JOIN user_profiles p ON p.user_id = e.user_id
       LEFT JOIN uploads report ON report.id = e.report_key
       WHERE e.run_id = ? AND (e.status = 'completed' OR (e.attempt = 1 AND e.status <> 'retired'))
       ORDER BY e.milestone ASC`,
    )
      .bind(runId)
      .all(),
    env.DB.prepare(
      `SELECT s.id, s.model_round, s.evals_spent, s.games_count, s.rows_count,
              s.status, s.verdict, s.reason_code, s.games_skipped, CASE WHEN s.quarantine_reason='权重已回退' THEN s.quarantine_reason ELSE s.reason_code END AS quarantine_reason, s.consumed_in_round, s.created_at,
              n.node_name
       FROM selfplay_shards s
       LEFT JOIN worker_nodes n ON n.id = s.node_id
       WHERE s.run_id = ?
       ORDER BY s.created_at DESC
       LIMIT 40`,
    )
      .bind(runId)
      .all(),
    env.DB.prepare(
      `SELECT l.id, l.node_id, l.role, l.task_kind, l.status, l.model_round, l.milestone,
              l.last_evals_done, l.last_games_done, l.last_sps,
              CASE
                WHEN l.task_kind = 'eval_milestone' AND l.eval_slice_id IS NOT NULL
                  THEN (SELECT 2 * s.pairs FROM eval_slices s WHERE s.id = l.eval_slice_id)
                ELSE (SELECT 2*SUM(o.value->>'$.pairs') FROM eval_results e JOIN json_each(e.opponents_json) o
                  WHERE l.task_kind='eval_milestone' AND e.id=l.evaluation_id)
              END AS opening_games,
              CASE
                WHEN l.eval_slice_id IS NOT NULL
                  THEN (SELECT s.opponent_milestone FROM eval_slices s WHERE s.id = l.eval_slice_id)
              END AS opponent_milestone,
              l.leased_at, l.heartbeat_at, n.node_name
       FROM task_leases l
       JOIN worker_nodes n ON n.id = l.node_id
       WHERE l.run_id = ? AND l.status = 'leased' AND l.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
       ORDER BY l.leased_at DESC`,
    )
      .bind(runId)
      .all(),
    // 泳道图：最近半小时结束的全部任务，按时间窗取而不按个数取，每条泳道在窗口里的任务都齐全，忙碌率才算得对。
    // 棋谱编号就是租约编号，被隔离的棋谱算白做。
    env.DB.prepare(
      `SELECT l.id, l.node_id, n.node_name, l.role, l.task_kind, l.model_round, l.milestone, l.leased_at, l.completed_at,
              es.opponent_milestone,
              (l.status <> 'completed' OR COALESCE(s.status,'') = 'quarantined') AS wasted
       FROM task_leases l JOIN worker_nodes n ON n.id = l.node_id
       LEFT JOIN selfplay_shards s ON s.id = l.id
       LEFT JOIN eval_slices es ON es.id = l.eval_slice_id
       WHERE l.run_id = ? AND l.status <> 'leased' AND l.completed_at > ? ORDER BY l.completed_at DESC`,
    )
      .bind(runId, new Date(Date.now() - RECENT_TASKS_MS).toISOString())
      .all(),
    env.DB.prepare(
      `SELECT n.id, n.run_id, n.kind, n.round, n.body, n.occurred_at, n.created_at,
              p.display_name AS author_name
       FROM run_notices n
       LEFT JOIN user_profiles p ON p.user_id = n.author_user_id
       WHERE n.run_id = ?
       ORDER BY n.occurred_at DESC, n.id DESC LIMIT 100`,
    )
      .bind(runId)
      .all(),
    // 按租约计时，失败和超时的也算：过期租约只算到最后一次心跳。
    env.DB.prepare(
      `SELECT gpu_name,role,status,SUM(leases) AS leases,SUM(seconds) AS seconds FROM (
        SELECT gpu_name,role,status,leases,seconds FROM run_usage WHERE run_id=?1
        UNION ALL SELECT COALESCE(NULLIF(TRIM(w.gpu_name), ''), 'CPU') AS gpu_name,
          l.role,CASE WHEN l.expires_at<=?2 THEN 'expired' ELSE 'leased' END,1,
          MAX(0,(julianday(l.heartbeat_at)-julianday(${LIVE_LEASE_START}))*86400)
          FROM task_leases l LEFT JOIN worker_nodes w ON w.id=l.node_id WHERE l.run_id=?1 AND l.status='leased'
       ) GROUP BY gpu_name,role,status`,
    ).bind(runId,new Date().toISOString())
      .all<{ gpu_name: string; role: string; status: string; leases: number; seconds: number }>(),
  ]);
  const rawUsage = usageRes.results ?? [];
  const byRoleStatus = new Map<string, { role: string; status: string; leases: number; seconds: number }>();
  const byGpuMap = new Map<string, { gpu_name: string; leases: number; seconds: number }>();
  for (const row of rawUsage) {
    const leases = Number(row.leases ?? 0);
    const seconds = Number(row.seconds ?? 0);
    const rsKey = `${row.role}\0${row.status}`;
    const prevRs = byRoleStatus.get(rsKey);
    if (prevRs) {
      prevRs.leases += leases;
      prevRs.seconds += seconds;
    } else {
      byRoleStatus.set(rsKey, { role: row.role, status: row.status, leases, seconds });
    }
    const gpuKey = row.gpu_name ?? "";
    const prevGpu = byGpuMap.get(gpuKey);
    if (prevGpu) {
      prevGpu.leases += leases;
      prevGpu.seconds += seconds;
    } else {
      byGpuMap.set(gpuKey, { gpu_name: gpuKey, leases, seconds });
    }
  }
  const usage = [...byRoleStatus.values()];
  const leaseSeconds = usage.reduce((a, u) => a + u.seconds, 0);
  const { cost, byGpu } = estimateCostFromGpus(settings, [...byGpuMap.values()]);

  const { session_id: _session, ...publicRun } = run;
  // 样局棋谱和每轮用时另有接口，按标签取（getRunGames、getRunTiming）
  return {
    run: publicRun,
    metrics: metricsRes.map(archiveMetric),
    // 评测汇总、原始战绩和内部编号只在管理接口里（GET /api/v1/admin/runs/:id/evaluations），页面用整理好的 matches
    evals: evalsRes.results.map(({eval_telemetry,verify_telemetry,evaluated_at,opponents_json,sample_games_json:_samples,summary_json,matches_json,user_id:_u,node_id:_n,report_key:_r,last_rejected_node:_l,rejection_reason:_why,slices_done,slice_games_done,slice_games_total,slice_count,...e}) => e.status === "completed"
      ? { ...e, matches: matchesForRow({ ...e, summary_json, matches_json, sample_games_json: _samples }) }
      : {
          id: e.id,
          milestone: e.milestone,
          status: e.computed_status,
          completed_at: null,
          matches: [],
          ...(Number(slice_count ?? 0) > 0
            ? {
                slices_total: Number(slice_count),
                slices_done: Number(slices_done ?? 0),
                slice_games_done: Number(slice_games_done ?? 0),
                slice_games_total: Number(slice_games_total ?? 0),
              }
            : {}),
        }),
    recent_shards: shardsRes.results ?? [],
    active_leases: leasesRes.results ?? [],
    recent_tasks: finishedRes.results ?? [],
    notices: noticesRes.results ?? [],
    supply: (await runSupply(env.DB, run, Date.now())).supply,
    usage: { lease_seconds: leaseSeconds, breakdown: usage, by_gpu: byGpu, cost },
  };
}
