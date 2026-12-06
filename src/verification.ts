import type { Env } from "./types";
import type { UploadRow } from "./uploads";
import { normalizeMatches } from "./strength";
import { xiangqiEnding } from "./xiangqi";

const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
export const validReason = (v: unknown) => v === null || (typeof v === "string" && [...v].length <= 500);
const NODE_THRESHOLD = Math.log(1_000_000);
const ACCOUNT_THRESHOLD = Math.log(2_000_000);
type ReasonCode = "corrupt" | "stale" | "numeric" | "violation";
export function validEvidence(outcome: unknown, code: unknown, logE: unknown, evalTask: boolean) {
  if (!(logE === null || Number.isFinite(logE))) return false;
  if (outcome !== "rejected") return code == null;
  if (code === "corrupt" || (code === "stale" && !evalTask)) return logE === null;
  return code === "violation" || (code === "numeric" && Number.isFinite(logE));
}

export interface OfferedShard {
  shard_id: string;
  node_id: string;
  model_rounds: number[];
  rows_count: number;
  /** 学习节点只做 CPU 检查和根前向、审计树和 research 留给评测机的分片。 */
  audit?: "deferred";
}

interface Verdict {
  shard_id: string;
  outcome: "ingested" | "deferred" | "rejected";
  reason_code?: ReasonCode;
  games_skipped: number;
  reason: string | null;
  log_e: number | null;
  evals_verified: number;
  games_verified: number;
  outcomes: { model_round: number; rule: string; first_wins: number; draws: number; second_wins: number }[];
}

export function shardVerdicts(raw: unknown, offered: OfferedShard[], rules: string[]): Verdict[] | null {
  if (!Array.isArray(raw) || raw.length !== offered.length) return null;
  const ids = new Map(offered.map((s) => [s.shard_id, s]));
  const byId = new Map<string, Verdict>();
  for (const v of raw) {
    if (!object(v) || typeof v.shard_id !== "string" || !ids.has(v.shard_id) ||
        !["ingested", "deferred", "rejected"].includes(String(v.outcome)) ||
        !validReason(v.reason) || !validEvidence(v.outcome, v.reason_code, v.log_e, false) ||
        !(v.games_skipped === undefined && v.outcome !== "ingested" || count(v.games_skipped)) ||
        !count(v.evals_verified) || !count(v.games_verified)) return null;
    const shard = ids.get(v.shard_id)!;
    ids.delete(v.shard_id);
    if (!Array.isArray(v.outcomes)) return null;
    const strata = new Set<string>();
    let games = 0;
    for (const row of v.outcomes) {
      if (!object(row) || !count(row.model_round) || !shard.model_rounds.includes(row.model_round) ||
          typeof row.rule !== "string" || !rules.includes(row.rule) || !count(row.first_wins) || !count(row.draws) ||
          !count(row.second_wins)) return null;
      const key = JSON.stringify([row.model_round, row.rule]);
      if (strata.has(key)) return null;
      strata.add(key);
      games += row.first_wins + row.draws + row.second_wins;
    }
    if (games > v.games_verified) return null;
    byId.set(v.shard_id, v as unknown as Verdict);
  }
  return offered.map((s) => byId.get(s.shard_id)!);
}

