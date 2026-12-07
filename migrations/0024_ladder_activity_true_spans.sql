-- 天梯时段记真实起止：去掉 0023 里“结束不到两分钟又领到就续上原来那段”的规则。
-- 续上会把中间既没租约也没训练任务的空档算成忙碌（两段各 60 秒、中间空 90 秒，记成连续 210 秒）。
-- 现在每次从没有天梯租约到领到第一盘都开新的一段；网页画图时再把相隔很近的几段画成一段，忙碌率按真实时段算。
-- 写入：每段仍是开始、结束、定时清理各 1 行；少了续上时的那次改写，多了以后清理的那 1 行。
DROP TRIGGER ladder_activity_start;
CREATE TRIGGER ladder_activity_start AFTER INSERT ON ladder_leases
WHEN EXISTS (SELECT 1 FROM worker_nodes WHERE id = NEW.node_id AND user_id = NEW.user_id)
  AND NOT EXISTS (SELECT 1 FROM ladder_activity WHERE node_id = NEW.node_id AND ended_at IS NULL)
BEGIN
  -- 同一毫秒刚结束又领到时，起点相同，重新打开那一行
  INSERT OR REPLACE INTO ladder_activity (node_id, started_at, ended_at) VALUES (NEW.node_id, NEW.leased_at, NULL);
END;
