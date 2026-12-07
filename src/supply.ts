import {
  TARGET_SHARD_SEC,
  actorBudget,
  shardFitsLag,
  neededRows,
  nextBatchEta,
  supplyLimit,
  type Supply,
} from "./dispatch";
import { effectiveEvalsFull } from "./auto-budget";
import type { TrainingRunRow } from "./domain";

// The active learner has already reserved its inputs. Deferred positions return when its lease ends.
export function pendingSupply(run: string, now: string) {
  return `SELECT COALESCE(SUM(s.rows_count),0) FROM selfplay_shards s WHERE s.run_id=${run} AND s.status='pending'
    AND s.model_round >= (SELECT current_round-max_model_lag_rounds FROM training_runs WHERE id=${run})
    AND s.id NOT IN (SELECT j.value->>'$.shard_id' FROM task_leases l,json_each(l.payload_json,'$.shards') j
      WHERE l.run_id=${run} AND l.role='learner' AND l.status='leased' AND l.expires_at>${now})`;
}

export async function runSupply(
  db: D1Database,
  run: TrainingRunRow,
  now: number,
  nodeId = "",
) {
  const at = new Date(now).toISOString();
  const [pending, active, rates, learning] = await db.batch<
    Record<string, unknown>
  >([
    // 对弈用的是已发布权重：轮次取已发布上传记录的 round，没有权重时为 0（docs/learner-pipeline.md）。
    db.prepare(`SELECT (${pendingSupply("?1", "?2")}) AS n,
      COALESCE((SELECT u.round FROM uploads u WHERE u.id = ?3), 0) AS published`).bind(run.id, at, run.latest_actor_model_key ?? null),
    db
      .prepare(
        `SELECT node_id, leased_at, payload_json->>'$.estimated_rows' AS rows, payload_json->>'$.target_evals' AS evals
      FROM task_leases WHERE run_id=? AND role='actor' AND status='leased' AND expires_at>?`,
      )
      .bind(run.id, at),
    db
      .prepare(
        "SELECT node_id,actor_seconds,COALESCE(actor_play_seconds,actor_seconds) AS play_seconds,actor_evals,actor_rows FROM node_run_speeds WHERE run_id=? AND actor_evals>0",
      )
      .bind(run.id),
    db
      .prepare(
        `SELECT leased_at FROM task_leases
         WHERE run_id=? AND role='learner' AND status='leased'
           AND COALESCE(task_kind, json_extract(payload_json, '$.kind')) = 'learn_round'
           AND expires_at>? LIMIT 1`,
      )
      .bind(run.id, at),
  ]);
  const speeds = new Map(
    rates.results.map((r) => [
      String(r.node_id),
      {
        rate: Number(r.actor_evals) / Number(r.play_seconds),
        transfer: Math.max(0, Number(r.actor_seconds) - Number(r.play_seconds)),
      },
    ]),
  );
  const shardSeconds = (node: { rate: number; transfer: number }, evals: number) =>
    node.transfer + evals / node.rate;
  const recent = rates.results.reduce<{ rows: number; evals: number }>(
    (v, r) => ({
      rows: v.rows + Number(r.actor_rows),
      evals: v.evals + Number(r.actor_evals),
    }),
    { rows: 0, evals: 0 },
  );
  const evalsPerRow =
    recent.rows > 0
      ? recent.evals / recent.rows
      : effectiveEvalsFull(run.config_overrides_json);
  const speed = speeds.get(nodeId) ?? null;
  const targetEvals = actorBudget(
    run.samples_per_round,
    run.reuse,
    evalsPerRow,
    speed?.rate ?? null,
    speed?.transfer,
  );
  const estimatedRows = Math.max(1, Math.round(targetEvals / evalsPerRow));
  const ownSeconds = speed ? shardSeconds(speed, targetEvals) : null;
  let sustainedRowsPerSec = 0;
  const arrivals = active.results.map((l) => {
    const leaseNodeId = String(l.node_id);
    const node = speeds.get(leaseNodeId);
    const evals = Number(l.evals);
    const duration = node && evals > 0 ? shardSeconds(node, evals) : TARGET_SHARD_SEC;
    const rows = Number(l.rows);
    if (leaseNodeId !== nodeId && rows > 0 && duration > 0) {
      sustainedRowsPerSec += rows / duration;
    }
    return {
      seconds: Math.max(
        1,
        duration - (now - Date.parse(String(l.leased_at))) / 1000,
      ),
      rows,
    };
  });
  const available = Number(pending.results[0].n);
  const publishedRound = Number(pending.results[0].published);
  // 分片按训练进度判断过期，对弈却用已发布轮次：可用轮差先扣掉还没发布的轮次。
  const remainingLag = run.max_model_lag_rounds - (run.current_round - publishedRound);
  const needed = neededRows(
    run.samples_per_round,
    run.reuse,
    run.sample_credit,
  );
  const supply: Supply = {
    round_seconds: run.round_seconds,
    shard_seconds: rates.results.length
      ? rates.results.reduce((n, r) => n + Number(r.actor_seconds), 0) /
        rates.results.length
      : null,
    needed_rows: needed,
    pending_rows: available,
    in_flight_rows: arrivals.reduce((n, a) => n + a.rows, 0),
    // 剩余轮差为负时上限按 0 显示；派单条件 pending + in_flight < limit_rows 同样不成立，fitsLag 仍用原始剩余轮差。
    limit_rows: Math.max(0, supplyLimit(
      run.samples_per_round,
      run.reuse,
      remainingLag,
      run.rows_per_round,
      learning.results.length > 0,
    )),
  };
  const eta = nextBatchEta(needed - available, arrivals, sustainedRowsPerSec);
  const learnSec = run.round_seconds ?? 60;
  const nextSlot = learning.results[0]
    ? Math.max(
        1,
        learnSec -
          (now - Date.parse(String(learning.results[0].leased_at))) / 1000,
      )
    : Number.isFinite(eta)
      ? eta + learnSec
      : learnSec;
  const fitsLag = shardFitsLag(
    remainingLag,
    learnSec,
    learning.results.length ? nextSlot : null,
    ownSeconds ?? TARGET_SHARD_SEC,
  );
  return {
    supply,
    fitsLag,
    eta,
    nextSlot,
    ownSeconds,
    targetEvals,
    estimatedRows,
    evalsPerRow,
    sustainedRowsPerSec,
    isLearning: learning.results.length > 0,
    publishedRound,
  };
}
