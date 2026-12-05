-- 支持增量回放段（replay_chunk）与锚点轮次无损权重差分（delta_base_key）：
-- 1) 状态小包 resume 与不可变回放段解耦，避免大经验池每次续训存档重复全量上传；
-- 2) 非锚点轮次 actor_model 可只上传相对锚点全量权重的无损 XOR+zstd 差分，且锚点元数据直接冗余在 training_runs 上做到零额外 D1 行读。

ALTER TABLE training_runs ADD COLUMN latest_actor_anchor_key TEXT;
ALTER TABLE training_runs ADD COLUMN latest_actor_anchor_sha256 TEXT;
ALTER TABLE training_runs ADD COLUMN latest_actor_anchor_size INTEGER;
ALTER TABLE training_runs ADD COLUMN latest_actor_anchor_round INTEGER;
ALTER TABLE training_runs ADD COLUMN latest_actor_is_delta INTEGER NOT NULL DEFAULT 0;

UPDATE training_runs
SET latest_actor_anchor_key = latest_actor_model_key,
    latest_actor_anchor_sha256 = latest_actor_model_sha256,
    latest_actor_anchor_size = latest_actor_model_size,
    latest_actor_anchor_round = current_round,
    latest_actor_is_delta = 0
WHERE latest_actor_model_key IS NOT NULL;

DROP VIEW storage_files;
DROP TRIGGER rollback_training;
DROP TRIGGER retain_new_evaluation;
DROP TRIGGER refresh_evaluation_retention;
DROP TRIGGER grant_active_upload;
DROP TRIGGER charge_new_upload;
DROP TRIGGER update_grant_charge;
DROP TRIGGER commit_current_upload;
DROP TRIGGER count_stored_bytes;
DROP TRIGGER forget_upload;
DROP TRIGGER claim_artifact_deletion;

CREATE TABLE uploads_new (
  id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('shard', 'report', 'actor_model', 'resume', 'replay_chunk')),
  round INTEGER NOT NULL,
  object_key TEXT GENERATED ALWAYS AS (id) VIRTUAL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'superseded', 'committed', 'deleted')),
  created_at TEXT NOT NULL,
  grant_times TEXT NOT NULL,
  last_grant_at TEXT NOT NULL,
  retired_at TEXT,
  invalidated INTEGER NOT NULL DEFAULT 0,
  deleting INTEGER NOT NULL DEFAULT 0,
  cleanup_id TEXT,
  stored_bytes INTEGER,
  observed_at TEXT,
  milestone_at TEXT,
  keep_rank INTEGER NOT NULL DEFAULT 0,
  keep_eighth INTEGER NOT NULL DEFAULT 0,
  keep_eval INTEGER NOT NULL DEFAULT 0,
  delta_base_key TEXT
) WITHOUT ROWID;

INSERT INTO uploads_new (
  id, lease_id, run_id, user_id, kind, round, sha256, size_bytes, status,
  created_at, grant_times, last_grant_at, retired_at, invalidated, deleting,
  cleanup_id, stored_bytes, observed_at, milestone_at, keep_rank, keep_eighth, keep_eval
)
SELECT
  id, lease_id, run_id, user_id, kind, round, sha256, size_bytes, status,
  created_at, grant_times, last_grant_at, retired_at, invalidated, deleting,
  cleanup_id, stored_bytes, observed_at, milestone_at, keep_rank, keep_eighth, keep_eval
FROM uploads;

DROP TABLE uploads;
ALTER TABLE uploads_new RENAME TO uploads;

CREATE UNIQUE INDEX uploads_current ON uploads(lease_id, kind)
  WHERE status IN ('issued', 'committed') AND kind <> 'replay_chunk';
CREATE INDEX expired_quota ON uploads(user_id, json_extract(grant_times,'$[0]'))
  WHERE json_array_length(grant_times)>0;
CREATE INDEX abandoned_uploads ON uploads(last_grant_at)
  WHERE status IN ('issued','superseded');
CREATE INDEX retired_uploads ON uploads(MAX(julianday(retired_at)+2.0/24,COALESCE(julianday(milestone_at)+30,0)))
  WHERE status='committed' AND retired_at IS NOT NULL AND keep_rank=0 AND keep_eighth=0 AND keep_eval=0;
