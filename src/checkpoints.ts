import type { TrainingRunRow } from "./types";

export interface LocalResume { run_id: string; sha256: string }

export async function rollbackIfUnavailable(db: D1Database, run: TrainingRunRow, now: string) {
  // Recheck the epoch, checkpoint and all known holders in the same write as the rollback.
  const updated = await db.prepare(
    `UPDATE training_runs AS r SET epoch = epoch + 1, current_round = latest_resume_round,
       current_resume_sha256 = latest_resume_sha256, updated_at = ?1,
       (latest_actor_model_key, latest_actor_model_sha256, latest_actor_model_size) =
         (SELECT object_key, sha256, size_bytes FROM uploads WHERE run_id = r.id AND round = r.latest_resume_round
          AND kind = 'actor_model' AND status = 'committed' AND invalidated = 0 AND deleting = 0),
       (total_evals, total_games, total_rows, total_flops) =
         (SELECT SUM(evals_added), SUM(games_added), SUM(rows_added), SUM(flops_added)
          FROM round_metrics WHERE run_id = r.id AND round <= r.latest_resume_round)
     WHERE r.id = ?2 AND status = 'active' AND epoch = ?3 AND current_round = ?4 AND latest_resume_round < current_round
       AND NOT EXISTS (
         SELECT 1 FROM node_resumes c JOIN worker_nodes n ON n.id = c.node_id JOIN user_profiles p ON p.user_id = n.user_id
         WHERE c.run_id = r.id AND c.sha256 = r.current_resume_sha256 AND n.last_seen_at >= ?5
           AND n.status <> 'quarantined' AND p.approval_status = 'approved' AND (p.role = 'admin' OR p.can_learn)
           AND (p.role = 'admin' OR NOT EXISTS (SELECT 1 FROM worker_nodes q WHERE q.user_id = p.user_id AND q.verification_reason IS NOT NULL)))
     RETURNING *`,
  ).bind(now, run.id, run.epoch, run.current_round, new Date(Date.parse(now) - 600_000).toISOString()).first<TrainingRunRow>();
  return updated;
}
