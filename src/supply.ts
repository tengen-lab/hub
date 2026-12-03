import { nextBatchEta, supplyLimit, type Supply } from "./dispatch";
import type { TrainingRunRow } from "./domain";

// Offered inputs are already being processed. Deferred inputs count again when the lease ends.
export function pendingSupply(run: string, now: string) {
  return `SELECT COUNT(*) FROM selfplay_shards s WHERE s.run_id=${run} AND s.status='pending' AND s.id NOT IN (
    SELECT j.value->>'$.shard_id' FROM task_leases l,json_each(l.payload_json,'$.shards') j
    WHERE l.run_id=${run} AND l.role='learner' AND l.status='leased' AND l.expires_at>${now})`;
}

export async function runSupply(db: D1Database, run: TrainingRunRow, now: number, nodeId = "") {
  const [pending, active, rates, learning] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT (${pendingSupply("?1","?2")}) AS n`).bind(run.id,new Date(now).toISOString()),
    db.prepare("SELECT node_id, leased_at FROM task_leases WHERE run_id=? AND role='actor' AND status='leased' AND expires_at>?")
      .bind(run.id, new Date(now).toISOString()),
    db.prepare("SELECT node_id, actor_seconds FROM node_run_speeds WHERE run_id=? AND actor_seconds IS NOT NULL").bind(run.id),
    db.prepare("SELECT leased_at FROM task_leases WHERE run_id=? AND role='learner' AND status='leased' AND model_round IS NOT NULL AND expires_at>? LIMIT 1")
      .bind(run.id,new Date(now).toISOString()),
  ]);
  const known = new Map(rates.results.map((r) => [String(r.node_id), Number(r.actor_seconds)]));
  const fallback = known.size ? [...known.values()].reduce((a, b) => a + b, 0) / known.size : null;
  const durations = active.results.map((l) => known.get(String(l.node_id)) ?? fallback);
  const shardSeconds = durations.length && fallback !== null ? durations.reduce<number>((s, n) => s + n!, 0) / durations.length : fallback;
  const available = Number(pending.results[0].n);
  const arrivals = active.results.map((l, i) => Math.max(1, (durations[i] ?? 60) - (now - Date.parse(String(l.leased_at))) / 1000));
  const waiting = available < run.shards_per_round && run.learned_at ? Math.max(0, (now - Date.parse(run.learned_at)) / 1000) : 0;
  const supply: Supply = { round_seconds: run.round_seconds, absorbed_per_round: run.absorbed_per_round,
    shard_seconds: shardSeconds, pending: available, in_flight: arrivals.length,
    limit: supplyLimit(run.shards_per_round, run.max_model_lag_rounds, run.round_seconds, run.absorbed_per_round, shardSeconds, waiting, learning.results.length>0) };
  const eta=nextBatchEta(run.shards_per_round-available,arrivals);
  const learnSec=run.round_seconds??60;
  const nextSlot=learning.results[0] ? Math.max(1,learnSec-(now-Date.parse(String(learning.results[0].leased_at)))/1000)
    : Number.isFinite(eta) ? eta+learnSec : learnSec;
  return { supply, eta, nextSlot, ownSeconds: known.get(nodeId) ?? fallback };
}
