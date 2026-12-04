-- 按显卡型号记录任务用时，支持按卡型分别设定每小时单价。
ALTER TABLE service_settings ADD COLUMN gpu_rates_json TEXT NOT NULL DEFAULT '{}';

DROP TRIGGER IF EXISTS account_finished_lease;

CREATE TABLE run_usage_by_gpu (
  run_id TEXT NOT NULL REFERENCES training_runs(id) ON DELETE CASCADE,
  gpu_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  leases INTEGER NOT NULL,
  seconds REAL NOT NULL,
  PRIMARY KEY (run_id, gpu_name, role, status)
) WITHOUT ROWID;

-- 1. 用仍保留在 task_leases 里的已结束租约，按节点显卡精确回填。
INSERT INTO run_usage_by_gpu (run_id, gpu_name, role, status, leases, seconds)
SELECT
  l.run_id,
  COALESCE(NULLIF(TRIM(w.gpu_name), ''), 'CPU') AS gpu_name,
  l.role,
  l.status,
  COUNT(*) AS leases,
  SUM(MAX(0, (julianday(CASE WHEN l.status IN ('completed','failed') THEN l.completed_at ELSE l.heartbeat_at END) - julianday(l.leased_at)) * 86400)) AS seconds
FROM task_leases l
LEFT JOIN worker_nodes w ON w.id = l.node_id
WHERE l.status <> 'leased'
GROUP BY l.run_id, COALESCE(NULLIF(TRIM(w.gpu_name), ''), 'CPU'), l.role, l.status;

-- 2. 若旧 run_usage 中存在早于保留期已被清理的历史租约，将差额归入 gpu_name = '' 以保持总用时严格一致。
INSERT INTO run_usage_by_gpu (run_id, gpu_name, role, status, leases, seconds)
SELECT
  old.run_id,
  '',
  old.role,
  old.status,
  MAX(0, old.leases - COALESCE(filled.leases, 0)),
  MAX(0, old.seconds - COALESCE(filled.seconds, 0))
FROM run_usage old
LEFT JOIN (
  SELECT run_id, role, status, SUM(leases) AS leases, SUM(seconds) AS seconds
  FROM run_usage_by_gpu
  GROUP BY run_id, role, status
) filled
  ON filled.run_id = old.run_id AND filled.role = old.role AND filled.status = old.status
WHERE old.leases > COALESCE(filled.leases, 0) OR old.seconds - COALESCE(filled.seconds, 0) > 0.001;

DROP TABLE run_usage;
ALTER TABLE run_usage_by_gpu RENAME TO run_usage;

CREATE TRIGGER account_finished_lease AFTER UPDATE OF status ON task_leases
WHEN OLD.status='leased' AND NEW.status<>'leased'
BEGIN
  INSERT INTO run_usage VALUES(
    NEW.run_id,
    COALESCE((SELECT NULLIF(TRIM(gpu_name), '') FROM worker_nodes WHERE id = NEW.node_id), 'CPU'),
    NEW.role,
    NEW.status,
    1,
    MAX(0, (julianday(CASE WHEN NEW.status IN ('completed','failed') THEN NEW.completed_at ELSE NEW.heartbeat_at END) - julianday(NEW.leased_at)) * 86400)
  )
  ON CONFLICT(run_id, gpu_name, role, status) DO UPDATE SET
    leases = leases + 1,
    seconds = seconds + excluded.seconds;
END;
