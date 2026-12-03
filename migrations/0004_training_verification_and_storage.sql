-- 仅适用于尚无训练数据的 0003 数据库。先检查，再修改结构。
CREATE TABLE training_migration_guard (has_training_data INTEGER CHECK (has_training_data = 0));
INSERT INTO training_migration_guard
SELECT EXISTS (SELECT 1 FROM training_runs)
    OR EXISTS (SELECT 1 FROM worker_nodes)
    OR EXISTS (SELECT 1 FROM task_leases)
    OR EXISTS (SELECT 1 FROM selfplay_shards)
    OR EXISTS (SELECT 1 FROM round_metrics)
    OR EXISTS (SELECT 1 FROM eval_results)
    OR EXISTS (SELECT 1 FROM run_notices);
DROP TABLE training_migration_guard;

-- 现有表按最终字段顺序调整。
ALTER TABLE service_settings ADD COLUMN min_client_version INTEGER NOT NULL DEFAULT 3 CHECK (min_client_version >= 0);

ALTER TABLE user_profiles ADD COLUMN can_evaluate INTEGER NOT NULL DEFAULT 0 CHECK (can_evaluate IN (0, 1));
ALTER TABLE user_profiles ADD COLUMN evidence REAL NOT NULL DEFAULT 0;
ALTER TABLE user_profiles ADD COLUMN verification_reason TEXT;
ALTER TABLE user_profiles ADD COLUMN verification_review TEXT;
ALTER TABLE user_profiles ADD COLUMN verification_node TEXT;

ALTER TABLE worker_nodes ADD COLUMN evidence REAL NOT NULL DEFAULT 0;
ALTER TABLE worker_nodes ADD COLUMN verification_reason TEXT;
ALTER TABLE worker_nodes ADD COLUMN verification_review TEXT;

ALTER TABLE training_runs ADD COLUMN worker_driver TEXT;
ALTER TABLE training_runs ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE training_runs DROP COLUMN max_pending_shards;
ALTER TABLE training_runs ADD COLUMN session_node TEXT REFERENCES worker_nodes(id) ON DELETE SET NULL;
ALTER TABLE training_runs ADD COLUMN session_id TEXT;
ALTER TABLE training_runs ADD COLUMN learned_at TEXT;
ALTER TABLE training_runs ADD COLUMN round_seconds REAL;
ALTER TABLE training_runs DROP COLUMN evals_per_round;
ALTER TABLE training_runs DROP COLUMN evals_per_shard;
ALTER TABLE training_runs DROP COLUMN shards_per_round;
ALTER TABLE training_runs ADD COLUMN samples_per_round INTEGER NOT NULL DEFAULT 65536 CHECK (samples_per_round > 0);
ALTER TABLE training_runs ADD COLUMN reuse INTEGER NOT NULL DEFAULT 4 CHECK (reuse >= 1);
ALTER TABLE training_runs ADD COLUMN sample_credit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE training_runs ADD COLUMN total_samples_trained INTEGER NOT NULL DEFAULT 0;
ALTER TABLE training_runs ADD COLUMN rows_per_round REAL;
ALTER TABLE round_metrics ADD COLUMN sample_credit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE round_metrics ADD COLUMN samples_trained INTEGER NOT NULL DEFAULT 0;
ALTER TABLE round_metrics ADD COLUMN telemetry_json TEXT;
ALTER TABLE worker_nodes ADD COLUMN dispatch_json TEXT;
ALTER TABLE worker_nodes ADD COLUMN wait_reason TEXT;
ALTER TABLE worker_nodes ADD COLUMN current_lease_id TEXT;
ALTER TABLE worker_nodes ADD COLUMN self_check_failure TEXT;
ALTER TABLE training_runs ADD COLUMN compared_round INTEGER;
ALTER TABLE training_runs ADD COLUMN compared_epoch INTEGER;
ALTER TABLE user_profiles ADD COLUMN upload_bytes INTEGER NOT NULL DEFAULT 0;
DROP INDEX worker_nodes_user_idx;
CREATE INDEX worker_nodes_owner ON worker_nodes(user_id);
ALTER TABLE training_runs ADD COLUMN latest_resume_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE training_runs DROP COLUMN latest_meta_key;
ALTER TABLE training_runs DROP COLUMN latest_meta_sha256;
ALTER TABLE training_runs DROP COLUMN latest_meta_size;
ALTER TABLE training_runs ADD COLUMN verification_pause_reason TEXT;
ALTER TABLE training_runs ADD COLUMN retention_dirty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE training_runs ADD COLUMN restore_blocked INTEGER NOT NULL DEFAULT 0;



