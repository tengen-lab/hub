import type { Env } from "./types";
import type { UploadRow } from "./uploads";
import { normalizeMatches } from "./strength";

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

export function recordVerdicts(db: D1Database, verdicts: Verdict[], offered: OfferedShard[], round: number, runId: string, credited: Set<string>) {
  const stmts: D1PreparedStatement[] = [];
  const evidence: D1PreparedStatement[] = [];
  for (const [i, v] of verdicts.entries()) {
    const node = offered[i].node_id;
    const ingested = v.outcome === "ingested";
    const status = ingested ? "consumed" : v.outcome === "deferred" ? "pending" : "quarantined";
    // 分片触发器复核吸收资格并同步清理计时，见 docs/d1-triggers.md。
    stmts.push(db.prepare(
      `UPDATE selfplay_shards SET status = ?, consumed_in_round = ?, quarantine_reason = ?,
         credited = MAX(credited, ?), verdict = ?, verdict_reason = ?, reason_code = ?, games_skipped = ?, log_e = ?, evals_verified = ?, games_verified = ?
       WHERE id = ? AND (status = 'pending' OR ? = 'consumed')`,
    ).bind(status, ingested ? round : null, status === "quarantined" ? v.reason ?? v.outcome : null,
      Number(ingested), v.outcome, v.reason, v.reason_code ?? null, v.games_skipped ?? 0, v.log_e, v.evals_verified, v.games_verified, v.shard_id, status));
    if (ingested && !credited.has(v.shard_id)) {
      stmts.push(db.prepare(
        `UPDATE worker_nodes SET evals_contributed = evals_contributed + ?, games_contributed = games_contributed + ?
         WHERE id = ?`,
      ).bind(v.evals_verified, v.games_verified, node), db.prepare(
        `UPDATE user_profiles SET evals_contributed = evals_contributed + ?, games_contributed = games_contributed + ?
         WHERE user_id = (SELECT user_id FROM selfplay_shards WHERE id = ?)`,
      ).bind(v.evals_verified, v.games_verified, v.shard_id));
      if (v.outcomes.length) stmts.push(db.prepare(
        `INSERT INTO node_outcomes (run_id, node_id, model_round, rule, first_wins, draws, second_wins)
         SELECT ?1, ?2, value->>'$.model_round', value->>'$.rule', value->>'$.first_wins', value->>'$.draws', value->>'$.second_wins'
         FROM json_each(?3) WHERE true ON CONFLICT(run_id, model_round, rule, node_id) DO UPDATE SET
           first_wins = first_wins + excluded.first_wins, draws = draws + excluded.draws, second_wins = second_wins + excluded.second_wins`,
      ).bind(runId, node, JSON.stringify(v.outcomes)));
    }
    if (v.outcome !== "deferred") {
      // Replaying a shard after rollback must not count its statistical evidence twice.
      const logE = credited.has(v.shard_id) ? null : v.log_e;
      evidence.push(...assessEvidence(db, node, runId, `分片 ${v.shard_id}：${v.reason ?? "统计校验"}`, v.reason_code, logE));
    }
  }
  // All shards included in this checkpoint are consumed before quarantining the remaining backlog.
  return [...stmts, ...evidence];
}

export async function readEvalReport(env: Env, upload: UploadRow, game: string, milestone: number, requireGames: boolean) {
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
  if (summary.milestone !== milestone || summary.game !== game ||
      !count(played) || played === 0 || !count(wins) || !count(draws) || !count(losses) ||
      wins + draws + losses !== played || typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1 ||
      !(elo === null || (typeof elo === "number" && Number.isFinite(elo))) ||
      !Array.isArray(samples) || samples.length > 6 || !samples.every((s: unknown) =>
        object(s) && ["game_id", "opponent", "rule", "result", "tengen_color"].every((k) => typeof s[k] === "string") &&
        Array.isArray(s.moves) && s.moves.every(count) && (s.moves_uci === undefined ||
        (Array.isArray(s.moves_uci) && s.moves_uci.every((m: unknown) => typeof m === "string")))) ||
      ((requireGames || games !== undefined) && (!Array.isArray(games) || games.length !== played))) {
    return { error: "评测报告字段与任务或盘数不符" } as const;
  }
  for (const key of ["rapfi_rows", "pikafish_rows", "katago_rows", "rows"]) {
    const rows = summary[key];
    if (rows === undefined) continue;
    if (!Array.isArray(rows) || !rows.every((r) => object(r) && count(r.games) &&
        count(r.wins) && count(r.draws) && count(r.losses) && r.games === r.wins + r.draws + r.losses &&
        (r.score === undefined || (typeof r.score === "number" && r.score >= 0 && r.score <= 1)))) {
      return { error: "评测档位明细格式有误" } as const;
    }
  }
  const matches = normalizeMatches({ win_rate: rate, games_played: played, summary, sample_opponent: samples[0]?.opponent });
  // D1 limits a row to 2 MB. Full games belong only in the report object.
  const json = [summary, samples, matches].map((v) => JSON.stringify(v));
  if (new TextEncoder().encode(json.join("")).length > 1_950_000) return { error: "评测摘要超过存储上限" } as const;
  return { played, rate, elo, summary, samples, matches };
}
