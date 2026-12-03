CREATE TABLE run_imports (
  run_id TEXT PRIMARY KEY REFERENCES training_runs(id) ON DELETE CASCADE,
  round INTEGER NOT NULL, total_evals INTEGER NOT NULL, total_games INTEGER NOT NULL,
  total_rows INTEGER NOT NULL, total_flops REAL NOT NULL, samples_trained INTEGER NOT NULL
) WITHOUT ROWID;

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

ALTER TABLE worker_nodes ADD COLUMN idle_next_json TEXT;

-- Include node and task kind in the existing active-account scan without adding an index write per grant.
DROP INDEX task_leases_user_active;
CREATE INDEX task_leases_user_active ON task_leases(user_id,expires_at,node_id,task_kind) WHERE status='leased';