CREATE INDEX ranked_weight_keys ON uploads(run_id) WHERE keep_rank=1;
CREATE INDEX deleted_uploads ON uploads(last_grant_at) WHERE status='deleted';
CREATE INDEX pending_deletions ON uploads(deleting) WHERE deleting=1;
CREATE INDEX actor_versions ON uploads(run_id,round) WHERE status='committed' AND kind='actor_model';
CREATE INDEX resume_versions ON uploads(run_id,round) WHERE status='committed' AND kind='resume';
CREATE INDEX replay_chunk_versions ON uploads(run_id,round) WHERE status='committed' AND kind='replay_chunk';
CREATE INDEX replay_chunk_sha ON uploads(run_id,sha256) WHERE kind='replay_chunk' AND status IN ('issued','committed');
CREATE INDEX active_replay_chunks ON uploads(run_id) WHERE kind='replay_chunk' AND status='committed' AND retired_at IS NULL;
CREATE INDEX actor_delta_base ON uploads(delta_base_key) WHERE delta_base_key IS NOT NULL AND status='committed';

-- 记录每份增量续训存档所引用的不可变回放段（按顺序排列）。
CREATE TABLE resume_replay_chunks (
  resume_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  chunk_key TEXT NOT NULL,
  PRIMARY KEY (resume_key, seq)
) WITHOUT ROWID;
CREATE INDEX resume_replay_chunks_by_chunk ON resume_replay_chunks(chunk_key);

CREATE TRIGGER check_resume_replay_chunk BEFORE INSERT ON resume_replay_chunks
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM uploads u
    WHERE u.id = NEW.chunk_key AND u.kind = 'replay_chunk'
      AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
  ) THEN RAISE(ABORT, 'artifact_registration_changed') END;
END;

CREATE TRIGGER grant_active_upload BEFORE INSERT ON uploads
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM storage_orphans WHERE object_key=NEW.id AND deleting=1)
    THEN RAISE(ABORT, 'artifact_deleting') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM task_leases l WHERE l.id = NEW.lease_id AND (
      (l.status = 'leased' AND l.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      OR (NEW.kind IN ('resume', 'replay_chunk') AND l.task_kind = 'learn_round' AND l.status = 'completed'
        AND json_extract(l.payload_json, '$.upload_resume') = 1
        AND EXISTS (
          SELECT 1 FROM training_runs r
          WHERE r.id = l.run_id AND r.epoch = json_extract(l.payload_json, '$.epoch')
            AND (r.session_node IS NULL OR r.session_node = l.node_id)
            AND r.status <> 'archived'
            AND r.verification_pause_reason IS NULL
            AND r.latest_resume_round < l.model_round
            AND EXISTS (
              SELECT 1 FROM uploads m
              WHERE m.run_id = r.id AND m.kind = 'actor_model' AND m.round = l.model_round
                AND m.status = 'committed' AND m.invalidated = 0 AND m.deleting = 0
            )
        )
        AND EXISTS (
          SELECT 1 FROM worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id
          WHERE n.id = l.node_id AND n.status <> 'quarantined'
            AND p.approval_status = 'approved'
            AND (p.role = 'admin' OR p.can_learn)
            AND p.verification_reason IS NULL
        ))
    )
  ) THEN RAISE(ABORT, 'lease_not_active') END;
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM uploads WHERE id=NEW.id)
      AND (SELECT COUNT(*) FROM uploads WHERE id>=substr(NEW.id,1,instr(NEW.id,NEW.lease_id)+length(NEW.lease_id)) AND
           id<substr(NEW.id,1,instr(NEW.id,NEW.lease_id)+length(NEW.lease_id))||'~') >= (CASE WHEN NEW.kind='replay_chunk' THEN 32 ELSE 4 END)
    THEN RAISE(ABORT, 'too_many_upload_versions') END;
  SELECT CASE WHEN EXISTS (SELECT 1 FROM uploads WHERE id=NEW.id AND size_bytes <> NEW.size_bytes)
    THEN RAISE(ABORT, 'conflicting_upload_size') END;
END;

CREATE TRIGGER charge_new_upload AFTER INSERT ON uploads
BEGIN
  UPDATE user_profiles SET upload_bytes=upload_bytes+NEW.size_bytes WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER update_grant_charge AFTER UPDATE OF grant_times ON uploads
BEGIN
  UPDATE user_profiles SET upload_bytes=upload_bytes+NEW.size_bytes*(json_array_length(NEW.grant_times)-json_array_length(OLD.grant_times))
    WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER commit_current_upload BEFORE UPDATE OF status ON uploads
WHEN NEW.status = 'committed' AND (OLD.status <> 'issued' OR OLD.deleting)
BEGIN
  SELECT RAISE(ABORT, 'artifact_registration_changed');
END;

