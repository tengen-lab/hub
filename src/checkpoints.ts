import { onlineSince } from "./timing";
import type { TrainingRunRow } from "./types";

export interface LiveSession { run_id: string; epoch: number; round: number; session_id: string }

export async function rollbackIfUnavailable(db: D1Database, run: TrainingRunRow, now: string) {
  // 此写入复核学习会话持有者并递增 epoch，rollback_training 同步回退关联数据，见 docs/d1-triggers.md。
  const updated = await db.prepare(
    `UPDATE training_runs AS r SET epoch = epoch + 1, current_round = latest_resume_round,
       session_node = NULL, session_id = NULL, learned_at = NULL, resume_requested_at = NULL, updated_at = ?1,
       (latest_actor_model_key, latest_actor_model_sha256, latest_actor_model_size) =
         (SELECT object_key, sha256, size_bytes FROM uploads WHERE run_id = r.id AND round = r.latest_resume_round
          AND kind = 'actor_model' AND status = 'committed' AND invalidated = 0 AND deleting = 0),
       sample_credit = COALESCE((SELECT sample_credit FROM round_metrics WHERE run_id=r.id AND round=r.latest_resume_round),0),
       (total_evals, total_games, total_rows, total_flops, total_samples_trained) =
         (SELECT COALESCE(b.total_evals,0)+COALESCE(SUM(m.evals_added),0),COALESCE(b.total_games,0)+COALESCE(SUM(m.games_added),0),
                 COALESCE(b.total_rows,0)+COALESCE(SUM(m.rows_added),0),COALESCE(b.total_flops,0)+COALESCE(SUM(m.flops_added),0),
                 COALESCE(b.samples_trained,0)+COALESCE(SUM(m.samples_trained),0)
          FROM training_runs base LEFT JOIN run_imports b ON b.run_id=base.id
          LEFT JOIN round_metrics m ON m.run_id=base.id AND m.round>COALESCE(b.round,0) AND m.round<=r.latest_resume_round
          WHERE base.id=r.id)
     WHERE r.id = ?2 AND status = 'active' AND epoch = ?3 AND current_round = ?4 AND latest_resume_round < current_round
       AND NOT EXISTS (
         SELECT 1 FROM node_presence n JOIN user_profiles p ON p.user_id = n.user_id
         WHERE n.id = r.session_node AND r.session_id IS NOT NULL AND n.last_seen_at >= ?5
           AND n.status <> 'quarantined' AND p.approval_status = 'approved' AND (p.role = 'admin' OR p.can_learn)
           AND p.verification_reason IS NULL)
     RETURNING *`,
  ).bind(now, run.id, run.epoch, run.current_round, onlineSince(Date.parse(now))).first<TrainingRunRow>();
  return updated;
}