export function assessEvidence(db: D1Database, node: string, run: string, source: string, code: unknown, logE: number | null) {
  if (code !== "violation" && logE === null) return [];
  const steps: D1PreparedStatement[] = [];
  if (logE !== null) {
    steps.push(db.prepare("UPDATE worker_nodes SET evidence = ? + MAX(0, evidence) WHERE id = ? AND verification_reason IS NULL")
      .bind(logE, node), db.prepare(
      `UPDATE user_profiles SET evidence = ? + MAX(0, evidence) WHERE user_id = (SELECT user_id FROM worker_nodes WHERE id = ?)
       AND role <> 'admin' AND verification_reason IS NULL`,
    ).bind(logE, node));
  }
  // 写入事件会触发总闸判断、暂停或停用级联，见 docs/d1-triggers.md。
  steps.push(db.prepare(
    `INSERT INTO verification_stop_events (run_id, node_id, unit, reason, created_at)
     SELECT ?1, n.id, u.unit, CASE WHEN ?2 THEN ?3 ELSE printf('%s。节点累积证据 %.9g，账号 %.9g', ?3, n.evidence, p.evidence) END,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id
       JOIN verification_units u ON u.node_id = n.id
     WHERE n.id = ?4 AND n.verification_reason IS NULL AND p.verification_reason IS NULL AND
       (?2 OR (p.role = 'admin' AND n.evidence >= ?5) OR (p.role <> 'admin' AND MAX(p.evidence, n.evidence) >= ?6))`,
  ).bind(run, Number(code === "violation"), source, node, NODE_THRESHOLD, ACCOUNT_THRESHOLD));
  return steps;
}

/**
 * 学习节点交单时落库分片结论。prior.credited 是已经计过功（局数、胜负）的分片；prior.audited 是已经记过统计证据
 * （audit_status 为 passed/rejected）的分片。两者不同：延后抽检的分片吸收时只计功，证据要等抽检或回退后同步审计时才记。
 * 吸收后的 audit_status：延后抽检的记 pending，同步审计的记 passed，拒收的记 rejected；deferred 结论保持原值。
 */
export function recordVerdicts(db: D1Database, verdicts: Verdict[], offered: OfferedShard[], round: number, runId: string,
  prior: { credited: Set<string>; audited: Set<string> }) {
  if (!verdicts.length) return [];
  const data = verdicts.map((v,i) => ({
    ...v, node_id: offered[i].node_id, credit: v.outcome === "ingested" && !prior.credited.has(v.shard_id),
    status: v.outcome === "ingested" ? "consumed" : v.outcome === "deferred" ? "pending" : "quarantined",
    audit: v.outcome === "rejected" ? "rejected" : v.outcome === "deferred" ? null : offered[i].audit === "deferred" ? "pending" : "passed",
  }));
  const json = JSON.stringify(data);
  // ingest_pending_shard rejects a concurrent quarantine and rolls back the entire round (docs/d1-triggers.md).
  const stmts = [db.prepare(`UPDATE selfplay_shards AS s SET status=v.value->>'$.status',
    consumed_in_round=CASE WHEN v.value->>'$.outcome'='ingested' THEN ?2 END,
    quarantine_reason=CASE WHEN v.value->>'$.status'='quarantined' THEN COALESCE(v.value->>'$.reason',v.value->>'$.outcome') END,
    settled_at=CASE WHEN v.value->>'$.status'<>'pending' THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') END,
    credited=MAX(s.credited,v.value->>'$.outcome'='ingested'),audit_status=COALESCE(v.value->>'$.audit',s.audit_status),verdict=v.value->>'$.outcome',verdict_reason=v.value->>'$.reason',
    reason_code=v.value->>'$.reason_code',games_skipped=COALESCE(v.value->>'$.games_skipped',0),log_e=v.value->>'$.log_e',
    evals_verified=v.value->>'$.evals_verified',games_verified=v.value->>'$.games_verified'
    FROM json_each(?1) v WHERE s.id=v.value->>'$.shard_id' AND (s.status='pending' OR v.value->>'$.outcome'='ingested')`).bind(json,round)];
  if (data.some(v => v.credit)) {
    stmts.push(db.prepare(`WITH totals AS (SELECT value->>'$.node_id' AS node,SUM(value->>'$.evals_verified') AS evals,
      SUM(value->>'$.games_verified') AS games FROM json_each(?) WHERE value->>'$.credit' GROUP BY node)
      UPDATE worker_nodes SET evals_contributed=evals_contributed+t.evals,games_contributed=games_contributed+t.games
      FROM totals t WHERE id=t.node`).bind(json),
    db.prepare(`WITH totals AS (SELECT s.user_id,SUM(v.value->>'$.evals_verified') AS evals,SUM(v.value->>'$.games_verified') AS games
      FROM json_each(?) v JOIN selfplay_shards s ON s.id=v.value->>'$.shard_id' WHERE v.value->>'$.credit' GROUP BY s.user_id)
      UPDATE user_profiles AS p SET evals_contributed=evals_contributed+t.evals,games_contributed=games_contributed+t.games
      FROM totals t WHERE p.user_id=t.user_id`).bind(json));
    if (data.some(v => v.credit && v.outcomes.length)) stmts.push(db.prepare(
      `INSERT INTO node_outcomes(run_id,node_id,model_round,rule,first_wins,draws,second_wins)
      SELECT ?1,v.value->>'$.node_id',o.value->>'$.model_round',o.value->>'$.rule',
        SUM(o.value->>'$.first_wins'),SUM(o.value->>'$.draws'),SUM(o.value->>'$.second_wins')
      FROM json_each(?2) v,json_each(v.value,'$.outcomes') o WHERE v.value->>'$.credit' GROUP BY 2,3,4
      ON CONFLICT(run_id,model_round,rule,node_id) DO UPDATE SET first_wins=first_wins+excluded.first_wins,
        draws=draws+excluded.draws,second_wins=second_wins+excluded.second_wins`).bind(runId,json));
  }
  // Apply evidence in shard order, after every accepted shard has been settled. A shard whose evidence was already
  // recorded (inline audit or a settled sidecar audit before a rollback) adds no log_e again; a violation still stops the node.
  // A shard ingested for a deferred audit records its evidence when the evaluator settles it (settleAudit).
  for (const v of data) if (v.outcome !== "deferred" && v.audit !== "pending") stmts.push(...assessEvidence(db,v.node_id,runId,
    `分片 ${v.shard_id}：${v.reason ?? "统计校验"}`,v.reason_code,prior.audited.has(v.shard_id) ? null : v.log_e));
  return stmts;
}

