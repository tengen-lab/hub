// 旁路抽检：受信生产者的分片先由学习节点吸收（只做 CPU 检查和根前向），审计树和 research 交给评测机事后补做。
import { onlineSince } from "./timing";
import type { TrainingRunRow, VerificationMode } from "./types";
import { assessEvidence, type OfferedShard } from "./verification";

/** 积压超过任一上限就退回学习节点同步审计，让文件保护和抽检延迟都有上界。 */
const MAX_PENDING_AUDITS = 64;
const MAX_AUDIT_AGE_MS = 60 * 60_000;
/** 不足整批的零散抽检最多延后这么久，避免为 1~2 份新分片打断对弈或饿死长评测，积满整批或超时后抢先清。 */
export const AUDIT_DEFER_MS = 15 * 60_000;
/** 一次抽检租约最多带几份分片。 */
export const AUDIT_BATCH_SHARDS = 8;

/** 分片格式即分片 meta_json.schema_version。不上报格式的对弈机写的就是它，不声明可读格式的节点也只能读它。 */
export const LEGACY_SHARD_FORMAT = 3;

/**
 * 节点能读的分片格式：capabilities.shard_formats 里的正整数，没有声明或全都无效时只能读旧格式。
 * 注册时按它规范化后入库，所以库里的 shard_formats 要么缺省、要么是合法的非空数组，SQL 直接读（nodeFormatsSql）和这里结果一致。
 */
export function readableShardFormats(capabilities: Record<string, unknown>): number[] {
  const declared = capabilities.shard_formats;
  const formats = Array.isArray(declared) ? declared.filter((f): f is number => Number.isSafeInteger(f) && f > 0) : [];
  return formats.length ? formats : [LEGACY_SHARD_FORMAT];
}

/** SQL：节点能力 JSON（caps 表达式）里的可读格式数组；部署前登记、没有这一项的节点只能读旧格式。 */
export const nodeFormatsSql = (caps: string) => `COALESCE(${caps}->'$.shard_formats','[${LEGACY_SHARD_FORMAT}]')`;

/**
 * 可读性的唯一定义（SQL，分片表别名 s）：分片格式在读取方的可读格式（JSON 数组表达式）里。
 * 学习选片、预取、抽检选片、延后抽检的判断和对弈供给的计数都用它，不在别处另写。
 */
export const readableSql = (formats: string) => `s.shard_format IN (SELECT value FROM json_each(${formats}))`;

export interface AuditCandidate {
  id: string;
  node_id: string | null;
  credited: number;
  check_level: string;
  producer_role?: string | null;
}

/**
 * 这条线现在能否把抽检延后。能的话返回 candidates 里可以延后的分片：至少有一台生产者以外、能读这份分片格式的在线评测机；
 * 积压超限时返回 null。评测机要求：账号可评测、节点未停用且未被管理员禁做评测、新版客户端、带 Python、支持这个棋种，
 * 最近一次领任务时没有把这条线排除在外，也没有占着学习会话（学习节点忙着训练时轮不到抽检）。
 */
export async function auditDeferral(db: D1Database, run: TrainingRunRow, nowMs: number, minVersion: number,
  candidates: AuditCandidate[]): Promise<Set<string> | null> {
  const row = await db.prepare(
    `SELECT (SELECT COUNT(*) FROM selfplay_shards WHERE run_id=?1 AND audit_status='pending') AS backlog,
       (SELECT MIN(created_at) FROM selfplay_shards WHERE run_id=?1 AND audit_status='pending') AS oldest,
       (SELECT json_group_array(s.id) FROM selfplay_shards s WHERE s.id IN (SELECT value FROM json_each(?5)) AND EXISTS (
        SELECT 1 FROM eligible_evaluators e JOIN worker_nodes n ON n.id=e.id
        WHERE e.id IS NOT s.node_id AND ${readableSql(nodeFormatsSql("e.capabilities_json"))} AND e.last_seen_at>=?2 AND COALESCE(e.capabilities_json->>'$.client_version',0)>=?3
          AND NOT EXISTS (SELECT 1 FROM training_runs t WHERE t.session_node=e.id)
          AND json_type(e.capabilities_json,'$.python_available')='true'
          AND (COALESCE(json_array_length(e.capabilities_json,'$.supported_games'),0)=0
            OR ?4 IN (SELECT value FROM json_each(e.capabilities_json,'$.supported_games')))
          AND (n.admin_roles_json IS NULL OR 'evaluator' IN (SELECT value FROM json_each(n.admin_roles_json)))
          AND (n.dispatch_json IS NULL OR ('evaluator' IN (SELECT value FROM json_each(n.dispatch_json,'$.roles'))
            AND COALESCE(n.dispatch_json->>'$.run_id',?1)=?1 AND COALESCE(n.dispatch_json->>'$.driver','pytorch')='pytorch'
            AND ?1 NOT IN (SELECT value FROM json_each(COALESCE(n.dispatch_json->'$.exclude_runs','[]')))
            AND (COALESCE(json_array_length(n.dispatch_json,'$.games'),0)=0 OR ?4 IN (SELECT value FROM json_each(n.dispatch_json,'$.games'))))))
       ) AS auditable`,
  ).bind(run.id, onlineSince(nowMs), minVersion, run.game, JSON.stringify(candidates.map((s) => s.id)))
    .first<{ backlog: number; oldest: string | null; auditable: string }>();
  if (!row || row.backlog >= MAX_PENDING_AUDITS || (row.oldest !== null && nowMs - Date.parse(row.oldest) >= MAX_AUDIT_AGE_MS)) return null;
  return new Set(JSON.parse(row.auditable) as string[]);
}

