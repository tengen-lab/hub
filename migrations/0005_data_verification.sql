-- Rebuilding eval_results is safe only on an empty training installation.
CREATE TABLE verification_migration_guard (empty INTEGER CHECK (empty = 0));
INSERT INTO verification_migration_guard SELECT EXISTS (SELECT 1 FROM eval_results);
DROP TABLE verification_migration_guard;

ALTER TABLE service_settings ADD COLUMN min_client_version INTEGER NOT NULL DEFAULT 2 CHECK (min_client_version >= 0);
ALTER TABLE task_leases ADD COLUMN driver TEXT;
ALTER TABLE task_leases ADD COLUMN evaluation_id INTEGER;
ALTER TABLE task_leases ADD COLUMN self_check_sec REAL;
ALTER TABLE user_profiles ADD COLUMN can_evaluate INTEGER NOT NULL DEFAULT 0 CHECK (can_evaluate IN (0, 1));
ALTER TABLE worker_nodes ADD COLUMN evidence REAL NOT NULL DEFAULT 0;
ALTER TABLE worker_nodes ADD COLUMN verification_reason TEXT;
ALTER TABLE training_runs ADD COLUMN worker_driver TEXT;
ALTER TABLE selfplay_shards ADD COLUMN model_rounds TEXT;
ALTER TABLE selfplay_shards ADD COLUMN verdict TEXT;
ALTER TABLE selfplay_shards ADD COLUMN verdict_reason TEXT;
ALTER TABLE selfplay_shards ADD COLUMN log_e REAL;
ALTER TABLE selfplay_shards ADD COLUMN evals_verified INTEGER;
ALTER TABLE selfplay_shards ADD COLUMN games_verified INTEGER;

DROP TABLE eval_results;
CREATE TABLE eval_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES training_runs (id) ON DELETE CASCADE,
  milestone INTEGER NOT NULL,
  checkpoint_key TEXT NOT NULL,
  checkpoint_sha256 TEXT,
  checkpoint_size INTEGER,
  meta_key TEXT,
  meta_sha256 TEXT,
  meta_size INTEGER,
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

-- A late completion must roll back the entire D1 batch, including credits and artifacts.
CREATE TRIGGER finish_active_lease BEFORE UPDATE OF status ON task_leases
WHEN NEW.status IN ('completed', 'failed') AND
     (OLD.status <> 'leased' OR OLD.expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
BEGIN
  SELECT RAISE(ABORT, 'lease_not_active');
END;

CREATE TRIGGER ingest_pending_shard BEFORE UPDATE OF status ON selfplay_shards
WHEN NEW.status = 'consumed' AND OLD.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'shard_no_longer_pending');
END;

CREATE TRIGGER quarantine_after_verification AFTER UPDATE OF verification_reason ON worker_nodes
WHEN NEW.verification_reason IS NOT NULL AND OLD.verification_reason IS NULL
BEGIN
  UPDATE selfplay_shards SET status = 'quarantined', quarantine_reason = NEW.verification_reason
    WHERE node_id = NEW.id AND status = 'pending';
  UPDATE task_leases SET status = 'cancelled', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE node_id = NEW.id AND status = 'leased';
  INSERT INTO audit_log (action, target_type, target_id, detail_json, created_at)
    VALUES ('system.node.quarantine', 'worker_node', NEW.id,
            json_object('source', 'system', 'reason', NEW.verification_reason, 'evidence', NEW.evidence),
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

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