-- 高频写入的租约和分片直接以业务 id 为主键，避免维护一份重复的 rowid 索引。
ALTER TABLE selfplay_shards RENAME TO shards_0003;
ALTER TABLE task_leases RENAME TO leases_0003;
CREATE TABLE task_leases (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES training_runs (id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES worker_nodes (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('actor', 'evaluator', 'learner')),
  status TEXT NOT NULL CHECK (status IN ('leased', 'completed', 'failed', 'expired', 'cancelled')),
  model_round INTEGER,
  milestone INTEGER,
  payload_json TEXT NOT NULL,
  last_evals_done INTEGER NOT NULL DEFAULT 0,
  last_games_done INTEGER NOT NULL DEFAULT 0,
  last_sps REAL NOT NULL DEFAULT 0,
  leased_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  error_text TEXT,
  driver TEXT,
  evaluation_id INTEGER,
  self_check_sec REAL,
  task_kind TEXT,
  wait_reason TEXT,
  versions_json TEXT,
  timings_json TEXT
) WITHOUT ROWID;

CREATE TABLE selfplay_shards (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES training_runs (id) ON DELETE CASCADE,
  node_id TEXT REFERENCES worker_nodes (id) ON DELETE SET NULL,
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  target_evals INTEGER NOT NULL,
  model_round INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  evals_spent INTEGER NOT NULL,
  games_count INTEGER NOT NULL,
  rows_count INTEGER NOT NULL,
  signature_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('pending', 'consumed', 'quarantined')),
  quarantine_reason TEXT,
  consumed_in_round INTEGER,
  created_at TEXT NOT NULL,
  model_rounds TEXT,
  verdict TEXT,
  verdict_reason TEXT,
  log_e REAL,
  evals_verified INTEGER,
  games_verified INTEGER,
  epoch INTEGER NOT NULL DEFAULT 0,
  credited INTEGER NOT NULL DEFAULT 0,
  settled_at TEXT,
  reason_code TEXT,
  games_skipped INTEGER NOT NULL DEFAULT 0,
  producer_epoch INTEGER NOT NULL DEFAULT 0,
  telemetry_json TEXT
) WITHOUT ROWID;
DROP TABLE shards_0003;
DROP TABLE leases_0003;
CREATE INDEX consumed_shards ON selfplay_shards(run_id,consumed_in_round) WHERE status='consumed';
CREATE INDEX pending_shards ON selfplay_shards(run_id,model_round,created_at) WHERE status='pending';

-- 0003 的评测表按里程碑唯一。新版按里程碑和评测次数唯一，并允许清理权重后保留战绩。
ALTER TABLE eval_results RENAME TO eval_results_0003;
CREATE TABLE eval_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES training_runs (id) ON DELETE CASCADE,
  milestone INTEGER NOT NULL,
  checkpoint_key TEXT,
  checkpoint_sha256 TEXT,
  checkpoint_size INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'awaiting_verification', 'verifying', 'completed', 'disputed', 'reviewed', 'retired')),
  node_id TEXT REFERENCES worker_nodes (id) ON DELETE SET NULL,
  user_id TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  elo_estimate REAL,
  win_rate REAL,
  games_played INTEGER NOT NULL DEFAULT 0,
  wall_sec REAL NOT NULL DEFAULT 0,
  report_key TEXT,
  summary_json TEXT,
  sample_games_json TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  matches_json TEXT,
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt IN (1, 2)),
  fixed_score REAL,
  milestone_ordinal INTEGER,
  repeat_p REAL,
  rejections INTEGER NOT NULL DEFAULT 0,
  last_rejected_node TEXT,
  rejection_reason TEXT,
  eval_telemetry TEXT,
  verify_telemetry TEXT,
  UNIQUE (run_id, milestone, attempt)
);
DROP TABLE eval_results_0003;

