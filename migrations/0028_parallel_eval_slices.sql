-- 按对手并行评测：保留 eval_results 为每个里程碑 1 行的聚合父记录，
-- 将象棋纯内战拆成 N 条 eval_slices 并发派发、逐片复核，集齐后幂等聚合回父行。

ALTER TABLE eval_results ADD COLUMN slice_count INTEGER NOT NULL DEFAULT 0 CHECK (slice_count >= 0);

CREATE TABLE eval_slices (
  id TEXT PRIMARY KEY,
  evaluation_id INTEGER NOT NULL REFERENCES eval_results(id) ON DELETE CASCADE,
  slice_index INTEGER NOT NULL CHECK (slice_index >= 0),
  opponent_milestone INTEGER NOT NULL,
  opponent_sha256 TEXT NOT NULL,
  opponent_key TEXT NOT NULL,
  pairs INTEGER NOT NULL CHECK (pairs >= 1),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'awaiting_verification', 'verifying', 'completed')),
  node_id TEXT REFERENCES worker_nodes(id) ON DELETE SET NULL,
  user_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
  report_key TEXT,
  wall_sec REAL NOT NULL DEFAULT 0,
  result_json TEXT,
  eval_telemetry TEXT,
  verify_telemetry TEXT,
  rejections INTEGER NOT NULL DEFAULT 0,
  last_rejected_node TEXT,
  rejection_reason TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (evaluation_id, slice_index),
  UNIQUE (evaluation_id, opponent_milestone)
) WITHOUT ROWID;

CREATE INDEX idx_eval_slices_eval_status ON eval_slices(evaluation_id, status, slice_index);
CREATE INDEX idx_eval_slices_report ON eval_slices(report_key) WHERE report_key IS NOT NULL;
CREATE INDEX idx_eval_slices_node_done ON eval_slices(node_id, completed_at) WHERE status = 'completed';

ALTER TABLE task_leases ADD COLUMN eval_slice_id TEXT;
CREATE INDEX idx_task_leases_eval_slice ON task_leases(eval_slice_id) WHERE eval_slice_id IS NOT NULL;

-- 租约过期/失败/取消时：切片租约仅退回对应 eval_slices 行，绝不重置聚合父行 eval_results。
DROP TRIGGER return_evaluation;
CREATE TRIGGER return_evaluation AFTER UPDATE OF status ON task_leases
WHEN OLD.status='leased' AND NEW.status IN ('expired','failed','cancelled') AND NEW.evaluation_id IS NOT NULL
BEGIN
  UPDATE eval_results SET status=CASE status WHEN 'running' THEN 'pending' ELSE 'awaiting_verification' END,
    node_id=CASE WHEN status='running' THEN NULL ELSE node_id END,
    user_id=CASE WHEN status='running' THEN NULL ELSE user_id END
    WHERE NEW.eval_slice_id IS NULL AND id=NEW.evaluation_id AND status IN ('running','verifying');
  UPDATE eval_slices SET status=CASE status WHEN 'running' THEN 'pending' ELSE 'awaiting_verification' END,
    node_id=CASE WHEN status='running' THEN NULL ELSE node_id END,
    user_id=CASE WHEN status='running' THEN NULL ELSE user_id END
    WHERE NEW.eval_slice_id IS NOT NULL AND id=NEW.eval_slice_id AND status IN ('running','verifying');
END;

