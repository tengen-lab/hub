-- 异步上传续训存档后，里程碑可能先于存档提交落表；若此后发生学习回退，撤回轮次的评测任务与租约也必须一并清理。
DROP TRIGGER rollback_training;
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