-- 文件和上传授权。
CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('shard', 'report', 'actor_model', 'resume')),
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
  keep_eval INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE run_imports (
  run_id TEXT PRIMARY KEY REFERENCES training_runs(id) ON DELETE CASCADE,
  round INTEGER NOT NULL, total_evals INTEGER NOT NULL, total_games INTEGER NOT NULL,
  total_rows INTEGER NOT NULL, total_flops REAL NOT NULL, samples_trained INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE node_run_speeds (
  run_id TEXT NOT NULL REFERENCES training_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  actor_seconds REAL,
  actor_evals REAL,
  actor_rows REAL,
  learner_seconds REAL,
  unit TEXT,
  last_data_at TEXT,
  PRIMARY KEY(run_id, node_id)
) WITHOUT ROWID;

CREATE TABLE storage_totals (
  run_id TEXT NOT NULL, kind TEXT NOT NULL, files INTEGER NOT NULL, bytes INTEGER NOT NULL,
  PRIMARY KEY(run_id,kind)
) WITHOUT ROWID;
CREATE TABLE storage_orphans (
  object_key TEXT PRIMARY KEY, size_bytes INTEGER NOT NULL, uploaded_at TEXT NOT NULL,
  deleting INTEGER NOT NULL DEFAULT 0, cleanup_id TEXT, claimed_at TEXT
) WITHOUT ROWID;
CREATE TABLE storage_inventory (
  id INTEGER PRIMARY KEY CHECK(id=1), checked_at TEXT, scan_started_at TEXT, cursor TEXT, after_key TEXT, orphan_files INTEGER NOT NULL DEFAULT 0, orphan_bytes INTEGER NOT NULL DEFAULT 0
);
INSERT INTO storage_inventory(id) VALUES(1);

-- 分层比较、提交单位与自动停用总闸。
CREATE TABLE node_outcomes (
  run_id TEXT NOT NULL REFERENCES training_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  model_round INTEGER NOT NULL,
  rule TEXT NOT NULL,
  first_wins INTEGER NOT NULL, draws INTEGER NOT NULL, second_wins INTEGER NOT NULL,
  PRIMARY KEY (run_id, model_round, rule, node_id)
);

CREATE TABLE node_comparison_flags (
  run_id TEXT NOT NULL REFERENCES training_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  games INTEGER NOT NULL, p REAL NOT NULL, threshold REAL NOT NULL,
  PRIMARY KEY (run_id, node_id)
);

CREATE TABLE verification_gate (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  observed_since TEXT NOT NULL DEFAULT '',
  opened_at TEXT,
  reason TEXT
);
INSERT INTO verification_gate (id) VALUES (1);

CREATE TABLE verification_stop_events (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES training_runs(id),
  node_id TEXT NOT NULL,
  unit TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);



-- 调度、回收和管理查询的索引。
CREATE INDEX eval_results_run_status_idx ON eval_results (run_id, status, milestone ASC);
CREATE INDEX eval_results_state ON eval_results(status, run_id, milestone);
CREATE INDEX live_run_leases ON task_leases(run_id,role) WHERE status='leased';
DROP INDEX round_metrics_run_round_idx;
CREATE INDEX task_leases_user_active ON task_leases(user_id,expires_at) WHERE status = 'leased';
CREATE UNIQUE INDEX uploads_current ON uploads(lease_id, kind) WHERE status IN ('issued', 'committed');
CREATE INDEX expired_quota ON uploads(user_id, json_extract(grant_times,'$[0]')) WHERE json_array_length(grant_times)>0;
CREATE INDEX abandoned_uploads ON uploads(last_grant_at) WHERE status IN ('issued','superseded');
CREATE INDEX retired_uploads ON uploads(MAX(julianday(retired_at)+2.0/24,COALESCE(julianday(milestone_at)+30,0)))
  WHERE status='committed' AND retired_at IS NOT NULL AND keep_rank=0 AND keep_eighth=0 AND keep_eval=0;
CREATE INDEX ranked_weight_keys ON uploads(run_id) WHERE keep_rank=1;
CREATE INDEX best_milestones ON eval_results(run_id,fixed_score DESC,milestone DESC) WHERE status='completed' AND fixed_score IS NOT NULL;
CREATE INDEX changed_retention ON training_runs(retention_dirty) WHERE retention_dirty=1;
CREATE INDEX deleted_uploads ON uploads(last_grant_at) WHERE status='deleted';
CREATE INDEX pending_deletions ON uploads(deleting) WHERE deleting=1;
CREATE INDEX actor_versions ON uploads(run_id,round) WHERE status='committed' AND kind='actor_model';
CREATE INDEX resume_versions ON uploads(run_id,round) WHERE status='committed' AND kind='resume';
CREATE INDEX user_profiles_leaderboard ON user_profiles(approval_status, evals_contributed DESC, eval_matches_contributed DESC);
CREATE INDEX verification_stop_time ON verification_stop_events(created_at);
CREATE INDEX recent_run_shards ON selfplay_shards(run_id, created_at DESC);
CREATE INDEX finished_leases ON task_leases(completed_at) WHERE status<>'leased';

-- 查询视图。
CREATE VIEW node_presence AS
SELECT n.id,n.user_id,n.node_name,n.gpu_name,n.roles_json,n.capabilities_json,n.verification_reason,n.dispatch_json,n.wait_reason,
       n.self_check_failure,n.verification_review,n.evidence,n.evals_contributed,n.games_contributed,n.current_lease_id,
       MAX(n.last_seen_at,COALESCE(l.heartbeat_at,''),COALESCE(CASE WHEN l.status IN ('completed','failed') THEN l.completed_at END,'')) AS last_seen_at,
       CASE WHEN n.status='quarantined' THEN n.status WHEN l.status='leased' AND l.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN 'online' ELSE 'idle' END AS status,
       CASE WHEN l.status='leased' AND l.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN l.run_id END AS current_run_id,
       CASE WHEN l.status='leased' AND l.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN l.role END AS current_role,
       COALESCE(l.last_sps,n.last_sps) AS last_sps
FROM worker_nodes n LEFT JOIN task_leases l ON l.id=n.current_lease_id;

CREATE VIEW eligible_evaluators AS
SELECT n.id, n.capabilities_json, n.last_seen_at FROM node_presence n JOIN user_profiles p ON p.user_id = n.user_id, service_settings s
WHERE n.status IN ('online','idle') AND p.approval_status = 'approved' AND p.verification_reason IS NULL
  AND (p.role = 'admin' OR p.can_evaluate) AND 'evaluator' IN (SELECT value FROM json_each(n.roles_json))
  AND COALESCE(json_extract(n.capabilities_json,'$.client_version'),0) >= s.min_client_version;

CREATE VIEW verification_units AS
SELECT n.id AS node_id, CASE WHEN p.role = 'admin' THEN 'node:' || n.id ELSE 'user:' || n.user_id END AS unit
FROM worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id;

CREATE VIEW verification_window AS
SELECT MAX(observed_since, strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')) AS since FROM verification_gate;

CREATE VIEW verification_counts AS
WITH active AS (
  SELECT DISTINCT unit FROM node_run_speeds WHERE last_data_at > (SELECT since FROM verification_window)
), flagged AS (
  SELECT DISTINCT unit FROM verification_stop_events WHERE created_at > (SELECT since FROM verification_window)
)
SELECT COUNT(*) AS total, COUNT(f.unit) AS flagged FROM active a LEFT JOIN flagged f ON f.unit = a.unit;

-- 租约和上传的并发约束。
CREATE TRIGGER finish_active_lease BEFORE UPDATE OF status ON task_leases
WHEN NEW.status IN ('completed', 'failed') AND
     (OLD.status <> 'leased' OR OLD.expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
BEGIN
  SELECT RAISE(ABORT, 'lease_not_active');
END;

CREATE TRIGGER finish_import_lease BEFORE UPDATE OF status ON task_leases
WHEN OLD.task_kind='import' AND NEW.status='completed' AND NOT EXISTS (
  SELECT 1 FROM training_runs r JOIN run_imports i ON i.run_id=r.id JOIN user_profiles p ON p.user_id=r.created_by
  JOIN worker_nodes n ON n.id=OLD.node_id WHERE r.id=OLD.run_id AND r.status='paused' AND r.created_by=OLD.user_id
    AND r.current_round=i.round AND r.latest_resume_round=0 AND r.latest_actor_model_key IS NULL
    AND p.approval_status='approved' AND (p.role='admin' OR p.can_learn) AND p.verification_reason IS NULL
    AND n.status<>'quarantined')
BEGIN
  SELECT RAISE(ABORT,'import_not_available');
END;

CREATE TRIGGER grant_active_upload BEFORE INSERT ON uploads
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM storage_orphans WHERE object_key=NEW.id AND deleting=1)
    THEN RAISE(ABORT, 'artifact_deleting') END;
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM task_leases l WHERE l.id = NEW.lease_id AND l.status = 'leased'
      AND l.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    THEN RAISE(ABORT, 'lease_not_active') END;
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM uploads WHERE id=NEW.id)
      AND (SELECT COUNT(*) FROM uploads WHERE id>=substr(NEW.id,1,instr(NEW.id,NEW.lease_id)+length(NEW.lease_id)) AND
           id<substr(NEW.id,1,instr(NEW.id,NEW.lease_id)+length(NEW.lease_id))||'~') >= 4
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
CREATE TRIGGER enforce_upload_quota BEFORE UPDATE OF upload_bytes ON user_profiles
WHEN NEW.upload_bytes>OLD.upload_bytes AND NEW.upload_bytes>(CASE WHEN NEW.role='admin' OR NEW.can_learn THEN 100 ELSE 20 END)*1073741824
BEGIN
  SELECT RAISE(ABORT,'daily_upload_quota_exceeded');
END;

CREATE TRIGGER commit_current_upload BEFORE UPDATE OF status ON uploads
WHEN NEW.status = 'committed' AND (OLD.status <> 'issued' OR OLD.deleting)
BEGIN
  SELECT RAISE(ABORT, 'artifact_registration_changed');
END;

-- 分片状态与训练回退。
CREATE TRIGGER ingest_pending_shard BEFORE UPDATE OF status ON selfplay_shards
WHEN NEW.status = 'consumed' AND OLD.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'shard_no_longer_pending');
END;

