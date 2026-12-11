-- Make actor_rows EMA rescaling aware of `n_evals_fast` as well as `n_evals_full`,
-- while retiring in-flight horizontal budget probes only when `n_evals_full` changes.

DROP TRIGGER IF EXISTS rescale_actor_rows_on_budget_change;

CREATE TRIGGER rescale_actor_rows_on_budget_change AFTER UPDATE OF config_overrides_json ON training_runs
WHEN COALESCE(json_extract(NEW.config_overrides_json, '$.n_evals_full'), 32)
  IS NOT COALESCE(json_extract(OLD.config_overrides_json, '$.n_evals_full'), 32)
  OR COALESCE(json_extract(NEW.config_overrides_json, '$.n_evals_fast'), 1)
  IS NOT COALESCE(json_extract(OLD.config_overrides_json, '$.n_evals_fast'), 1)
BEGIN
  UPDATE node_run_speeds
  SET actor_rows = actor_rows * (
    (
      COALESCE(json_extract(OLD.config_overrides_json, '$.n_evals_full'), 32)
      + 3.0 * COALESCE(json_extract(OLD.config_overrides_json, '$.n_evals_fast'), 1)
    ) / (
      COALESCE(json_extract(NEW.config_overrides_json, '$.n_evals_full'), 32)
      + 3.0 * COALESCE(json_extract(NEW.config_overrides_json, '$.n_evals_fast'), 1)
    )
  )
  WHERE run_id = NEW.id AND actor_rows > 0;
END;

CREATE TRIGGER retire_probes_on_evals_full_change AFTER UPDATE OF config_overrides_json ON training_runs
WHEN COALESCE(json_extract(NEW.config_overrides_json, '$.n_evals_full'), 32)
  IS NOT COALESCE(json_extract(OLD.config_overrides_json, '$.n_evals_full'), 32)
BEGIN
  UPDATE budget_probes
  SET status = 'failed', reason = 'budget_changed', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE run_id = NEW.id AND status IN ('pending', 'running');

  UPDATE task_leases
  SET status = 'cancelled', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE run_id = NEW.id AND probe_id IS NOT NULL AND status = 'leased';
END;
