import { onlineSince, sessionOnlineSince } from "./timing";
import type { TrainingRunRow } from "./types";

export const HANDOVER_MIN_CLIENT_VERSION = 12;
const HANDOVER_UPLOAD_GRACE_MS = 5 * 60_000;

export interface LiveSession { run_id: string; epoch: number; round: number; session_id: string }

export async function rollbackIfUnavailable(db: D1Database, run: TrainingRunRow, now: string) {
  const nowMs = Date.parse(now);
  const v12Cutoff = sessionOnlineSince(nowMs);
  const legacyCutoff = onlineSince(nowMs);
  const handoverGraceSince = new Date(nowMs - HANDOVER_UPLOAD_GRACE_MS).toISOString();
  // 此写入复核学习会话持有者并递增 epoch，rollback_training 同步回退关联数据，见 docs/d1-triggers.md。
  const updated = await db.prepare(
    `UPDATE training_runs AS r SET epoch = epoch + 1, current_round = latest_resume_round,
       session_node = NULL, session_id = NULL, learned_at = NULL, resume_requested_at = NULL, updated_at = ?1,
       (latest_actor_model_key, latest_actor_model_sha256, latest_actor_model_size,
        latest_actor_anchor_key, latest_actor_anchor_sha256, latest_actor_anchor_size, latest_actor_anchor_round) =
         (SELECT u.object_key, u.sha256, u.size_bytes,
                 COALESCE(b.object_key, u.object_key),
                 COALESCE(b.sha256, u.sha256),
                 COALESCE(b.size_bytes, u.size_bytes),
                 COALESCE(b.round, u.round)
          FROM uploads u
          LEFT JOIN uploads b ON b.id = u.delta_base_key
          WHERE u.run_id = r.id AND u.round = r.latest_resume_round
            AND u.kind = 'actor_model' AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0),
       latest_actor_is_delta = COALESCE(
         (SELECT CASE WHEN u.delta_base_key IS NOT NULL THEN 1 ELSE 0 END
          FROM uploads u
          WHERE u.run_id = r.id AND u.round = r.latest_resume_round
            AND u.kind = 'actor_model' AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0),
         0
       ),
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
         WHERE n.id = r.session_node AND r.session_id IS NOT NULL
           AND n.last_seen_at >= CASE
             WHEN COALESCE(json_extract(n.capabilities_json, '$.client_version'), 0) >= ${HANDOVER_MIN_CLIENT_VERSION} THEN ?5
             ELSE ?6
           END
           AND n.status <> 'quarantined' AND p.approval_status = 'approved' AND (p.role = 'admin' OR p.can_learn)
           AND p.verification_reason IS NULL)
       AND NOT EXISTS (
         SELECT 1 FROM task_leases hl
         JOIN uploads u ON u.lease_id = hl.id AND u.kind = 'resume' AND u.status IN ('issued', 'committed') AND u.status = 'issued'
         WHERE hl.run_id = r.id AND hl.role = 'learner' AND hl.status = 'completed'
           AND hl.model_round = r.current_round
           AND hl.completed_at >= ?7
           AND json_extract(hl.payload_json, '$.release_session') = 1
           AND u.last_grant_at >= ?7)
     RETURNING *`,
  ).bind(now, run.id, run.epoch, run.current_round, v12Cutoff, legacyCutoff, handoverGraceSince).first<TrainingRunRow>();
  return updated;
}