CREATE TRIGGER shard_settled AFTER UPDATE OF status ON selfplay_shards
WHEN OLD.status <> NEW.status AND NEW.settled_at IS OLD.settled_at
BEGIN
  UPDATE selfplay_shards SET settled_at = CASE WHEN NEW.status <> 'pending' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
    WHERE id = NEW.id;
END;

CREATE TRIGGER old_epoch_shard AFTER INSERT ON selfplay_shards
WHEN NEW.epoch <> (SELECT epoch FROM training_runs WHERE id = NEW.run_id)
BEGIN
  UPDATE selfplay_shards SET status = 'quarantined', verdict = 'rejected', reason_code = 'stale', quarantine_reason = '权重已回退'
    WHERE id = NEW.id;
END;

CREATE TRIGGER rollback_training AFTER UPDATE OF epoch ON training_runs
WHEN NEW.epoch > OLD.epoch
BEGIN
  UPDATE task_leases SET status = 'cancelled', payload_json='{}', completed_at = NEW.updated_at
    WHERE run_id = NEW.id AND status = 'leased' AND json_extract(payload_json, '$.kind') = 'learn_round';
  UPDATE uploads SET invalidated = 1, retired_at = NEW.updated_at
    WHERE run_id = NEW.id AND kind = 'actor_model' AND round > NEW.current_round AND status = 'committed' AND invalidated = 0;
  UPDATE uploads SET retired_at = NULL WHERE run_id = NEW.id AND kind = 'actor_model' AND invalidated = 0
    AND round > NEW.current_round - NEW.max_model_lag_rounds - 2;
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