/**
 * 只延后管理员节点、未被对比标记、第一次计功的分片，而且要有生产者以外的评测机能审它。
 * 回退后重新吸收的分片已经计过功，证据也只在第一次计入，照旧在学习节点上同步审计。
 */
export const isVerificationExempt = (mode: VerificationMode, role: string | null | undefined) =>
  mode === "off" || (mode === "external" && role === "admin");

export const trustedShard = (s: AuditCandidate) => s.credited === 0 && s.producer_role === "admin" && s.check_level === "normal";
export function deferrable(s: AuditCandidate, auditable: Set<string> | null) {
  return auditable !== null && trustedShard(s) && auditable.has(s.id);
}

/**
 * 站点最低客户端版本达到这个值后，免检生产者的对弈租约才要求写入根输出（分片格式 4）。只是上线开关：
 * 读取安全靠分片格式和节点声明的可读格式配对；开关只避免在能读格式 4 的学习节点上线前产出没人能读的分片。
 */
export const ROOT_OUTPUTS_MIN_CLIENT_VERSION = 17;

/** 带对弈机根输出（成员 root_outputs）的分片格式。 */
export const ROOT_OUTPUTS_SHARD_FORMAT = 4;


/**
 * 等抽检、没有被别的抽检租约拿走、也不是这台机器（普通账号：这个账号）自己产出、且这台机器能读其格式（?6，JSON 数组）的分片。
 * 分片文件或所用权重（连同 delta 锚点）失效时，claim_artifact_deletion 和 rollback_training 在写入当刻清掉 audit_status，这里只认标记。
 */
export function auditBatchSql(columns: string) {
  return `SELECT ${columns} FROM selfplay_shards s
     LEFT JOIN node_comparison_flags f ON f.run_id = s.run_id AND f.node_id = s.node_id
     WHERE s.run_id = ?1 AND s.audit_status = 'pending' AND s.status = 'consumed'
       AND s.node_id IS NOT ?2 AND (?3 OR s.user_id <> ?4)
       AND ${readableSql("?6")}
       AND s.id NOT IN (SELECT j.value->>'$.shard_id' FROM task_leases l, json_each(l.payload_json, '$.shards') j
         WHERE l.run_id = ?1 AND l.task_kind = 'verify_shards' AND l.status = 'leased' AND l.expires_at > ?5)
     ORDER BY s.created_at, s.id LIMIT ${AUDIT_BATCH_SHARDS}`;
}

type AuditVerdict = {
  shard_id: string;
  outcome: "ingested" | "rejected" | "deferred";
  reason_code?: string;
  reason: string | null;
  log_e: number | null;
};

/**
 * 抽检结果落库。分片在学习时已经计过功，这里不再计功，只更新抽检状态与 log_e，并把证据记到生产节点。
 * 未通过的分片改为隔离，回退时就不会被重新吸收。stillPending 是交单时仍在等抽检的分片；
 * 回退会同时取消抽检租约，所以批量写入时这些分片仍在等抽检。
 */
export function settleAudit(db: D1Database, runId: string, verdicts: AuditVerdict[], offered: OfferedShard[], stillPending: Set<string>) {
  const live = verdicts.map((v, i) => ({ ...v, node_id: offered[i].node_id })).filter((v) => stillPending.has(v.shard_id));
  if (!live.length) return [];
  const json = JSON.stringify(live);
  return [
    // 通过的分片不改 status：ingest_pending_shard 只允许从待吸收改成已吸收。
    db.prepare(`UPDATE selfplay_shards AS s SET audit_status = 'passed', log_e = v.value->>'$.log_e'
      FROM json_each(?1) v WHERE s.id = v.value->>'$.shard_id' AND v.value->>'$.outcome' = 'ingested'
        AND s.status = 'consumed' AND s.audit_status = 'pending'`).bind(json),
    db.prepare(`UPDATE selfplay_shards AS s SET status = 'quarantined', audit_status = 'rejected', verdict = 'rejected',
        reason_code = v.value->>'$.reason_code', verdict_reason = v.value->>'$.reason',
        quarantine_reason = COALESCE(v.value->>'$.reason', '抽检未通过'), log_e = v.value->>'$.log_e'
      FROM json_each(?1) v WHERE s.id = v.value->>'$.shard_id' AND v.value->>'$.outcome' = 'rejected'
        AND s.status = 'consumed' AND s.audit_status = 'pending'`).bind(json),
    // 按分片顺序记证据，和学习节点同步审计时一样。
    ...live.flatMap((v) => assessEvidence(db, v.node_id, runId, `分片 ${v.shard_id} 抽检：${v.reason ?? "统计校验"}`,
      v.outcome === "ingested" ? null : v.reason_code, v.log_e)),
  ];
}
