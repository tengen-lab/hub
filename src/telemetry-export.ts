import {
  overviewTelemetry,
  timingFields,
  type TaskTelemetry,
  type RoundTelemetry,
} from "./telemetry";

const bad = (error: string) => Response.json({ error }, { status: 400 });
const expand = (t: TaskTelemetry | null) =>
  t ? { ...t, timings: timingFields(t.timings) } : null;
const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : null);
export async function exportRounds(
  db: D1Database,
  id: string,
  q: URLSearchParams,
) {
  const from = Number(q.get("from") ?? 0),
    to = Number(q.get("to") ?? Number.MAX_SAFE_INTEGER),
    format = q.get("format") ?? "json";
  if (
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(to) ||
    to < from ||
    !["json", "csv"].includes(format)
  )
    return bad("invalid_telemetry_range");
  if (
    !(await db
      .prepare("SELECT 1 FROM training_runs WHERE id=?")
      .bind(id)
      .first())
  )
    return Response.json({ error: "run_not_found" }, { status: 404 });
  const { results } = await db
    .prepare(
      "SELECT * FROM round_metrics WHERE run_id=? AND round BETWEEN ? AND ? ORDER BY round LIMIT 101",
    )
    .bind(id, from, to)
    .all();
  const next = results.length > 100 ? Number(results.pop()!.round) : null;
  const evals = results.length
    ? (
        await db
          .prepare(
            `SELECT milestone,attempt,status,eval_telemetry,verify_telemetry FROM eval_results
    WHERE run_id=? AND milestone BETWEEN ? AND ? ORDER BY milestone,attempt`,
          )
          .bind(id, results[0].round, results.at(-1)!.round)
          .all()
      ).results
    : [];
  const rounds = results.map(({ telemetry_json, ...metric }) => {
    const t: RoundTelemetry | null = parse(telemetry_json);
    return {
      ...metric,
      learner: expand(t?.learner ?? null),
      actors: (t?.actors ?? []).map(actor => ({
        ...actor,
        actor_backends: actor.actor_backends ?? [],
        self_check_outliers: actor.self_check_outliers ?? null,
        inference: actor.inference ?? null,
        avg_inference_batch: actor.avg_inference_batch ?? null,
      })),
      phases:
        overviewTelemetry(telemetry_json as string | null)?.phases ?? null,
      evaluations: evals
        .filter((e) => e.milestone === metric.round)
        .map((e) => ({
          attempt: e.attempt,
          status: e.status,
          evaluator: expand(parse(e.eval_telemetry)),
          verifier: expand(parse(e.verify_telemetry)),
        })),
    };
  });
  if (format === "json") return Response.json({ rounds, next_from: next });
  const cols = Object.keys(
    rounds[0] ?? {
      round: 0,
      learner: null,
      actors: [],
      phases: null,
      evaluations: [],
    },
  );
  const cell = (v: unknown) =>
    '"' +
    String(
      v == null ? "" : typeof v === "object" ? JSON.stringify(v) : v,
    ).replaceAll('"', '""') +
    '"';
  const csv =
    [
      cols.join(","),
      ...rounds.map((r) =>
        cols.map((k) => cell((r as Record<string, unknown>)[k])).join(","),
      ),
    ].join("\r\n") + "\r\n";
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      ...(next === null ? {} : { "x-next-from": String(next) }),
    },
  });
}

export async function exportTasks(db: D1Database, q: URLSearchParams) {
  const since = Date.parse(
    q.get("since") ?? new Date(Date.now() - 86400_000).toISOString(),
  );
  if (!Number.isFinite(since)) return bad("invalid_since");
  const before = q.get("before"),
    id = q.get("before_id");
  if (
    Boolean(before) !== Boolean(id) ||
    (before && !Number.isFinite(Date.parse(before)))
  )
    return bad("invalid_cursor");
  const where = ["status<>'leased'", "completed_at>=?"],
    args: (number | string)[] = [new Date(since).toISOString()];
  for (const [k, col] of [
    ["run", "run_id"],
    ["kind", "task_kind"],
    ["node", "node_id"],
  ]) {
    const value = q.get(k);
    if (value) {
      where.push(col + "=?");
      args.push(value);
    }
  }
  if (before && id) {
    where.push("(completed_at,id)<(?,?)");
    args.push(before, id);
  }
  const { results } = await db
    .prepare(
      `SELECT id,run_id,node_id,task_kind,COALESCE(model_round,milestone) AS round,status,
    leased_at,completed_at,wait_reason,error_text,versions_json,timings_json FROM task_leases WHERE ${where.join(" AND ")}
    ORDER BY completed_at DESC,id DESC LIMIT 101`,
    )
    .bind(...args)
    .all();
  const more = results.length > 100;
  if (more) results.pop();
  const last = results.at(-1);
  return Response.json({
    tasks: results.map(({ versions_json, timings_json, ...row }) => ({
      ...row,
      versions: parse(versions_json),
      timings: timingFields(parse(timings_json)),
    })),
    next: more ? { before: last!.completed_at, before_id: last!.id } : null,
  });
}

