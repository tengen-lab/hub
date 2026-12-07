-- idea-0044: Zero-threshold dual-50% automatic search budget escalation.
-- Separate budget_probes table keeps horizontal same-model elasticity probes
-- completely isolated from eval_results (Bradley-Terry ratings, retention triggers).

ALTER TABLE training_runs
  ADD COLUMN auto_scale_budget INTEGER NOT NULL DEFAULT 0 CHECK (auto_scale_budget IN (0, 1));

ALTER TABLE training_runs
  ADD COLUMN budget_changed_round INTEGER NOT NULL DEFAULT 0 CHECK (budget_changed_round >= 0);

ALTER TABLE training_runs
  ADD COLUMN auto_budget_consecutive_k INTEGER CHECK (auto_budget_consecutive_k IS NULL OR (auto_budget_consecutive_k >= 1 AND auto_budget_consecutive_k <= 10));

ALTER TABLE training_runs
  ADD COLUMN auto_budget_max_evals INTEGER CHECK (auto_budget_max_evals IS NULL OR (auto_budget_max_evals >= 17 AND auto_budget_max_evals <= 1025));

ALTER TABLE training_runs
  ADD COLUMN auto_budget_probe_pairs INTEGER CHECK (auto_budget_probe_pairs IS NULL OR (auto_budget_probe_pairs >= 16 AND auto_budget_probe_pairs <= 150));

CREATE TABLE IF NOT EXISTS budget_probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES training_runs(id),
  epoch INTEGER NOT NULL DEFAULT 0,
  milestone INTEGER NOT NULL,
  checkpoint_key TEXT NOT NULL,
  checkpoint_sha256 TEXT NOT NULL,
  checkpoint_size INTEGER NOT NULL DEFAULT 0,
  from_evals INTEGER NOT NULL CHECK (from_evals >= 1),
  to_evals INTEGER NOT NULL CHECK (to_evals > from_evals),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  node_id TEXT REFERENCES worker_nodes(id),
  user_id TEXT REFERENCES user_profiles(user_id),
  pairs INTEGER NOT NULL DEFAULT 64 CHECK (pairs >= 1),
  games INTEGER,
  wins INTEGER,
  draws INTEGER,
  losses INTEGER,
  score REAL,
  paired_se REAL,
  paired_lcb95 REAL,
  wilson_lcb95 REAL,
  promoted INTEGER NOT NULL DEFAULT 0 CHECK (promoted IN (0, 1)),
  wall_sec REAL,
  reason TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(run_id, epoch, milestone, from_evals, to_evals)
);

CREATE INDEX IF NOT EXISTS idx_budget_probes_run_status
  ON budget_probes(run_id, status, milestone);

ALTER TABLE task_leases
  ADD COLUMN probe_id INTEGER REFERENCES budget_probes(id);

CREATE INDEX IF NOT EXISTS idx_task_leases_probe
  ON task_leases(probe_id) WHERE probe_id IS NOT NULL;

CREATE TRIGGER return_budget_probe AFTER UPDATE OF status ON task_leases
WHEN OLD.status = 'leased' AND NEW.status IN ('expired', 'failed', 'cancelled') AND NEW.probe_id IS NOT NULL
BEGIN
  UPDATE budget_probes
  SET status = 'pending', node_id = NULL, user_id = NULL
  WHERE id = NEW.probe_id AND status = 'running';
END;

-- Atomically rescale actor_rows EMA exactly once whenever n_evals_full actually changes
-- (eliminates concurrent double-scaling across manual PATCH and auto-escalation) and retire
-- superseded pending probes from the old budget tier.
CREATE TRIGGER rescale_actor_rows_on_budget_change AFTER UPDATE OF config_overrides_json ON training_runs
WHEN COALESCE(json_extract(NEW.config_overrides_json, '$.n_evals_full'), 32)
  IS NOT COALESCE(json_extract(OLD.config_overrides_json, '$.n_evals_full'), 32)
BEGIN
  UPDATE node_run_speeds
  SET actor_rows = actor_rows * (
    (COALESCE(json_extract(OLD.config_overrides_json, '$.n_evals_full'), 32) + 3.0) /
    (COALESCE(json_extract(NEW.config_overrides_json, '$.n_evals_full'), 32) + 3.0)
  )
  WHERE run_id = NEW.id AND actor_rows > 0;

  UPDATE budget_probes
  SET status = 'failed', reason = 'budget_changed', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE run_id = NEW.id AND status IN ('pending', 'running');

  UPDATE task_leases
  SET status = 'cancelled', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE run_id = NEW.id AND probe_id IS NOT NULL AND status = 'leased';
END;

-- Retire pending/running probes and cancel their leases if auto_scale_budget is turned off.
CREATE TRIGGER cancel_probes_on_auto_scale_off AFTER UPDATE OF auto_scale_budget ON training_runs
WHEN OLD.auto_scale_budget = 1 AND NEW.auto_scale_budget = 0
BEGIN
  UPDATE budget_probes
  SET status = 'failed', reason = 'auto_scale_disabled', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE run_id = NEW.id AND status IN ('pending', 'running');

  UPDATE task_leases
  SET status = 'cancelled', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE run_id = NEW.id AND probe_id IS NOT NULL AND status = 'leased';
END;

-- Invalidate pending/running probes and cancel their leases when a run rolls back (epoch increments).
-- Also clamp budget_changed_round to NEW.current_round so rewinding past the last budget change
-- does not skip newly re-trained milestones in the current budget era.
CREATE TRIGGER invalidate_probes_on_rollback AFTER UPDATE OF epoch ON training_runs
WHEN NEW.epoch > OLD.epoch
BEGIN
  UPDATE training_runs
  SET budget_changed_round = NEW.current_round
  WHERE id = NEW.id AND budget_changed_round > NEW.current_round;

  UPDATE budget_probes
  SET status = 'failed', reason = 'rolled_back', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE run_id = NEW.id AND status IN ('pending', 'running');

  UPDATE task_leases
  SET status = 'cancelled', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE run_id = NEW.id AND probe_id IS NOT NULL AND status = 'leased';
END;

-- Exclude eval_budget_probe from the 24h fraud-gate data-submitter denominator.
DROP TRIGGER IF EXISTS note_data_submitter;
CREATE TRIGGER note_data_submitter AFTER UPDATE OF status ON task_leases
WHEN NEW.status = 'completed' AND NEW.role = 'evaluator'
  AND COALESCE(NEW.task_kind, '') NOT IN ('verify_eval', 'verify_shards', 'eval_budget_probe')
BEGIN
  INSERT INTO node_run_speeds(run_id, node_id, unit, last_data_at)
    SELECT NEW.run_id, NEW.node_id, unit, NEW.completed_at
    FROM verification_units WHERE node_id = NEW.node_id
    ON CONFLICT(run_id, node_id) DO UPDATE SET last_data_at = excluded.last_data_at, unit = excluded.unit;
END;