-- 提交计数、停用与人工解除。
CREATE TRIGGER note_data_submitter AFTER UPDATE OF status ON task_leases
WHEN NEW.status = 'completed' AND NEW.role='evaluator'
BEGIN
  INSERT INTO node_run_speeds(run_id,node_id,unit,last_data_at)
    SELECT NEW.run_id,NEW.node_id,unit,NEW.completed_at FROM verification_units WHERE node_id=NEW.node_id
    ON CONFLICT(run_id,node_id) DO UPDATE SET last_data_at=excluded.last_data_at,unit=excluded.unit;
END;

CREATE TRIGGER measure_shard AFTER INSERT ON selfplay_shards
BEGIN
  INSERT INTO node_run_speeds(run_id,node_id,unit,last_data_at,actor_seconds,actor_evals,actor_rows)
    SELECT NEW.run_id,NEW.node_id,v.unit,NEW.created_at,
      MAX(0.001,(julianday(NEW.created_at)-julianday(l.leased_at))*86400),NEW.evals_spent,NEW.rows_count
    FROM verification_units v JOIN task_leases l ON l.id=NEW.id WHERE v.node_id=NEW.node_id
    ON CONFLICT(run_id,node_id) DO UPDATE SET last_data_at=excluded.last_data_at,unit=excluded.unit,
      actor_seconds=COALESCE(actor_seconds*0.75+excluded.actor_seconds*0.25,excluded.actor_seconds),
      actor_evals=COALESCE(actor_evals*0.75+excluded.actor_evals*0.25,excluded.actor_evals),
      actor_rows=COALESCE(actor_rows*0.75+excluded.actor_rows*0.25,excluded.actor_rows);