-- 回退时一并作废被删里程碑对应的 eval_slices 报告，级联删除 eval_slices。
DROP TRIGGER rollback_training;
CREATE TRIGGER rollback_training AFTER UPDATE OF epoch ON training_runs
WHEN NEW.epoch > OLD.epoch
BEGIN
  UPDATE training_runs SET resume_requested_at = NULL WHERE id = NEW.id AND resume_requested_at IS NOT NULL;
  UPDATE task_leases SET status = 'cancelled', payload_json='{}', completed_at = NEW.updated_at
    WHERE run_id = NEW.id AND status = 'leased'
      AND (json_extract(payload_json, '$.kind') IN ('learn_round', 'verify_shards')
           OR evaluation_id IN (SELECT id FROM eval_results WHERE run_id = NEW.id AND milestone > NEW.current_round));
  UPDATE uploads SET keep_eval = 0, keep_eighth = 0
    WHERE id IN (SELECT checkpoint_key FROM eval_results WHERE run_id = NEW.id AND milestone > NEW.current_round AND checkpoint_key IS NOT NULL);
  UPDATE uploads SET invalidated = 1, retired_at = NEW.updated_at
    WHERE id IN (SELECT report_key FROM eval_results WHERE run_id = NEW.id AND milestone > NEW.current_round AND report_key IS NOT NULL)
      AND status = 'committed' AND invalidated = 0;
  UPDATE uploads SET invalidated = 1, retired_at = NEW.updated_at
    WHERE id IN (
      SELECT s.report_key FROM eval_slices s
      JOIN eval_results e ON e.id = s.evaluation_id
      WHERE e.run_id = NEW.id AND e.milestone > NEW.current_round AND s.report_key IS NOT NULL
    ) AND status = 'committed' AND invalidated = 0;
  DELETE FROM eval_results WHERE run_id = NEW.id AND milestone > NEW.current_round;
  UPDATE training_runs SET retention_dirty = 1 WHERE id = NEW.id AND retention_dirty = 0;
  UPDATE uploads SET invalidated = 1, retired_at = NEW.updated_at
    WHERE run_id = NEW.id AND kind = 'actor_model' AND round > NEW.current_round AND status = 'committed' AND invalidated = 0;
  UPDATE uploads SET invalidated = 1, retired_at = NEW.updated_at
    WHERE run_id = NEW.id AND kind = 'replay_chunk' AND round > NEW.current_round AND status = 'committed' AND invalidated = 0;
  UPDATE uploads SET retired_at = NULL WHERE run_id = NEW.id AND kind = 'actor_model' AND status = 'committed' AND invalidated = 0
    AND round > NEW.current_round - NEW.max_model_lag_rounds - 2;
  UPDATE uploads SET retired_at = NULL WHERE id IN (
    SELECT delta_base_key FROM uploads
    WHERE run_id = NEW.id AND kind = 'actor_model' AND status = 'committed' AND invalidated = 0
      AND round > NEW.current_round - NEW.max_model_lag_rounds - 2 AND delta_base_key IS NOT NULL
  ) AND status = 'committed' AND invalidated = 0;
  UPDATE uploads SET retired_at = NULL WHERE id IN (
    SELECT chunk_key FROM resume_replay_chunks WHERE resume_key = NEW.latest_resume_key
  ) AND status = 'committed' AND invalidated = 0;
  DELETE FROM round_metrics WHERE run_id = NEW.id AND round > NEW.current_round;
  DELETE FROM node_outcomes WHERE run_id = NEW.id AND model_round > NEW.current_round;
  UPDATE selfplay_shards SET status = 'pending', consumed_in_round = NULL,
      audit_status = CASE WHEN audit_status = 'pending' THEN NULL ELSE audit_status END
    WHERE run_id = NEW.id AND status = 'consumed' AND consumed_in_round > NEW.current_round;
  UPDATE selfplay_shards SET audit_status = NULL
    WHERE run_id = NEW.id AND status = 'consumed' AND audit_status = 'pending' AND (NOT EXISTS (SELECT 1 FROM uploads su WHERE su.id = selfplay_shards.object_key
        AND su.status = 'committed' AND su.invalidated = 0 AND su.deleting = 0) OR EXISTS (
      SELECT 1 FROM json_each(model_rounds) m WHERE NOT EXISTS (SELECT 1 FROM uploads u
        WHERE u.run_id = NEW.id AND u.kind = 'actor_model' AND u.round = m.value
          AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
          AND (u.delta_base_key IS NULL OR EXISTS (SELECT 1 FROM uploads b WHERE b.id = u.delta_base_key
            AND b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0)))));
  UPDATE selfplay_shards SET status = 'quarantined', verdict = 'rejected', reason_code = 'stale',
      quarantine_reason = CASE WHEN NOT EXISTS (SELECT 1 FROM uploads su WHERE su.id = selfplay_shards.object_key
        AND su.status = 'committed' AND su.invalidated = 0 AND su.deleting = 0) THEN '分片文件已清理' ELSE '权重已回退' END
    WHERE run_id = NEW.id AND status = 'pending' AND (model_round > NEW.current_round OR NOT EXISTS (SELECT 1 FROM uploads su WHERE su.id = selfplay_shards.object_key
        AND su.status = 'committed' AND su.invalidated = 0 AND su.deleting = 0) OR EXISTS (
      SELECT 1 FROM json_each(model_rounds) m WHERE NOT EXISTS (SELECT 1 FROM uploads u
        WHERE u.run_id = NEW.id AND u.kind = 'actor_model' AND u.round = m.value
          AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
          AND (u.delta_base_key IS NULL OR EXISTS (SELECT 1 FROM uploads b WHERE b.id = u.delta_base_key
            AND b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0)))));
  UPDATE selfplay_shards SET status = 'quarantined', quarantine_reason = (SELECT verification_reason FROM worker_nodes WHERE id = node_id)
    WHERE run_id = NEW.id AND status = 'pending' AND EXISTS (SELECT 1 FROM worker_nodes WHERE id = node_id AND verification_reason IS NOT NULL);
  UPDATE selfplay_shards SET epoch = NEW.epoch WHERE run_id = NEW.id AND status = 'pending';
  INSERT INTO audit_log (action, target_type, target_id, detail_json, created_at) VALUES
    ('system.run.rollback', 'training_run', NEW.id, json_object('source','system','from_round',OLD.current_round,
      'to_round',NEW.current_round,'epoch',NEW.epoch), NEW.updated_at);
  INSERT INTO run_notices (run_id, kind, round, body, occurred_at, created_at)
    VALUES (NEW.id, 'restart', NEW.current_round, printf('学习进程中断。训练回退 %d 轮，从第 %d 轮继续。',
      OLD.current_round - NEW.current_round, NEW.current_round), NEW.updated_at, NEW.updated_at);
