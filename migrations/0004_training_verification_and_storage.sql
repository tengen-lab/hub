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
ALTER TABLE training_runs ADD COLUMN absorbed_per_round REAL;
ALTER TABLE worker_nodes ADD COLUMN dispatch_json TEXT;
ALTER TABLE worker_nodes ADD COLUMN wait_reason TEXT;
ALTER TABLE training_runs ADD COLUMN latest_resume_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE training_runs DROP COLUMN latest_meta_key;
ALTER TABLE training_runs DROP COLUMN latest_meta_sha256;
ALTER TABLE training_runs DROP COLUMN latest_meta_size;
ALTER TABLE training_runs ADD COLUMN verification_pause_reason TEXT;

ALTER TABLE task_leases ADD COLUMN driver TEXT;
ALTER TABLE task_leases ADD COLUMN evaluation_id INTEGER;
ALTER TABLE task_leases ADD COLUMN self_check_sec REAL;

ALTER TABLE selfplay_shards ADD COLUMN model_rounds TEXT;
ALTER TABLE selfplay_shards ADD COLUMN verdict TEXT;
ALTER TABLE selfplay_shards ADD COLUMN verdict_reason TEXT;
ALTER TABLE selfplay_shards ADD COLUMN log_e REAL;
ALTER TABLE selfplay_shards ADD COLUMN evals_verified INTEGER;
ALTER TABLE selfplay_shards ADD COLUMN games_verified INTEGER;
ALTER TABLE selfplay_shards ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE selfplay_shards ADD COLUMN credited INTEGER NOT NULL DEFAULT 0;
ALTER TABLE selfplay_shards ADD COLUMN settled_at TEXT;
ALTER TABLE selfplay_shards ADD COLUMN reason_code TEXT;
ALTER TABLE selfplay_shards ADD COLUMN games_skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE selfplay_shards ADD COLUMN producer_epoch INTEGER NOT NULL DEFAULT 0;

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
  repeat_p REAL,
  rejections INTEGER NOT NULL DEFAULT 0,
  last_rejected_node TEXT,
  rejection_reason TEXT,
  UNIQUE (run_id, milestone, attempt)
);
DROP TABLE eval_results_0003;

-- 文件、授权和本机存档清单。
CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('shard', 'report', 'actor_model', 'resume')),
  round INTEGER NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'superseded', 'committed', 'deleted')),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  invalidated INTEGER NOT NULL DEFAULT 0,
  deleting INTEGER NOT NULL DEFAULT 0,
  UNIQUE (lease_id, kind, sha256)
);

CREATE TABLE upload_grants (
  upload_id TEXT NOT NULL REFERENCES uploads(id),
  user_id TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE node_run_speeds (
  run_id TEXT NOT NULL REFERENCES training_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  actor_seconds REAL,
  learner_seconds REAL,
  PRIMARY KEY(run_id, node_id)
);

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

CREATE TABLE verification_submitters (unit TEXT PRIMARY KEY, last_data_at TEXT NOT NULL);

-- 调度、回收和管理查询的索引。
CREATE INDEX eval_results_run_status_idx ON eval_results (run_id, status, milestone ASC);
CREATE INDEX eval_results_state ON eval_results(status, run_id, milestone);
CREATE INDEX task_leases_evaluation_active ON task_leases(evaluation_id, role)
  WHERE status = 'leased' AND evaluation_id IS NOT NULL;
CREATE INDEX task_leases_user_active ON task_leases(user_id) WHERE status = 'leased';
CREATE INDEX upload_grants_upload_time ON upload_grants(upload_id, created_at);
CREATE INDEX upload_grants_user_time ON upload_grants(user_id, created_at);
CREATE UNIQUE INDEX uploads_current ON uploads(lease_id, kind) WHERE status IN ('issued', 'committed');
CREATE INDEX uploads_run_kind_round ON uploads(run_id, kind, round);
CREATE INDEX uploads_status_idx ON uploads (status, kind, created_at);
CREATE INDEX uploads_user_idx ON uploads (user_id, created_at);
CREATE INDEX user_profiles_leaderboard ON user_profiles(approval_status, evals_contributed DESC, eval_matches_contributed DESC);
CREATE INDEX verification_stop_time ON verification_stop_events(created_at);
CREATE INDEX worker_nodes_overview_order ON worker_nodes(
  CASE WHEN status = 'online' THEN 0 WHEN status = 'idle' THEN 1 ELSE 2 END, last_seen_at DESC
);
CREATE INDEX worker_nodes_owner_online ON worker_nodes(user_id) WHERE status IN ('online', 'idle');
CREATE INDEX worker_nodes_state_seen ON worker_nodes(status, last_seen_at);

-- 查询视图。
CREATE VIEW eligible_evaluators AS
SELECT n.id, n.capabilities_json, n.last_seen_at FROM worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id, service_settings s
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
  SELECT unit FROM verification_submitters WHERE last_data_at > (SELECT since FROM verification_window)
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

CREATE TRIGGER grant_active_upload BEFORE INSERT ON uploads
BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM task_leases l WHERE l.id = NEW.lease_id AND l.status = 'leased'
      AND l.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    THEN RAISE(ABORT, 'lease_not_active') END;
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM uploads WHERE lease_id = NEW.lease_id AND kind = NEW.kind AND sha256 = NEW.sha256)
      AND (SELECT COUNT(*) FROM uploads WHERE lease_id = NEW.lease_id AND kind = NEW.kind) >= 4
    THEN RAISE(ABORT, 'too_many_upload_versions') END;
  SELECT CASE WHEN EXISTS (SELECT 1 FROM uploads WHERE lease_id = NEW.lease_id AND kind = NEW.kind
      AND sha256 = NEW.sha256 AND size_bytes <> NEW.size_bytes)
    THEN RAISE(ABORT, 'conflicting_upload_size') END;
