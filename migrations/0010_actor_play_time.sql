-- 下载和上传不算下棋速度：网络一慢就少派活，会越派越少。
ALTER TABLE node_run_speeds ADD COLUMN actor_play_seconds REAL;

UPDATE node_run_speeds SET actor_play_seconds = (
  SELECT node_run_speeds.actor_evals * SUM(r.run) / SUM(r.evals_spent) FROM (
    SELECT s.evals_spent, s.telemetry_json->>'$.timings.run' AS run FROM selfplay_shards s
    WHERE s.run_id=node_run_speeds.run_id AND s.node_id=node_run_speeds.node_id AND s.telemetry_json->>'$.timings.run'>0
    ORDER BY s.created_at DESC LIMIT 5) r);

DROP TRIGGER measure_shard;
CREATE TRIGGER measure_shard AFTER INSERT ON selfplay_shards
BEGIN
  INSERT INTO node_run_speeds(run_id,node_id,unit,last_data_at,actor_seconds,actor_evals,actor_rows,actor_play_seconds)
    SELECT NEW.run_id,NEW.node_id,v.unit,NEW.created_at,
      MAX(0.001,(julianday(NEW.created_at)-julianday(l.leased_at))*86400),NEW.evals_spent,NEW.rows_count,
      MIN(NULLIF(NEW.telemetry_json->>'$.timings.run',0),(julianday(NEW.created_at)-julianday(l.leased_at))*86400)
    FROM verification_units v JOIN task_leases l ON l.id=NEW.id WHERE v.node_id=NEW.node_id
    ON CONFLICT(run_id,node_id) DO UPDATE SET last_data_at=excluded.last_data_at,unit=excluded.unit,
      actor_play_seconds=COALESCE(COALESCE(actor_play_seconds,actor_seconds)*0.75+COALESCE(excluded.actor_play_seconds,excluded.actor_seconds)*0.25,
        excluded.actor_play_seconds,excluded.actor_seconds),
      actor_seconds=COALESCE(actor_seconds*0.75+excluded.actor_seconds*0.25,excluded.actor_seconds),
      actor_evals=COALESCE(actor_evals*0.75+excluded.actor_evals*0.25,excluded.actor_evals),
      actor_rows=COALESCE(actor_rows*0.75+excluded.actor_rows*0.25,excluded.actor_rows);
END;