END;

-- 清理待复核切片报告时，将对应切片退回 pending。
DROP TRIGGER claim_artifact_deletion;
CREATE TRIGGER claim_artifact_deletion AFTER UPDATE OF deleting ON uploads
WHEN OLD.deleting=0 AND NEW.deleting=1
BEGIN
  UPDATE training_runs SET restore_blocked=1 WHERE id=NEW.run_id AND status='archived' AND (
    NEW.id IS latest_resume_key
    OR (NEW.kind='actor_model' AND NEW.status='committed' AND NEW.invalidated=0 AND NEW.round=latest_resume_round)
    OR (NEW.kind='replay_chunk' AND EXISTS (
      SELECT 1 FROM resume_replay_chunks c WHERE c.resume_key=latest_resume_key AND c.chunk_key=NEW.id
    ))
  );
  UPDATE eval_results SET checkpoint_key=NULL,
    status=CASE WHEN status IN ('pending','running','awaiting_verification','verifying') THEN 'retired' ELSE status END
    WHERE checkpoint_key=NEW.id;
  UPDATE eval_results SET status='pending',report_key=NULL,node_id=NULL,user_id=NULL
    WHERE report_key=NEW.id AND status IN ('awaiting_verification','verifying');
  UPDATE eval_slices SET status='pending',report_key=NULL,node_id=NULL,user_id=NULL
    WHERE report_key=NEW.id AND status IN ('awaiting_verification','verifying');
  UPDATE selfplay_shards SET audit_status = NULL
    WHERE run_id = NEW.run_id AND audit_status = 'pending' AND (
      (NEW.kind = 'shard' AND object_key = NEW.id)
      OR (NEW.kind = 'actor_model' AND NEW.status = 'committed' AND NEW.invalidated = 0 AND EXISTS (
        SELECT 1 FROM json_each(model_rounds) m WHERE NOT EXISTS (SELECT 1 FROM uploads u
            WHERE u.run_id = NEW.run_id AND u.kind = 'actor_model' AND u.round = m.value
              AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
              AND (u.delta_base_key IS NULL OR EXISTS (SELECT 1 FROM uploads b WHERE b.id = u.delta_base_key
                AND b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0))))));
  UPDATE selfplay_shards SET status = 'quarantined', verdict = 'rejected', reason_code = 'stale',
      quarantine_reason = CASE WHEN NEW.kind = 'shard' THEN '分片文件已清理' ELSE '权重已清理' END
    WHERE run_id = NEW.run_id AND status = 'pending' AND (
      (NEW.kind = 'shard' AND object_key = NEW.id)
      OR (NEW.kind = 'actor_model' AND NEW.status = 'committed' AND NEW.invalidated = 0 AND EXISTS (
        SELECT 1 FROM json_each(model_rounds) m WHERE NOT EXISTS (SELECT 1 FROM uploads u
            WHERE u.run_id = NEW.run_id AND u.kind = 'actor_model' AND u.round = m.value
              AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
              AND (u.delta_base_key IS NULL OR EXISTS (SELECT 1 FROM uploads b WHERE b.id = u.delta_base_key
                AND b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0))))));
END;

