ALTER TABLE user_profiles ADD COLUMN evidence REAL NOT NULL DEFAULT 0;
ALTER TABLE user_profiles ADD COLUMN verification_reason TEXT;
ALTER TABLE user_profiles ADD COLUMN verification_review TEXT;
ALTER TABLE user_profiles ADD COLUMN verification_node TEXT;
ALTER TABLE selfplay_shards ADD COLUMN reason_code TEXT;
ALTER TABLE selfplay_shards ADD COLUMN games_skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE worker_nodes ADD COLUMN verification_review TEXT;
ALTER TABLE training_runs ADD COLUMN verification_pause_reason TEXT;
ALTER TABLE eval_results ADD COLUMN rejections INTEGER NOT NULL DEFAULT 0;
ALTER TABLE eval_results ADD COLUMN last_rejected_node TEXT;
ALTER TABLE eval_results ADD COLUMN rejection_reason TEXT;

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
CREATE INDEX verification_stop_time ON verification_stop_events(created_at);


CREATE VIEW verification_units AS
SELECT n.id AS node_id, CASE WHEN p.role = 'admin' THEN 'node:' || n.id ELSE 'user:' || n.user_id END AS unit
FROM worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id;

CREATE VIEW verification_window AS
SELECT MAX(observed_since, strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')) AS since FROM verification_gate;

CREATE TABLE verification_submitters (unit TEXT PRIMARY KEY, last_data_at TEXT NOT NULL);
CREATE TRIGGER note_data_submitter AFTER UPDATE OF status ON task_leases
WHEN NEW.status = 'completed' AND NEW.role IN ('actor','evaluator')
BEGIN
  INSERT INTO verification_submitters (unit, last_data_at)
    SELECT unit, NEW.completed_at FROM verification_units WHERE node_id = NEW.node_id
    ON CONFLICT (unit) DO UPDATE SET last_data_at = excluded.last_data_at;
END;

CREATE VIEW verification_counts AS
WITH active AS (
  SELECT unit FROM verification_submitters WHERE last_data_at > (SELECT since FROM verification_window)
), flagged AS (
  SELECT DISTINCT unit FROM verification_stop_events WHERE created_at > (SELECT since FROM verification_window)
)
SELECT COUNT(*) AS total, COUNT(f.unit) AS flagged FROM active a LEFT JOIN flagged f ON f.unit = a.unit;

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

DROP TRIGGER quarantine_after_verification;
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

DROP TRIGGER old_epoch_shard;
DROP TRIGGER rollback_training;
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

CREATE VIEW eligible_evaluators AS
SELECT n.id, n.capabilities_json, n.last_seen_at FROM worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id, service_settings s
WHERE n.status IN ('online','idle') AND p.approval_status = 'approved' AND p.verification_reason IS NULL
  AND (p.role = 'admin' OR p.can_evaluate) AND 'evaluator' IN (SELECT value FROM json_each(n.roles_json))
  AND COALESCE(json_extract(n.capabilities_json,'$.client_version'),0) >= s.min_client_version;

CREATE TRIGGER release_account_verification AFTER UPDATE OF verification_reason, verification_review ON user_profiles
WHEN NEW.verification_reason IS NULL AND NEW.verification_review IS NULL AND
     (OLD.verification_reason IS NOT NULL OR OLD.verification_review IS NOT NULL)
BEGIN
  UPDATE worker_nodes SET evidence = 0, verification_reason = NULL, verification_review = NULL,
    status = CASE WHEN verification_reason IS NOT NULL THEN 'idle' ELSE status END WHERE user_id = NEW.user_id;
END;