const EVAL_PAGE = 20;
const parsed = (v: unknown) => {
  if (typeof v !== "string") return v ?? null;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

/**
 * 管理用：按轮次升序列出一条线的每次评测的完整记录（含复测、作废的），给管理 agent 查评测汇总和原始战绩。
 * 公开档案不再带这些。样局走公开的 /api/v1/runs/:id/games。每页最多 20 个轮次，下页从 next_from 继续。
 */
export async function exportEvaluations(db: D1Database, id: string, q: URLSearchParams) {
  const from = Number(q.get("from") ?? 0),
    to = Number(q.get("to") ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to) || to < from) return bad("invalid_evaluation_range");
  if (!(await db.prepare("SELECT 1 FROM training_runs WHERE id=?").bind(id).first()))
    return Response.json({ error: "run_not_found" }, { status: 404 });
  const picked = (
    await db
      .prepare("SELECT DISTINCT milestone FROM eval_results WHERE run_id=? AND milestone BETWEEN ? AND ? ORDER BY milestone LIMIT ?")
      .bind(id, from, to, EVAL_PAGE + 1)
      .all<{ milestone: number }>()
  ).results.map((r) => r.milestone);
  const next = picked.length > EVAL_PAGE ? picked.pop()! : null;
  const rows = picked.length
    ? (
        await db
          .prepare("SELECT * FROM eval_results WHERE run_id=? AND milestone BETWEEN ? AND ? ORDER BY milestone, attempt, id")
          .bind(id, picked[0], picked.at(-1)!)
          .all<Record<string, unknown>>()
      ).results
    : [];
  const slicedIds = rows.filter((r) => Number(r.slice_count ?? 0) > 0).map((r) => Number(r.id));
  const slicesByEval = new Map<number, Record<string, unknown>[]>();
  if (slicedIds.length) {
    const sliceRows = (
      await db
        .prepare(
          `SELECT evaluation_id, slice_index, opponent_milestone, pairs, status, node_id, report_key, wall_sec,
                  eval_telemetry, verify_telemetry, rejections, rejection_reason, completed_at
           FROM eval_slices
           WHERE evaluation_id IN (SELECT value FROM json_each(?1))
           ORDER BY evaluation_id, slice_index`,
        )
        .bind(JSON.stringify(slicedIds))
        .all<Record<string, unknown>>()
    ).results;
    for (const s of sliceRows) {
      const eid = Number(s.evaluation_id);
      const list = slicesByEval.get(eid) ?? [];
      list.push({
        slice_index: s.slice_index,
        opponent_milestone: s.opponent_milestone,
        pairs: s.pairs,
        status: s.status,
        node_id: s.node_id,
        report_key: s.report_key,
        wall_sec: s.wall_sec,
        eval_telemetry: parsed(s.eval_telemetry),
        verify_telemetry: parsed(s.verify_telemetry),
        rejections: s.rejections,
        rejection_reason: s.rejection_reason,
        completed_at: s.completed_at,
      });
      slicesByEval.set(eid, list);
    }
  }
  return Response.json({
    evaluations: rows.map(({ sample_games_json: _games, summary_json, matches_json, opponents_json, eval_telemetry, verify_telemetry, ...e }) => ({
      ...e,
      summary: parsed(summary_json),
      matches: parsed(matches_json),
      opponents: parsed(opponents_json),
      eval_telemetry: parsed(eval_telemetry),
      verify_telemetry: parsed(verify_telemetry),
      ...(slicesByEval.has(Number(e.id)) ? { slices: slicesByEval.get(Number(e.id)) } : {}),
    })),
    next_from: next,
  });
}