END;

CREATE TRIGGER open_verification_gate AFTER UPDATE OF opened_at ON verification_gate
WHEN OLD.opened_at IS NULL AND NEW.opened_at IS NOT NULL
BEGIN
  UPDATE training_runs SET status = 'paused', verification_pause_reason = NEW.reason
    WHERE status IN ('active', 'completed', 'paused') AND id IN (
      SELECT run_id FROM verification_stop_events WHERE created_at > (SELECT since FROM verification_window));
  UPDATE task_leases SET status = 'cancelled', payload_json='{}', completed_at = NEW.opened_at
    WHERE status = 'leased' AND run_id IN (SELECT id FROM training_runs WHERE verification_pause_reason IS NOT NULL);
  INSERT INTO audit_log (action, target_type, detail_json, created_at)
    VALUES ('system.verification.pause', 'verification_gate', json_object('source','system','reason',NEW.reason), NEW.opened_at);
END;

CREATE TRIGGER consider_node_stop AFTER INSERT ON verification_stop_events
BEGIN
  UPDATE verification_gate SET opened_at = NEW.created_at, reason = (SELECT printf(
    '过去 24 小时内，%d 个提交单位中有 %d 个达到停用条件。自动停用已暂停。', total, flagged) FROM verification_counts)
    WHERE opened_at IS NULL AND EXISTS (SELECT 1 FROM verification_counts WHERE flagged >= 2 AND flagged * 2 > total);
  UPDATE user_profiles SET verification_review = NEW.reason, verification_node = NEW.node_id
    WHERE user_id = (SELECT user_id FROM worker_nodes WHERE id = NEW.node_id) AND role <> 'admin' AND verification_reason IS NULL
    AND (verification_review IS NOT NULL OR EXISTS (SELECT 1 FROM verification_gate WHERE opened_at IS NOT NULL));
  UPDATE worker_nodes SET verification_review = NEW.reason WHERE id = NEW.node_id AND verification_reason IS NULL
    AND (verification_review IS NOT NULL OR EXISTS (SELECT 1 FROM user_profiles p WHERE p.user_id = worker_nodes.user_id AND p.verification_review IS NOT NULL)
         OR EXISTS (SELECT 1 FROM verification_gate WHERE opened_at IS NOT NULL));
  UPDATE worker_nodes SET status = 'quarantined', verification_reason = NEW.reason, current_run_id = NULL, current_role = NULL
    WHERE id = NEW.node_id AND verification_reason IS NULL AND verification_review IS NULL;
