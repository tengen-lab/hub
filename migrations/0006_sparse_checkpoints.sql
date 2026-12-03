CREATE TABLE storage_migration_guard (empty INTEGER CHECK (empty = 0));
INSERT INTO storage_migration_guard SELECT EXISTS (SELECT 1 FROM uploads) OR EXISTS (SELECT 1 FROM eval_results);
DROP TABLE storage_migration_guard;

ALTER TABLE training_runs ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE training_runs ADD COLUMN current_resume_sha256 TEXT;
ALTER TABLE training_runs ADD COLUMN latest_resume_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE training_runs DROP COLUMN latest_meta_key;
ALTER TABLE training_runs DROP COLUMN latest_meta_sha256;
ALTER TABLE training_runs DROP COLUMN latest_meta_size;
ALTER TABLE selfplay_shards ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE selfplay_shards ADD COLUMN credited INTEGER NOT NULL DEFAULT 0;
ALTER TABLE selfplay_shards ADD COLUMN settled_at TEXT;

CREATE TABLE node_resumes (
  node_id TEXT NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES training_runs(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (run_id, sha256, node_id)
);

DROP TABLE uploads;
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

CREATE INDEX uploads_user_idx ON uploads (user_id, created_at);
CREATE INDEX uploads_status_idx ON uploads (status, kind, created_at);

CREATE INDEX uploads_run_kind_round ON uploads(run_id, kind, round);

CREATE UNIQUE INDEX uploads_current ON uploads(lease_id, kind) WHERE status IN ('issued', 'committed');
CREATE TABLE upload_grants (
  upload_id TEXT NOT NULL REFERENCES uploads(id),
  user_id TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX upload_grants_user_time ON upload_grants(user_id, created_at);
CREATE INDEX upload_grants_upload_time ON upload_grants(upload_id, created_at);

-- The grant, active version, quota charge and terminal lease state must serialize.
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

DROP TABLE eval_results;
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
  UNIQUE (run_id, milestone, attempt)
);
CREATE INDEX eval_results_run_status_idx ON eval_results (run_id, status, milestone ASC);


CREATE TRIGGER shard_settled AFTER UPDATE OF status ON selfplay_shards
WHEN OLD.status <> NEW.status
BEGIN
  UPDATE selfplay_shards SET settled_at = CASE WHEN NEW.status <> 'pending' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
    WHERE id = NEW.id;
END;

CREATE TRIGGER old_epoch_shard AFTER INSERT ON selfplay_shards
WHEN NEW.epoch <> (SELECT epoch FROM training_runs WHERE id = NEW.run_id)
BEGIN
  UPDATE selfplay_shards SET status = 'quarantined', verdict = 'stale', quarantine_reason = '旧训练批次'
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
  UPDATE selfplay_shards SET status = 'quarantined', verdict = 'stale', quarantine_reason = '权重已回退'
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
