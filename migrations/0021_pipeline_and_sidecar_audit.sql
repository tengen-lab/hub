-- 旁路抽检：受信生产者的分片由学习节点先吸收，评测机事后补做审计树和 research。
-- audit_status 记录统计证据是否已经计入生产节点，和 credited（计功）分开：
--   passed / rejected：证据已计（学习节点同步审计，或评测机抽检已落库），回退后重新吸收也不再计；
--   pending：已吸收、计过功，等评测机抽检，证据尚未计入；
--   NULL：尚未审计（待吸收），或抽检已放弃（文件或权重不可用）。
ALTER TABLE selfplay_shards ADD COLUMN audit_status TEXT CHECK (audit_status IN ('pending', 'passed', 'rejected'));
CREATE INDEX idx_selfplay_shards_pending_audit ON selfplay_shards(run_id, created_at) WHERE audit_status = 'pending';
-- 迁移前计过功的分片都在学习节点上同步审计过，证据已计。包括此前回退后重新排队、等待再次吸收的分片。
UPDATE selfplay_shards SET audit_status = 'passed' WHERE credited = 1 AND status IN ('consumed', 'pending');

-- 等待抽检的分片文件和它们引用的对弈权重不能被清理（delta 权重的锚点由 delta_base 规则连带保护）。
DROP VIEW storage_files;
CREATE VIEW storage_files AS
SELECT u.id,u.run_id,u.kind,u.round,u.created_at,u.status,u.deleting,u.size_bytes,u.stored_bytes,
  (r.status='archived' AND (u.id IS r.latest_resume_key OR
    (u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND u.round=r.latest_resume_round) OR
    (u.kind='replay_chunk' AND EXISTS (
      SELECT 1 FROM resume_replay_chunks c WHERE c.resume_key=r.latest_resume_key AND c.chunk_key=u.id
    )))) AS breaks_resume,
  CASE
    WHEN u.status='deleted' THEN 'deleted'
    WHEN u.deleting THEN 'deleting'
    WHEN u.kind='actor_model' AND EXISTS (
      SELECT 1 FROM eval_results e, json_each(e.opponents_json) o WHERE e.run_id=u.run_id
        AND e.status IN ('running','awaiting_verification','verifying') AND o.value->>'$.object_key'=u.id)
      THEN 'pending_evaluation'
    WHEN r.status='archived' THEN NULL
    WHEN u.id IS r.latest_resume_key
      OR (u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND r.latest_resume_round=u.round)
      OR (u.kind='replay_chunk' AND u.status='committed' AND u.invalidated=0 AND EXISTS (
        SELECT 1 FROM resume_replay_chunks c
        JOIN uploads rs ON rs.id = c.resume_key
        WHERE c.chunk_key = u.id
          AND (c.resume_key = r.latest_resume_key OR (rs.status = 'committed' AND rs.invalidated = 0 AND rs.deleting = 0 AND rs.retired_at IS NULL))
      ))
      THEN 'resume_required'
    WHEN u.id IS r.latest_actor_model_key THEN 'current_model'
    WHEN u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND (
      u.id IS r.latest_actor_anchor_key
      OR EXISTS (
        SELECT 1 FROM uploads d
        WHERE d.delta_base_key = u.id AND d.status = 'committed' AND d.invalidated = 0 AND d.deleting = 0
      )
    ) THEN 'delta_base'
    WHEN EXISTS (SELECT 1 FROM task_leases l WHERE l.run_id=u.run_id AND l.status='leased'
      AND l.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND (l.id=u.lease_id OR u.id IN (SELECT value FROM json_each(l.payload_json,'$.files'))))
      THEN 'active_task'
    WHEN EXISTS (SELECT 1 FROM eval_results e WHERE (e.checkpoint_key=u.id OR e.report_key=u.id)
      AND e.status IN ('pending','running','awaiting_verification','verifying','disputed')) THEN 'pending_evaluation'
    WHEN u.kind='shard' AND EXISTS (SELECT 1 FROM selfplay_shards s WHERE s.id=u.lease_id AND s.object_key=u.id AND s.audit_status='pending')
      THEN 'pending_audit'
    WHEN u.kind='actor_model' AND u.status='committed' AND u.invalidated=0 AND EXISTS (
      SELECT 1 FROM selfplay_shards s,json_each(s.model_rounds) m WHERE s.run_id=u.run_id AND s.audit_status='pending' AND m.value=u.round)
      THEN 'pending_audit'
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

