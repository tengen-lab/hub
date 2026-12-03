import { compareOutcomes, type Counts } from "./cmh";
import type { EvalMatch } from "./strength";
import type { Identity } from "./auth";

export function compareEvaluations(original: EvalMatch[], repeat: EvalMatch[]) {
  const layers = (matches: EvalMatch[]) => {
    const map = new Map<string, Counts>();
    for (const m of matches) {
      if (m.wins === null || m.draws === null || m.losses === null) continue;
      const key = JSON.stringify([m.anchor, m.our_budget, m.anchor_budget, m.rule]);
      const c = map.get(key) ?? [0, 0, 0];
      c[0] += m.wins; c[1] += m.draws; c[2] += m.losses;
      map.set(key, c);
    }
    return map;
  };
  const a = layers(original), b = layers(repeat);
  if (a.size !== b.size || [...a.keys()].some((k) => !b.has(k))) return null;
  return compareOutcomes([...a].map(([k, counts]) => ({ a: counts, b: b.get(k)! })));
}

// Only queue a repeat when another recently seen, authorized evaluator can run this game.
export function scheduleRepeat(db: D1Database, id: number, engine: string, game: string, now: string) {
  return db.prepare(
    `INSERT INTO eval_results (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size,
       meta_key, meta_sha256, meta_size, attempt, status, created_at)
     SELECT run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, meta_key, meta_sha256, meta_size, 2, 'pending', ?1
     FROM eval_results e WHERE e.id = ?2 AND EXISTS (
       SELECT 1 FROM worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id, service_settings s
       WHERE n.id <> e.node_id AND n.status IN ('online', 'idle') AND n.last_seen_at >= ?3
       AND p.approval_status = 'approved' AND (p.role = 'admin' OR p.can_evaluate)
       AND (p.role = 'admin' OR NOT EXISTS (SELECT 1 FROM worker_nodes q WHERE q.user_id = p.user_id AND q.verification_reason IS NOT NULL))
       AND COALESCE(json_extract(n.capabilities_json, '$.client_version'), 0) >= s.min_client_version
       AND 'evaluator' IN (SELECT value FROM json_each(n.roles_json))
       AND ?4 IN (SELECT value FROM json_each(n.capabilities_json, '$.external_engines'))
       AND (COALESCE(json_array_length(n.capabilities_json, '$.supported_games'), 0) = 0 OR
            ?5 IN (SELECT value FROM json_each(n.capabilities_json, '$.supported_games'))))`,
  ).bind(now, id, new Date(Date.parse(now) - 180_000).toISOString(), engine, game);
}

export async function resolveEvaluation(db: D1Database, admin: Identity, id: number, decision: unknown) {
  if (!["first", "second", "discard"].includes(String(decision))) {
    return Response.json({ error: "decision must be first, second or discard" }, { status: 400 });
  }
  const pair = await db.prepare(
    `SELECT a.id, b.id AS second FROM eval_results a JOIN eval_results b
     ON b.run_id = a.run_id AND b.milestone = a.milestone AND b.attempt = 2
     WHERE a.id = ? AND a.attempt = 1 AND a.status = 'disputed'`,
  ).bind(id).first<{ id: number; second: number }>();
  if (!pair) return Response.json({ error: "evaluation_not_disputed" }, { status: 409 });
  // Every effect is conditional on the first row, whose state changes last.
  const guard = "EXISTS (SELECT 1 FROM eval_results WHERE id = ?1 AND status = 'disputed')";
  const rejected = decision === "first" ? [pair.second] : decision === "second" ? [id] : [id, pair.second];
  const stmts = [db.prepare(
    `INSERT INTO audit_log (actor_user_id, actor_key_id, actor_key_name, action, target_type, target_id, detail_json, created_at)
     SELECT ?2, ?3, ?4, 'admin.eval.resolve', 'evaluation', ?1, json_object('decision', ?5), ?6 WHERE ${guard}`,
  ).bind(id, admin.id, admin.keyId ?? null, admin.keyName ?? null, decision, new Date().toISOString())];
  for (const discarded of rejected) {
    stmts.push(db.prepare(
      `UPDATE uploads SET status = 'issued' WHERE object_key = (SELECT report_key FROM eval_results WHERE id = ?2) AND ${guard}`,
    ).bind(id, discarded));
    stmts.push(db.prepare(
      `UPDATE user_profiles SET eval_matches_contributed = eval_matches_contributed - (SELECT games_played FROM eval_results WHERE id = ?2)
       WHERE user_id = (SELECT user_id FROM eval_results WHERE id = ?2) AND ${guard}`,
    ).bind(id, discarded));
  }
  if (decision === "discard") {
    stmts.push(db.prepare(`DELETE FROM eval_results WHERE id = ?2 AND ${guard}`).bind(id, pair.second),
      db.prepare(`UPDATE eval_results SET status = 'pending', node_id = NULL, user_id = NULL, elo_estimate = NULL,
        win_rate = NULL, games_played = 0, wall_sec = 0, report_key = NULL, summary_json = NULL, sample_games_json = NULL,
        matches_json = NULL, completed_at = NULL, repeat_p = NULL WHERE id = ? AND status = 'disputed'`).bind(id));
  } else {
    stmts.push(db.prepare(`UPDATE eval_results SET status = ?3 WHERE id = ?2 AND ${guard}`)
      .bind(id, pair.second, decision === "second" ? "completed" : "retired"),
      db.prepare("UPDATE eval_results SET status = ? WHERE id = ? AND status = 'disputed'")
        .bind(decision === "first" ? "completed" : "retired", id));
  }
  const results = await db.batch(stmts);
  return results.at(-1)!.meta.changes ? Response.json({ ok: true }) : Response.json({ error: "evaluation_not_disputed" }, { status: 409 });
}