CREATE TRIGGER count_stored_bytes AFTER UPDATE OF stored_bytes ON uploads
WHEN OLD.stored_bytes IS NOT NEW.stored_bytes
BEGIN
  INSERT INTO storage_totals VALUES(NEW.run_id,NEW.kind,(NEW.stored_bytes IS NOT NULL)-(OLD.stored_bytes IS NOT NULL),
    COALESCE(NEW.stored_bytes,0)-COALESCE(OLD.stored_bytes,0))
    ON CONFLICT(run_id,kind) DO UPDATE SET files=files+excluded.files,bytes=bytes+excluded.bytes;
END;

CREATE TRIGGER forget_upload AFTER DELETE ON uploads
BEGIN
  UPDATE user_profiles SET upload_bytes=upload_bytes-OLD.size_bytes*json_array_length(OLD.grant_times)
    WHERE user_id=OLD.user_id AND json_array_length(OLD.grant_times)>0;
  UPDATE storage_totals SET files=files-1,bytes=bytes-OLD.stored_bytes
    WHERE run_id=OLD.run_id AND kind=OLD.kind AND OLD.stored_bytes IS NOT NULL;
  DELETE FROM resume_replay_chunks WHERE resume_key=OLD.id;
END;

CREATE TRIGGER delete_resume_chunk_refs AFTER UPDATE OF status ON uploads
WHEN NEW.status='deleted' AND NEW.kind='resume'
BEGIN
  DELETE FROM resume_replay_chunks WHERE resume_key=NEW.id;
END;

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
END;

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
      AND e.status IN ('pending','running','awaiting_verification','verifying','disputed')) THEN 'pending_evaluation'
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

CREATE TRIGGER retain_new_evaluation AFTER INSERT ON eval_results
BEGIN
  UPDATE uploads SET milestone_at=COALESCE(milestone_at,NEW.created_at),keep_eval=1,
    keep_eighth=MAX(keep_eighth,COALESCE(NEW.milestone_ordinal%8=0,0)) WHERE id=NEW.checkpoint_key;
  UPDATE training_runs SET retention_dirty=1 WHERE id=NEW.run_id AND retention_dirty=0;
END;

CREATE TRIGGER refresh_evaluation_retention AFTER UPDATE OF status ON eval_results WHEN NEW.status<>OLD.status
BEGIN
  UPDATE uploads SET keep_eval=EXISTS(SELECT 1 FROM eval_results e WHERE e.checkpoint_key=uploads.id AND
    e.status IN ('pending','running','awaiting_verification','verifying','disputed')) WHERE id=NEW.checkpoint_key;
  UPDATE training_runs SET retention_dirty=1 WHERE id=NEW.run_id AND retention_dirty=0;
END;

CREATE TRIGGER rollback_training AFTER UPDATE OF epoch ON training_runs
WHEN NEW.epoch > OLD.epoch
BEGIN
  UPDATE training_runs SET resume_requested_at = NULL WHERE id = NEW.id AND resume_requested_at IS NOT NULL;
  UPDATE task_leases SET status = 'cancelled', payload_json='{}', completed_at = NEW.updated_at
    WHERE run_id = NEW.id AND status = 'leased'
      AND (json_extract(payload_json, '$.kind') = 'learn_round'
           OR evaluation_id IN (SELECT id FROM eval_results WHERE run_id = NEW.id AND milestone > NEW.current_round));
  UPDATE uploads SET keep_eval = 0, keep_eighth = 0
    WHERE id IN (SELECT checkpoint_key FROM eval_results WHERE run_id = NEW.id AND milestone > NEW.current_round AND checkpoint_key IS NOT NULL);
  UPDATE uploads SET invalidated = 1, retired_at = NEW.updated_at
    WHERE id IN (SELECT report_key FROM eval_results WHERE run_id = NEW.id AND milestone > NEW.current_round AND report_key IS NOT NULL)
      AND status = 'committed' AND invalidated = 0;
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
  UPDATE selfplay_shards SET status = 'pending', consumed_in_round = NULL
    WHERE run_id = NEW.id AND status = 'consumed' AND consumed_in_round > NEW.current_round;
  UPDATE selfplay_shards SET status = 'quarantined', verdict = 'rejected', reason_code = 'stale', quarantine_reason = '权重已回退'
    WHERE run_id = NEW.id AND status = 'pending' AND (model_round > NEW.current_round OR EXISTS (
      SELECT 1 FROM json_each(model_rounds) m WHERE NOT EXISTS (SELECT 1 FROM uploads u
      WHERE u.run_id = NEW.id AND u.kind = 'actor_model' AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0 AND u.round = m.value)));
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
