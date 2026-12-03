export async function sampledMetrics(db: D1Database, runId: string, sparseHistory=false) {
  const bounds = await db.prepare(`SELECT (SELECT round FROM round_metrics WHERE run_id=?1 ORDER BY round LIMIT 1) AS lo,
    (SELECT round FROM round_metrics WHERE run_id=?1 ORDER BY round DESC LIMIT 1) AS hi`).bind(runId).first<{lo:number|null;hi:number|null}>();
  if (!bounds || bounds.lo === null || bounds.hi === null) return [];
  const {lo,hi}=bounds;
  const rounds = hi-lo<500 ? Array.from({length:hi-lo+1},(_,i)=>lo+i) :
    [...Array.from({length:480},(_,i)=>lo+Math.floor(i*(hi-20-lo)/479)), ...Array.from({length:20},(_,i)=>hi-19+i)];
  if (sparseHistory && hi-lo>=500) {
    const first = await db.prepare("SELECT round FROM round_metrics WHERE run_id=? ORDER BY round LIMIT 501").bind(runId).all();
    if(first.results.length<=500) return (await db.prepare("SELECT * FROM round_metrics WHERE run_id=? ORDER BY round").bind(runId).all()).results;
    // Imported points need not exist at the evenly spaced round numbers.
    return (await db.prepare(`SELECT * FROM round_metrics WHERE run_id=?1 AND round IN (
      SELECT (SELECT round FROM round_metrics m WHERE m.run_id=?1 AND m.round>=j.value ORDER BY round LIMIT 1)
      FROM json_each(?2) j) ORDER BY round`).bind(runId,JSON.stringify(rounds)).all()).results;
  }
  return (await db.prepare(`SELECT * FROM round_metrics WHERE run_id=? AND round IN (${rounds.join(",")}) ORDER BY round`)
    .bind(runId).all()).results;
}
