-- 天梯时段记真实起止：去掉 0023 里“结束不到两分钟又领到就续上原来那段”的规则。
-- 续上会把中间既没租约也没训练任务的空档算成忙碌（两段各 60 秒、中间空 90 秒，记成连续 210 秒）。
-- 现在每次从没有天梯租约到领到第一盘都开新的一段，网页逐段绘制，忙碌率按真实时段算。
--
-- 一段的起点是它真正开始的时刻（库里的当前时间），不是租约的 leased_at：同一次领单分几组写入，各组共用一个 leased_at，
-- 中间若有一次退还把这一段结束了，下一组用 leased_at 开新的一段就会和刚结束的那行主键相同；
-- 领单语句是 INSERT OR IGNORE，触发器里的冲突处理随外层变成忽略，新的一段就丢了，手上的盘也不显示。
-- 真在同一毫秒结束又开始时，主键确实相同，这时用显式的 ON CONFLICT DO UPDATE 重新打开那一行（中间没有空档）。
-- 写入：每段仍是开始、结束、定时清理各 1 行，中间领单交单不写。
DROP TRIGGER ladder_activity_start;
CREATE TRIGGER ladder_activity_start AFTER INSERT ON ladder_leases
WHEN EXISTS (SELECT 1 FROM worker_nodes WHERE id = NEW.node_id AND user_id = NEW.user_id)
  AND NOT EXISTS (SELECT 1 FROM ladder_activity WHERE node_id = NEW.node_id AND ended_at IS NULL)
BEGIN
  INSERT INTO ladder_activity (node_id, started_at, ended_at)
  VALUES (NEW.node_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL)
  ON CONFLICT (node_id, started_at) DO UPDATE SET ended_at = NULL;
END;
