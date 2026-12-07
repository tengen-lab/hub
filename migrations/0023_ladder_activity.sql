-- 资源页的机器泳道要画出每台机器下公开天梯的时间。天梯租约交回、退还或过期就删掉，留不下历史，这里按机器记时段。
-- 一台机器从领到第一盘到手上的天梯租约全部交回或过期算一段：开始写一行，结束改一次，中间领多少盘、交多少盘都不再写。
-- 结束不到两分钟又领到新的，续上原来那段，不另起一行，免得空闲补位进程反复启停时一盘一行。
-- 天梯租约的 node_id 由客户端填写，只记 worker_nodes 里确实属于同一账号的节点，别人的泳道上不会多出天梯。
-- 每小时的定时任务删掉结束超过一小时的行，表里只剩几十行，读的时候不建二级索引也很便宜。
CREATE TABLE ladder_activity (
  node_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  -- NULL 表示手上还有天梯租约
  ended_at TEXT,
  PRIMARY KEY (node_id, started_at)
) WITHOUT ROWID;

-- 领到租约：这台机器没有进行中的一段时，续上两分钟内刚结束的那段，否则从这一刻开新的一段。
CREATE TRIGGER ladder_activity_start AFTER INSERT ON ladder_leases
WHEN EXISTS (SELECT 1 FROM worker_nodes WHERE id = NEW.node_id AND user_id = NEW.user_id)
  AND NOT EXISTS (SELECT 1 FROM ladder_activity WHERE node_id = NEW.node_id AND ended_at IS NULL)
BEGIN
  UPDATE ladder_activity SET ended_at = NULL
  WHERE node_id = NEW.node_id
    AND started_at = (SELECT MAX(started_at) FROM ladder_activity WHERE node_id = NEW.node_id)
    AND ended_at >= strftime('%Y-%m-%dT%H:%M:%fZ', NEW.leased_at, '-120 seconds');
  INSERT OR IGNORE INTO ladder_activity (node_id, started_at, ended_at)
  SELECT NEW.node_id, NEW.leased_at, NULL
  WHERE NOT EXISTS (SELECT 1 FROM ladder_activity WHERE node_id = NEW.node_id AND ended_at IS NULL);
END;

-- 删掉租约（交回结果、主动退还、清理过期）后，这台机器手上没有未过期的天梯租约了，就结束这一段。
-- 结束时间取现在，但不晚于它最后一份租约的到期时间：过期清理可能晚一小时才跑，宕机的机器只算到租约到期。
-- 只看节点主人自己的租约：别的账号冒用这个节点编号领的租约既不让这一段一直开着，也不算进去。
CREATE TRIGGER ladder_activity_end AFTER DELETE ON ladder_leases
WHEN EXISTS (SELECT 1 FROM worker_nodes WHERE id = OLD.node_id AND user_id = OLD.user_id)
  AND NOT EXISTS (
    SELECT 1 FROM ladder_leases
    WHERE node_id = OLD.node_id AND user_id = OLD.user_id AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
BEGIN
  UPDATE ladder_activity
  SET ended_at = MAX(started_at, MIN(
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    MAX(OLD.expires_at, COALESCE((SELECT MAX(expires_at) FROM ladder_leases WHERE node_id = OLD.node_id AND user_id = OLD.user_id), ''))
  ))
  WHERE node_id = OLD.node_id AND ended_at IS NULL;
END;