-- 保护在途/待复核 eval_slices 的报告文件。
DROP VIEW storage_files;
CREATE VIEW storage_files AS
SELECT u.id,u.run_id,u.kind,u.round,u.created_at,u.status,u.deleting,u.size_bytes,u.stored_bytes,
  (r.status='archived' AND (u.id IS r.latest_resume_key OR
    (u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND u.round=r.latest_resume_round) OR
    (u.kind='replay_chunk' AND EXISTS (
      SELECT 1 FROM resume_replay_chunks c WHERE c.resume_key=r.latest_resume_key AND c.chunk_key=u.id
    )))) AS breaks_resume,
  CASE
    WHEN u.status='deleted' THEN 'deleted'
    WHEN u.deleting THEN 'deleting'
    WHEN u.kind='actor_model' AND EXISTS (
      SELECT 1 FROM eval_results e, json_each(e.opponents_json) o WHERE e.run_id=u.run_id
        AND e.status IN ('running','awaiting_verification','verifying') AND o.value->>'$.object_key'=u.id)
      THEN 'pending_evaluation'
    WHEN r.status='archived' THEN NULL
    WHEN EXISTS (SELECT 1 FROM pending_publish p WHERE p.upload_id=u.id) THEN 'pending_publish'
    WHEN u.id IS r.latest_resume_key
      OR (u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND r.latest_resume_round=u.round)
      OR (u.kind='replay_chunk' AND u.status='committed' AND u.invalidated=0 AND EXISTS (
        SELECT 1 FROM resume_replay_chunks c
        JOIN uploads rs ON rs.id = c.resume_key
        WHERE c.chunk_key = u.id
          AND (c.resume_key = r.latest_resume_key OR (rs.status = 'committed' AND rs.invalidated = 0 AND rs.deleting = 0 AND rs.retired_at IS NULL))
      ))
      THEN 'resume_required'
    WHEN u.id IS r.latest_actor_model_key THEN 'current_model'
    WHEN u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND (
      u.id IS r.latest_actor_anchor_key
      OR EXISTS (
        SELECT 1 FROM uploads d
        WHERE d.delta_base_key = u.id AND d.status = 'committed' AND d.invalidated = 0 AND d.deleting = 0
      )
    ) THEN 'delta_base'
    WHEN EXISTS (SELECT 1 FROM task_leases l WHERE l.run_id=u.run_id AND l.status='leased'
      AND l.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND (l.id=u.lease_id OR u.id IN (SELECT value FROM json_each(l.payload_json,'$.files'))))
      THEN 'active_task'
    WHEN EXISTS (SELECT 1 FROM eval_results e WHERE (e.checkpoint_key=u.id OR e.report_key=u.id)
      AND e.status IN ('pending','running','awaiting_verification','verifying','disputed'))
      OR EXISTS (SELECT 1 FROM eval_slices s WHERE s.report_key=u.id
      AND s.status IN ('running','awaiting_verification','verifying'))
      THEN 'pending_evaluation'
    WHEN u.kind='shard' AND EXISTS (SELECT 1 FROM selfplay_shards s WHERE s.id=u.lease_id AND s.object_key=u.id AND s.audit_status='pending')
      THEN 'pending_audit'
    WHEN u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND EXISTS (
      SELECT 1 FROM selfplay_shards s,json_each(s.model_rounds) m WHERE s.run_id=u.run_id AND s.audit_status='pending' AND m.value=u.round)
      THEN 'pending_audit'
    WHEN u.kind='shard' AND EXISTS (SELECT 1 FROM selfplay_shards s WHERE s.id=u.lease_id AND s.object_key=u.id AND s.status='pending') THEN 'pending_shard'
    WHEN u.kind='shard' AND EXISTS (SELECT 1 FROM selfplay_shards s WHERE s.id=u.lease_id AND s.object_key=u.id
      AND s.status='consumed' AND s.consumed_in_round>r.latest_resume_round) THEN 'rollback_shard'
    WHEN u.kind='actor_model' AND u.invalidated=0 AND u.status='committed' AND EXISTS (
      SELECT 1 FROM selfplay_shards s,json_each(s.model_rounds) m WHERE s.run_id=u.run_id AND s.status='pending' AND m.value=u.round)
      THEN 'shard_verification'
    WHEN u.kind='actor_model' AND u.invalidated=0 AND u.status='committed' AND EXISTS (
      SELECT 1 FROM selfplay_shards s,json_each(s.model_rounds) m WHERE s.run_id=u.run_id AND s.status='consumed'
        AND s.consumed_in_round>r.latest_resume_round AND m.value=u.round) THEN 'rollback_shard'
    WHEN u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND u.round BETWEEN r.current_round-r.max_model_lag_rounds AND r.current_round
      THEN 'model_lag'
    WHEN u.kind='report' AND u.status='committed' THEN 'report_history'
  END AS protection
FROM uploads u JOIN training_runs r ON r.id=u.run_id;