END;

CREATE TRIGGER quarantine_after_verification AFTER UPDATE OF verification_reason ON worker_nodes
WHEN NEW.verification_reason IS NOT NULL AND OLD.verification_reason IS NULL
BEGIN
  UPDATE user_profiles SET verification_reason = NEW.verification_reason, verification_review = NULL, verification_node = NEW.id
    WHERE user_id = NEW.user_id AND role <> 'admin';
  UPDATE selfplay_shards SET status = 'quarantined', quarantine_reason = NEW.verification_reason
    WHERE node_id = NEW.id AND status = 'pending';
  UPDATE task_leases SET status = 'cancelled', payload_json='{}', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE (node_id = NEW.id OR (user_id = NEW.user_id AND EXISTS (SELECT 1 FROM user_profiles p WHERE p.user_id = NEW.user_id AND p.role <> 'admin')))
    AND status = 'leased';
  INSERT INTO audit_log (action, target_type, target_id, detail_json, created_at)
    SELECT 'system.node.quarantine', 'worker_node', NEW.id,
           json_object('source', 'system', 'reason', NEW.verification_reason, 'evidence', NEW.evidence),
           strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE OLD.verification_review IS NULL;
END;

CREATE TRIGGER release_account_verification AFTER UPDATE OF verification_reason, verification_review ON user_profiles
WHEN NEW.verification_reason IS NULL AND NEW.verification_review IS NULL AND
     (OLD.verification_reason IS NOT NULL OR OLD.verification_review IS NOT NULL)
BEGIN
  UPDATE worker_nodes SET evidence = 0, verification_reason = NULL, verification_review = NULL,
    status = CASE WHEN verification_reason IS NOT NULL THEN 'idle' ELSE status END WHERE user_id = NEW.user_id;
END;

CREATE TABLE run_usage (
  run_id TEXT NOT NULL REFERENCES training_runs(id) ON DELETE CASCADE,
  role TEXT NOT NULL,status TEXT NOT NULL,leases INTEGER NOT NULL,seconds REAL NOT NULL,
  PRIMARY KEY(run_id,role,status)
) WITHOUT ROWID;
CREATE TRIGGER account_finished_lease AFTER UPDATE OF status ON task_leases
WHEN OLD.status='leased' AND NEW.status<>'leased'
BEGIN
  INSERT INTO run_usage VALUES(NEW.run_id,NEW.role,NEW.status,1,
    MAX(0,(julianday(CASE WHEN NEW.status IN ('completed','failed') THEN NEW.completed_at ELSE NEW.heartbeat_at END)-julianday(NEW.leased_at))*86400))
  ON CONFLICT(run_id,role,status) DO UPDATE SET leases=leases+1,seconds=seconds+excluded.seconds;
END;

CREATE TRIGGER remember_self_check_failure AFTER UPDATE OF status ON task_leases
WHEN NEW.status='failed' AND (instr(NEW.error_text,'device_self_check_failed')=1 OR instr(NEW.error_text,'verifier_self_test_failed')=1)
BEGIN
  UPDATE worker_nodes SET self_check_failure=NEW.error_text WHERE id=NEW.node_id;
END;
CREATE TRIGGER unlink_last_lease BEFORE DELETE ON task_leases
BEGIN
  UPDATE worker_nodes SET current_lease_id=NULL,last_seen_at=MAX(last_seen_at,OLD.heartbeat_at,
    CASE WHEN OLD.status IN ('completed','failed') THEN OLD.completed_at ELSE '' END),last_sps=OLD.last_sps
    WHERE id=OLD.node_id AND current_lease_id=OLD.id;