export interface EvalOpponent {
  milestone: number;
  sha256: string;
  object_key: string;
  pairs?: number;
}

export async function readEvalReport(env: Env, upload: UploadRow, game: string, milestone: number, requireGames: boolean,
  opponents: EvalOpponent[] = []) {
  const obj = await env.ARTIFACT_BUCKET.get(upload.object_key);
  if (!obj || obj.size !== upload.size_bytes) return { error: "评测报告大小不符" } as const;
  const bytes = await obj.arrayBuffer();
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  if (hash !== upload.sha256) return { error: "评测报告指纹不符" } as const;
  let report: unknown;
  try {
    report = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { error: "评测报告不是有效的 JSON" } as const;
  }
  if (!object(report)) return { error: "评测报告格式有误" } as const;
  const { games, sample_games: samples, ...summary } = report;
  const { games_played: played, win_rate: rate, elo_estimate: elo, wins, draws, losses } = summary;
  const internal = summary.internal_rows ?? [];
  const hasPairs = opponents.some(o => o.pairs !== undefined);
  const rules = game === "gomoku15_multirule" && (hasPairs ||
    (Array.isArray(internal) && internal.length === 3 * opponents.length)) ? ["freestyle", "standard", "renju"] : [null];
  const tiers = opponents.flatMap(opponent => rules.map(rule => ({ opponent, rule })));
  if (!Array.isArray(internal) || internal.length !== tiers.length || !internal.every((r, i) => {
    const { opponent, rule } = tiers[i];
    return object(r) && r.opponent_milestone === opponent.milestone && r.opponent_sha256 === opponent.sha256 &&
      (rule === null || r.rule_name === rule) &&
      r.weights === "raw" && count(r.our_evals) && r.our_evals > 0 && r.opponent_evals === r.our_evals &&
      count(r.pairs) && r.pairs > 0 && (opponent.pairs === undefined || r.pairs === opponent.pairs) &&
      r.games === 2 * r.pairs && count(r.wins) && count(r.draws) && count(r.losses) &&
      r.games === r.wins + r.draws + r.losses && r.score === (r.wins + r.draws / 2) / r.games;
  })) {
    return { error: "内战评测明细与任务或盘数不符" } as const;
  }
  const internalGames = internal.reduce<number>((n, row) => n + row.games, 0);
  if (summary.milestone !== milestone || summary.game !== game ||
      !count(played) || !count(wins) || !count(draws) || !count(losses) || wins + draws + losses !== played ||
      (rate !== null && typeof rate !== "number") ||
      (played === 0 ? game !== "xiangqi" || !hasPairs || internalGames === 0 || rate !== null ||
        summary.engine !== null || elo !== null || summary.ladder_version !== 3 :
        rate === null || !Number.isFinite(rate) || rate < 0 || rate > 1) ||
      !(elo === null || (typeof elo === "number" && Number.isFinite(elo))) ||
      !Array.isArray(samples) || samples.length > 6 || !samples.every((s: unknown) =>
        object(s) && ["game_id", "opponent", "rule", "result", "tengen_color"].every((k) => typeof s[k] === "string") &&
        Array.isArray(s.moves) && s.moves.every(count) && (s.moves_uci === undefined ||
        (Array.isArray(s.moves_uci) && s.moves_uci.every((m: unknown) => typeof m === "string")))) ||
      ((requireGames || internalGames || games !== undefined) && (!Array.isArray(games) || games.length !== played + internalGames))) {
    return { error: "评测报告字段与任务或盘数不符" } as const;
  }
  const gameRows = game === "xiangqi" ? "pikafish_rows" : game === "go9" ? "katago_rows" : "rapfi_rows";
  for (const key of ["rapfi_rows", "pikafish_rows", "katago_rows", "rows"]) {
    const rows = summary[key];
    if (rows === undefined && !(played === 0 && key === gameRows)) continue;
    if (!Array.isArray(rows) || !rows.every((r) => object(r) && count(r.games) &&
        count(r.wins) && count(r.draws) && count(r.losses) && r.games === r.wins + r.draws + r.losses &&
        (r.score === undefined || (typeof r.score === "number" && r.score >= 0 && r.score <= 1))) ||
        (played === 0 && rows.length > 0)) {
      return { error: "评测档位明细格式有误" } as const;
    }
  }
  const internalRecords = internalGames && Array.isArray(games) ? games.slice(played) : [];
  let offset = 0;
  for (const [i, row] of internal.entries()) {
    const batch = internalRecords.slice(offset, offset + row.games);
    offset += row.games;
    const rule = played === 0 ? "standard" : tiers[i].rule;
    let wins = 0, draws = 0, losses = 0;
    for (const g of batch) {
      if (!object(g) || typeof g.rule !== "string" || g.opponent !== `Checkpoint r${row.opponent_milestone}` ||
          (rule !== null && g.rule !== rule)) break;
      if (g.result === "win") wins++;
      else if (g.result === "draw") draws++;
      else if (g.result === "loss") losses++;
      else break;
    }
    if (wins !== row.wins || draws !== row.draws || losses !== row.losses) {
      return { error: "内战棋谱与对手或评测结果不符" } as const;
    }
  }
  const matches = normalizeMatches({ win_rate: rate, games_played: played, summary, sample_opponent: samples[0]?.opponent,
    internal_games: game === "gomoku15_multirule" ? internalRecords : undefined });
  // D1 limits a row to 2 MB. Full games belong only in the report object.
  const kept = game !== "xiangqi" ? samples : (samples as { result: string; tengen_color: string; moves: number[] }[]).map((s) => {
    const score = s.result === "win" ? 1 : s.result === "loss" ? 0 : 0.5;
    return { ...s, ending: xiangqiEnding(s.moves, s.tengen_color === "white" ? 1 - score : score) };
  });
  const json = [summary, kept, matches].map((v) => JSON.stringify(v));
  if (new TextEncoder().encode(json.join("")).length > 1_950_000) return { error: "评测摘要超过存储上限" } as const;
  return { played, totalGames: played + internalGames, rate, elo, summary, samples: kept, matches };
}
