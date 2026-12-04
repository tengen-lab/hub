ALTER TABLE training_runs ADD COLUMN resume_requested_at TEXT;

DROP TRIGGER grant_active_upload;
CREATE TRIGGER grant_active_upload BEFORE INSERT ON uploads
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM storage_orphans WHERE object_key=NEW.id AND deleting=1)
    THEN RAISE(ABORT, 'artifact_deleting') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM task_leases l WHERE l.id = NEW.lease_id AND (
      (l.status = 'leased' AND l.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      OR (NEW.kind = 'resume' AND l.task_kind = 'learn_round' AND l.status = 'completed'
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
           id<substr(NEW.id,1,instr(NEW.id,NEW.lease_id)+length(NEW.lease_id))||'~') >= 4
    THEN RAISE(ABORT, 'too_many_upload_versions') END;
  SELECT CASE WHEN EXISTS (SELECT 1 FROM uploads WHERE id=NEW.id AND size_bytes <> NEW.size_bytes)
    THEN RAISE(ABORT, 'conflicting_upload_size') END;
END;

DROP TRIGGER rollback_training;
CREATE TRIGGER rollback_training AFTER UPDATE OF epoch ON training_runs
WHEN NEW.epoch > OLD.epoch
BEGIN
  UPDATE training_runs SET resume_requested_at = NULL WHERE id = NEW.id AND resume_requested_at IS NOT NULL;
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
