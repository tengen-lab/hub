-- 学习轮提交与权重发布分开（docs/learner-pipeline.md）。
-- 延后发布的轮次在 /complete 时把发布回执 {epoch, upload_id} 写进租约回执；回执与上传记录的对应只在这里定义一次，
-- 存储视图（定时清理、管理清理）和历史裁剪都按它保护，发布（记录变为 committed）或 epoch 回退后自动解除。
CREATE VIEW pending_publish AS
SELECT u.id AS upload_id, l.id AS lease_id, u.run_id
FROM uploads u
JOIN task_leases l ON l.id = u.lease_id
JOIN training_runs r ON r.id = u.run_id
WHERE u.kind = 'actor_model' AND u.status = 'issued' AND l.status = 'completed'
  AND l.payload_json->>'$.publish.upload_id' = u.id
  AND l.payload_json->>'$.publish.epoch' = r.epoch;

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
    WHEN EXISTS (SELECT 1 FROM pending_publish p WHERE p.upload_id=u.id) THEN 'pending_publish'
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

-- 延后发布的 /complete 在同一次写入里固定发布回执所指的登记：那条记录此刻必须仍是 issued，
-- 已被同一租约的新登记取代时整笔交单不生效（与提交上传记录时的 commit_current_upload 同一个错误）。
CREATE TRIGGER pin_publish_receipt BEFORE UPDATE OF status ON task_leases
WHEN NEW.status = 'completed' AND json_extract(NEW.payload_json, '$.publish.upload_id') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM uploads WHERE id = json_extract(NEW.payload_json, '$.publish.upload_id') AND status = 'issued' AND deleting = 0)
BEGIN
  SELECT RAISE(ABORT, 'artifact_registration_changed');
END;
