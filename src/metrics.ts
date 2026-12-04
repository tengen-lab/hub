const POINTS = 500;

/** 最多 500 轮的指标。轮次更多时均匀抽样，保留最后 20 轮；给了范围就只看这一段。 */
export async function sampledMetrics(db: D1Database, runId: string, sparseHistory=false, range?: readonly [number, number]) {
  const bounds = await db.prepare(`SELECT (SELECT round FROM round_metrics WHERE run_id=?1 ORDER BY round LIMIT 1) AS lo,
    (SELECT round FROM round_metrics WHERE run_id=?1 ORDER BY round DESC LIMIT 1) AS hi`).bind(runId).first<{lo:number|null;hi:number|null}>();
  if (!bounds || bounds.lo === null || bounds.hi === null) return [];
  const lo=Math.max(bounds.lo,range?.[0]??bounds.lo), hi=Math.min(bounds.hi,range?.[1]??bounds.hi);
  const all = async () => (await db.prepare("SELECT * FROM round_metrics WHERE run_id=? AND round BETWEEN ? AND ? ORDER BY round")
    .bind(runId,lo,hi).all()).results;
  if (hi-lo<POINTS) return all();
  const rounds = [...Array.from({length:POINTS-20},(_,i)=>lo+Math.floor(i*(hi-20-lo)/(POINTS-21))), ...Array.from({length:20},(_,i)=>hi-19+i)];
  if (sparseHistory) {
    const first = await db.prepare(`SELECT round FROM round_metrics WHERE run_id=? AND round BETWEEN ? AND ? ORDER BY round LIMIT ${POINTS+1}`).bind(runId,lo,hi).all();
    if(first.results.length<=POINTS) return all();
    // Imported points need not exist at the evenly spaced round numbers.
    return (await db.prepare(`SELECT * FROM round_metrics WHERE run_id=?1 AND round IN (
      SELECT (SELECT round FROM round_metrics m WHERE m.run_id=?1 AND m.round>=j.value ORDER BY round LIMIT 1)
      FROM json_each(?2) j) ORDER BY round`).bind(runId,JSON.stringify(rounds)).all()).results;
  }
  return (await db.prepare(`SELECT * FROM round_metrics WHERE run_id=? AND round IN (${rounds.join(",")}) ORDER BY round`)
    .bind(runId).all()).results;
}