END;

CREATE TRIGGER return_evaluation AFTER UPDATE OF status ON task_leases
WHEN OLD.status='leased' AND NEW.status IN ('expired','failed','cancelled') AND NEW.evaluation_id IS NOT NULL
BEGIN
  UPDATE eval_results SET status=CASE status WHEN 'running' THEN 'pending' ELSE 'awaiting_verification' END,
    node_id=CASE WHEN status='running' THEN NULL ELSE node_id END, user_id=CASE WHEN status='running' THEN NULL ELSE user_id END
    WHERE id=NEW.evaluation_id AND status IN ('running','verifying');
END;

CREATE INDEX evaluation_checkpoint ON eval_results(checkpoint_key) WHERE checkpoint_key IS NOT NULL;
CREATE INDEX evaluation_report ON eval_results(report_key) WHERE report_key IS NOT NULL;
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
END;
CREATE TRIGGER count_orphan AFTER INSERT ON storage_orphans BEGIN
  UPDATE storage_inventory SET orphan_files=orphan_files+1,orphan_bytes=orphan_bytes+NEW.size_bytes WHERE id=1;
END;
CREATE TRIGGER resize_orphan AFTER UPDATE OF size_bytes ON storage_orphans WHEN NEW.size_bytes<>OLD.size_bytes BEGIN
  UPDATE storage_inventory SET orphan_bytes=orphan_bytes+NEW.size_bytes-OLD.size_bytes WHERE id=1;
END;
CREATE TRIGGER remove_orphan AFTER DELETE ON storage_orphans BEGIN
  UPDATE storage_inventory SET orphan_files=orphan_files-1,orphan_bytes=orphan_bytes-OLD.size_bytes WHERE id=1;
END;

CREATE VIEW storage_files AS
SELECT u.id,u.run_id,u.kind,u.round,u.created_at,u.status,u.deleting,u.size_bytes,u.stored_bytes,
  (r.status='archived' AND (u.id IS r.latest_resume_key OR
    (u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND u.round=r.latest_resume_round))) AS breaks_resume,
  CASE
    WHEN u.status='deleted' THEN 'deleted'
    WHEN u.deleting THEN 'deleting'
    WHEN r.status='archived' THEN NULL
    WHEN u.id IS r.latest_resume_key OR (u.kind='actor_model' AND u.status='committed' AND u.invalidated=0
      AND r.latest_resume_round=u.round) THEN 'resume_required'
    WHEN u.id IS r.latest_actor_model_key THEN 'current_model'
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

CREATE TRIGGER archive_stops_work AFTER UPDATE OF status ON training_runs WHEN NEW.status='archived' AND OLD.status<>'archived'
BEGIN
  UPDATE task_leases SET status='cancelled',payload_json='{}',completed_at=NEW.updated_at WHERE run_id=NEW.id AND status='leased';
  UPDATE training_runs SET session_id=NULL,session_node=NULL WHERE id=NEW.id;
END;
CREATE TRIGGER claim_artifact_deletion AFTER UPDATE OF deleting ON uploads WHEN OLD.deleting=0 AND NEW.deleting=1
BEGIN
  UPDATE training_runs SET restore_blocked=1 WHERE id=NEW.run_id AND status='archived' AND
    (NEW.id IS latest_resume_key OR (NEW.kind='actor_model' AND NEW.status='committed' AND NEW.invalidated=0 AND NEW.round=latest_resume_round));
  UPDATE eval_results SET checkpoint_key=NULL,
    status=CASE WHEN status IN ('pending','running','awaiting_verification','verifying') THEN 'retired' ELSE status END
    WHERE checkpoint_key=NEW.id;
  UPDATE eval_results SET status='pending',report_key=NULL,node_id=NULL,user_id=NULL WHERE report_key=NEW.id AND status IN ('awaiting_verification','verifying');
END;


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