END;

CREATE TRIGGER enforce_upload_quota BEFORE INSERT ON upload_grants
WHEN NEW.size_bytes + (SELECT COALESCE(SUM(size_bytes), 0) FROM upload_grants WHERE user_id = NEW.user_id
     AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at, '-1 day')) >
     (SELECT CASE WHEN role = 'admin' OR can_learn THEN 100 ELSE 20 END * 1073741824 FROM user_profiles WHERE user_id = NEW.user_id)
BEGIN
  SELECT RAISE(ABORT, 'daily_upload_quota_exceeded');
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
WHEN OLD.status <> NEW.status
BEGIN
  UPDATE selfplay_shards SET settled_at = CASE WHEN NEW.status <> 'pending' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
    WHERE id = NEW.id;
END;

CREATE TRIGGER old_epoch_shard AFTER INSERT ON selfplay_shards
WHEN NEW.epoch <> (SELECT epoch FROM training_runs WHERE id = NEW.run_id)
BEGIN
  UPDATE selfplay_shards SET status = 'quarantined', verdict = 'rejected', reason_code = 'stale', quarantine_reason = '旧训练批次'
    WHERE id = NEW.id;
END;

CREATE TRIGGER rollback_training AFTER UPDATE OF epoch ON training_runs
WHEN NEW.epoch > OLD.epoch
BEGIN
  UPDATE task_leases SET status = 'cancelled', completed_at = NEW.updated_at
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
    VALUES (NEW.id, 'restart', NEW.current_round, printf('学习节点的本地存档不可用。训练回退 %d 轮，从第 %d 轮继续。',
      OLD.current_round - NEW.current_round, NEW.current_round), NEW.updated_at, NEW.updated_at);
END;

-- 提交计数、停用与人工解除。
CREATE TRIGGER note_data_submitter AFTER UPDATE OF status ON task_leases
WHEN NEW.status = 'completed' AND NEW.role IN ('actor','evaluator')
BEGIN
  INSERT INTO verification_submitters (unit, last_data_at)
    SELECT unit, NEW.completed_at FROM verification_units WHERE node_id = NEW.node_id
    ON CONFLICT (unit) DO UPDATE SET last_data_at = excluded.last_data_at;
END;

CREATE TRIGGER open_verification_gate AFTER UPDATE OF opened_at ON verification_gate
WHEN OLD.opened_at IS NULL AND NEW.opened_at IS NOT NULL
BEGIN
  UPDATE training_runs SET status = 'paused', verification_pause_reason = NEW.reason
    WHERE status IN ('active', 'completed', 'paused') AND id IN (
      SELECT run_id FROM verification_stop_events WHERE created_at > (SELECT since FROM verification_window));
  UPDATE task_leases SET status = 'cancelled', completed_at = NEW.opened_at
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
  UPDATE task_leases SET status = 'cancelled', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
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