-- 回退时一并取消抽检租约；重新排队的分片中，还在等抽检的清掉标记，由下一次学习重新审计并计证据，
-- 证据已计（passed）的保留标记，重新吸收时不再计；权重已不可用、再也审不了的已吸收分片放弃抽检，解除文件保护。
DROP TRIGGER rollback_training;
CREATE TRIGGER rollback_training AFTER UPDATE OF epoch ON training_runs
WHEN NEW.epoch > OLD.epoch
BEGIN
  UPDATE training_runs SET resume_requested_at = NULL WHERE id = NEW.id AND resume_requested_at IS NOT NULL;
  UPDATE task_leases SET status = 'cancelled', payload_json='{}', completed_at = NEW.updated_at
    WHERE run_id = NEW.id AND status = 'leased'
      AND (json_extract(payload_json, '$.kind') IN ('learn_round', 'verify_shards')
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
  UPDATE uploads SET invalidated = 1, retired_at = NEW.updated_at
    WHERE run_id = NEW.id AND kind = 'replay_chunk' AND round > NEW.current_round AND status = 'committed' AND invalidated = 0;
  UPDATE uploads SET retired_at = NULL WHERE run_id = NEW.id AND kind = 'actor_model' AND status = 'committed' AND invalidated = 0
    AND round > NEW.current_round - NEW.max_model_lag_rounds - 2;
  UPDATE uploads SET retired_at = NULL WHERE id IN (
    SELECT delta_base_key FROM uploads
    WHERE run_id = NEW.id AND kind = 'actor_model' AND status = 'committed' AND invalidated = 0
      AND round > NEW.current_round - NEW.max_model_lag_rounds - 2 AND delta_base_key IS NOT NULL
  ) AND status = 'committed' AND invalidated = 0;
  UPDATE uploads SET retired_at = NULL WHERE id IN (
    SELECT chunk_key FROM resume_replay_chunks WHERE resume_key = NEW.latest_resume_key
  ) AND status = 'committed' AND invalidated = 0;
  DELETE FROM round_metrics WHERE run_id = NEW.id AND round > NEW.current_round;
  DELETE FROM node_outcomes WHERE run_id = NEW.id AND model_round > NEW.current_round;
  UPDATE selfplay_shards SET status = 'pending', consumed_in_round = NULL,
      audit_status = CASE WHEN audit_status = 'pending' THEN NULL ELSE audit_status END
    WHERE run_id = NEW.id AND status = 'consumed' AND consumed_in_round > NEW.current_round;
  -- 分片可用 = 分片文件可用，且 model_rounds 每一轮都有可用权重（delta 权重连同锚点）。读取路径只认 status / audit_status，
  -- 这条规则只在写入当刻由这里和 claim_artifact_deletion 维护。
  UPDATE selfplay_shards SET audit_status = NULL
    WHERE run_id = NEW.id AND status = 'consumed' AND audit_status = 'pending' AND (NOT EXISTS (SELECT 1 FROM uploads su WHERE su.id = selfplay_shards.object_key
        AND su.status = 'committed' AND su.invalidated = 0 AND su.deleting = 0) OR EXISTS (
      SELECT 1 FROM json_each(model_rounds) m WHERE NOT EXISTS (SELECT 1 FROM uploads u
        WHERE u.run_id = NEW.id AND u.kind = 'actor_model' AND u.round = m.value
          AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
          AND (u.delta_base_key IS NULL OR EXISTS (SELECT 1 FROM uploads b WHERE b.id = u.delta_base_key
            AND b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0)))));
  -- 重新排队的分片也可能在归档期间被清理了文件，一并隔离（保留计功记录），免得学习候选选中它、整批发放失败。
  UPDATE selfplay_shards SET status = 'quarantined', verdict = 'rejected', reason_code = 'stale',
      quarantine_reason = CASE WHEN NOT EXISTS (SELECT 1 FROM uploads su WHERE su.id = selfplay_shards.object_key
        AND su.status = 'committed' AND su.invalidated = 0 AND su.deleting = 0) THEN '分片文件已清理' ELSE '权重已回退' END
    WHERE run_id = NEW.id AND status = 'pending' AND (model_round > NEW.current_round OR NOT EXISTS (SELECT 1 FROM uploads su WHERE su.id = selfplay_shards.object_key
        AND su.status = 'committed' AND su.invalidated = 0 AND su.deleting = 0) OR EXISTS (
      SELECT 1 FROM json_each(model_rounds) m WHERE NOT EXISTS (SELECT 1 FROM uploads u
        WHERE u.run_id = NEW.id AND u.kind = 'actor_model' AND u.round = m.value
          AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
          AND (u.delta_base_key IS NULL OR EXISTS (SELECT 1 FROM uploads b WHERE b.id = u.delta_base_key
            AND b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0)))));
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

-- 待抽检和待吸收只在分片文件和它引用的权重（delta 权重连同锚点）都还可用时成立。清理分片文件，或清理某一轮
-- 最后一份可用权重（包括 delta 权重的锚点）时，在同一事务里放弃抽检、隔离待吸收的分片，和评测记录一样解除引用。
-- 其余内容与 0016 相同。
DROP TRIGGER claim_artifact_deletion;
CREATE TRIGGER claim_artifact_deletion AFTER UPDATE OF deleting ON uploads
WHEN OLD.deleting=0 AND NEW.deleting=1
BEGIN
  UPDATE training_runs SET restore_blocked=1 WHERE id=NEW.run_id AND status='archived' AND (
    NEW.id IS latest_resume_key
    OR (NEW.kind='actor_model' AND NEW.status='committed' AND NEW.invalidated=0 AND NEW.round=latest_resume_round)
    OR (NEW.kind='replay_chunk' AND EXISTS (
      SELECT 1 FROM resume_replay_chunks c WHERE c.resume_key=latest_resume_key AND c.chunk_key=NEW.id
    ))
  );
  UPDATE eval_results SET checkpoint_key=NULL,
    status=CASE WHEN status IN ('pending','running','awaiting_verification','verifying') THEN 'retired' ELSE status END
    WHERE checkpoint_key=NEW.id;
  UPDATE eval_results SET status='pending',report_key=NULL,node_id=NULL,user_id=NULL
    WHERE report_key=NEW.id AND status IN ('awaiting_verification','verifying');
  UPDATE selfplay_shards SET audit_status = NULL
    WHERE run_id = NEW.run_id AND audit_status = 'pending' AND (
      (NEW.kind = 'shard' AND object_key = NEW.id)
      OR (NEW.kind = 'actor_model' AND NEW.status = 'committed' AND NEW.invalidated = 0 AND EXISTS (
        SELECT 1 FROM json_each(model_rounds) m WHERE NOT EXISTS (SELECT 1 FROM uploads u
            WHERE u.run_id = NEW.run_id AND u.kind = 'actor_model' AND u.round = m.value
              AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
              AND (u.delta_base_key IS NULL OR EXISTS (SELECT 1 FROM uploads b WHERE b.id = u.delta_base_key
                AND b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0))))));
  UPDATE selfplay_shards SET status = 'quarantined', verdict = 'rejected', reason_code = 'stale',
      quarantine_reason = CASE WHEN NEW.kind = 'shard' THEN '分片文件已清理' ELSE '权重已清理' END
    WHERE run_id = NEW.run_id AND status = 'pending' AND (
      (NEW.kind = 'shard' AND object_key = NEW.id)
      OR (NEW.kind = 'actor_model' AND NEW.status = 'committed' AND NEW.invalidated = 0 AND EXISTS (
        SELECT 1 FROM json_each(model_rounds) m WHERE NOT EXISTS (SELECT 1 FROM uploads u
            WHERE u.run_id = NEW.run_id AND u.kind = 'actor_model' AND u.round = m.value
              AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
              AND (u.delta_base_key IS NULL OR EXISTS (SELECT 1 FROM uploads b WHERE b.id = u.delta_base_key
                AND b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0))))));
END;

-- 新租约的 predecessor_id 是同一台机器上和它重叠的上一份租约（预领的学习轮、后台收尾的对弈）。耗时从前驱实际计费的终点算起，
-- 免得重叠时间记两次：前驱已交单或失败算到 completed_at，已取消或过期算到最后一次心跳（和它自己的计费终点一致）；
-- 前驱还在途时，本租约交单则整段由前驱覆盖，本租约被取消则从前驱最后一次心跳算起。两份租约在同一语句里一起取消时，先后顺序不影响结果。
DROP TRIGGER account_finished_lease;
CREATE TRIGGER account_finished_lease AFTER UPDATE OF status ON task_leases
WHEN OLD.status='leased' AND NEW.status<>'leased'
BEGIN
  INSERT INTO run_usage VALUES(
    NEW.run_id,
    COALESCE((SELECT NULLIF(TRIM(gpu_name), '') FROM worker_nodes WHERE id = NEW.node_id), 'CPU'),
    NEW.role,
    NEW.status,
    1,
    MAX(0, (julianday(CASE WHEN NEW.status IN ('completed','failed') THEN NEW.completed_at ELSE NEW.heartbeat_at END)
      - julianday(MAX(NEW.leased_at, COALESCE((SELECT CASE
            WHEN p.status IN ('completed','failed') THEN p.completed_at
            WHEN p.status IN ('cancelled','expired') THEN p.heartbeat_at
            WHEN NEW.status IN ('completed','failed') THEN NEW.completed_at
            ELSE p.heartbeat_at
          END
        FROM task_leases p WHERE p.id = json_extract(OLD.payload_json, '$.predecessor_id')), '')))) * 86400)
  )
  ON CONFLICT(run_id, gpu_name, role, status) DO UPDATE SET
    leases = leases + 1,
    seconds = seconds + excluded.seconds;
END;

-- 抽检和复核都是核对别人的数据，不算评测机自己提交了数据。
DROP TRIGGER note_data_submitter;
CREATE TRIGGER note_data_submitter AFTER UPDATE OF status ON task_leases
WHEN NEW.status = 'completed' AND NEW.role='evaluator' AND COALESCE(NEW.task_kind, '') NOT IN ('verify_eval', 'verify_shards')
BEGIN
  INSERT INTO node_run_speeds(run_id,node_id,unit,last_data_at)
    SELECT NEW.run_id,NEW.node_id,unit,NEW.completed_at FROM verification_units WHERE node_id=NEW.node_id
    ON CONFLICT(run_id,node_id) DO UPDATE SET last_data_at=excluded.last_data_at,unit=excluded.unit;
END;
