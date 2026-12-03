// 产物上传：训完再领链接，大小和指纹先报给 hub；交任务时只认这里登记过的文件；过期的定时清理。
import type { Identity } from "./auth";
import { issueBlobUpload } from "./storage";
import type { Env, WorkerRole } from "./types";

export type ArtifactKind = "shard" | "report" | "actor_model" | "resume" | "milestone" | "meta";

const MB = 1024 * 1024;
const KINDS: Record<ArtifactKind, { role: WorkerRole; maxBytes: number; dir: string; ext: string }> = {
  shard: { role: "actor", maxBytes: 256 * MB, dir: "shards", ext: "npz" },
  report: { role: "evaluator", maxBytes: 20 * MB, dir: "evals", ext: "json" },
  actor_model: { role: "learner", maxBytes: 1024 * MB, dir: "models", ext: "pt" },
  // 单次 PUT 的上限是 5 GiB
  resume: { role: "learner", maxBytes: 4096 * MB, dir: "checkpoints", ext: "pt.gz" },
  milestone: { role: "learner", maxBytes: 1024 * MB, dir: "milestones", ext: "pt" },
  meta: { role: "learner", maxBytes: 20 * MB, dir: "milestones", ext: "json" },
};
/** 每个账号 24 小时内最多能领多少上传额度。学习节点每轮要传完整存档，给得多。 */
const DAILY_BYTES = { contributor: 20 * 1024 * MB, learner: 400 * 1024 * MB };
export const MAX_ACTIVE_LEASES_PER_USER = 32;

const HOUR = 3600_000;
const ABANDONED_MS = 24 * HOUR;
const SHARD_KEEP_MS = 7 * 24 * HOUR;
/** 训练存档和对弈权重保留最近几轮；里程碑和评测报告长期保留。 */
const KEEP_ROUNDS = 3;

export interface UploadRow {
  id: string;
  kind: ArtifactKind;
  object_key: string;
  sha256: string;
  size_bytes: number;
}
export interface LeaseRef {
  id: string;
  run_id: string;
  role: WorkerRole;
  model_round: number | null;
  milestone: number | null;
}

const fail = (status: number, error: string, extra: Record<string, unknown> = {}) =>
  Response.json({ error, ...extra }, { status });

/** 学习任务只有到里程碑轮次才收里程碑权重。 */
const allowed = (kind: ArtifactKind, lease: LeaseRef) =>
  KINDS[kind].role === lease.role && ((kind !== "milestone" && kind !== "meta") || lease.milestone !== null);

export async function requestUpload(
  env: Env,
  origin: string,
  identity: Identity,
  leaseId: string,
  body: { node_id?: unknown; kind?: unknown; size_bytes?: unknown; sha256?: unknown },
): Promise<Response> {
  const lease = await env.DB.prepare(
    `SELECT id, run_id, role, model_round, milestone, status, json_extract(payload_json, '$.kind') AS task_kind FROM task_leases
     WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, String(body.node_id ?? ""), identity.id)
    .first<LeaseRef & { status: string; task_kind: string }>();
  if (!lease) return fail(404, "lease_not_found");
  if (lease.status !== "leased") return fail(409, `lease_not_active_${lease.status}`);

  const kind = body.kind as ArtifactKind;
  if (typeof kind !== "string" || !Object.hasOwn(KINDS, kind) || !allowed(kind, lease) || lease.task_kind === "verify_eval") {
    return fail(400, "artifact_kind_not_expected");
  }
  const size = body.size_bytes;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return fail(400, "invalid_size_bytes");
  const { maxBytes, dir, ext } = KINDS[kind];
  if (size > maxBytes) return fail(413, "artifact_too_large", { max_bytes: maxBytes });
  const sha256 = String(body.sha256 ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) return fail(400, "invalid_sha256");

  const now = Date.now();
  const used = await env.DB.prepare(
    `SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM uploads
     WHERE user_id = ? AND created_at > ? AND NOT (lease_id = ? AND kind = ?)`,
  )
    .bind(identity.id, new Date(now - 24 * HOUR).toISOString(), lease.id, kind)
    .first<{ bytes: number }>();
  const learner = identity.profile.role === "admin" || identity.profile.can_learn === 1;
  const quota = learner ? DAILY_BYTES.learner : DAILY_BYTES.contributor;
  if ((used?.bytes ?? 0) + size > quota) return fail(429, "daily_upload_quota_exceeded", { quota_bytes: quota });

  const round = lease.milestone ?? lease.model_round ?? 0;
  const key = `runs/${lease.run_id}/${dir}/r${round}_${lease.id}.${ext}`;
  const old = await env.DB.prepare(`SELECT sha256, size_bytes FROM uploads WHERE lease_id = ? AND kind = ?`)
    .bind(lease.id, kind)
    .first<{ sha256: string; size_bytes: number }>();
  // 链接只允许写入不存在的文件；内容变了就先删掉上一次传的
  if (old && (old.sha256 !== sha256 || old.size_bytes !== size)) {
    if (kind === "report") return fail(409, "report_already_registered");
    await env.ARTIFACT_BUCKET.delete(key);
  }
  const grant = await env.DB.prepare(
    `INSERT INTO uploads (id, lease_id, run_id, user_id, kind, round, object_key, sha256, size_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (lease_id, kind) DO UPDATE SET sha256 = excluded.sha256, size_bytes = excluded.size_bytes
       WHERE uploads.status = 'issued' AND (uploads.kind <> 'report' OR
         (uploads.sha256 = excluded.sha256 AND uploads.size_bytes = excluded.size_bytes))`,
  )
    .bind(
      `up_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      lease.id,
      lease.run_id,
      identity.id,
      kind,
      round,
      key,
      sha256,
      size,
      new Date(now).toISOString(),
    )
    .run();
  if (!grant.meta.changes) return fail(409, "artifact_already_registered");
  return Response.json(await issueBlobUpload(env, origin, { key, size, sha256 }), { status: 201 });
}

/**
 * 交任务时核对：必需的文件都要登记过、真的在桶里、大小一致。
 * 返回登记的文件，由调用方和其他更新放在同一个事务里标记为已提交。
 */
export async function checkUploads(
  env: Env,
  lease: LeaseRef,
  required: ArtifactKind[],
): Promise<{ error: Record<string, unknown> } | { files: Map<ArtifactKind, UploadRow>; commit: D1PreparedStatement }> {
  const { results } = await env.DB.prepare(
    `SELECT id, kind, object_key, sha256, size_bytes FROM uploads WHERE lease_id = ? AND status = 'issued'`,
  )
    .bind(lease.id)
    .all<UploadRow>();
  const files = new Map(results.map((u) => [u.kind, u]));
  for (const kind of required) if (!files.has(kind)) return { error: { error: "missing_artifact", kind } };
  for (const u of files.values()) {
    const head = await env.ARTIFACT_BUCKET.head(u.object_key);
    if (!head) return { error: { error: "missing_artifact", kind: u.kind } };
    if (head.size !== u.size_bytes) {
      await env.ARTIFACT_BUCKET.delete(u.object_key);
      return { error: { error: "artifact_size_mismatch", kind: u.kind } };
    }
  }
  return {
    files,
    commit: env.DB.prepare(`UPDATE uploads SET status = 'committed' WHERE lease_id = ? AND status = 'issued'`).bind(
      lease.id,
    ),
  };
}

/** 定时清理：没交成的文件、用过的棋谱、旧的存档和对弈权重。每次处理一批，剩下的下一小时继续。 */
export async function sweepArtifacts(env: Env, now = Date.now()): Promise<number> {
  const before = (ms: number) => new Date(now - ms).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.object_key FROM uploads u
     JOIN training_runs r ON r.id = u.run_id
     LEFT JOIN task_leases l ON l.id = u.lease_id
     LEFT JOIN selfplay_shards s ON s.object_key = u.object_key
     WHERE (u.status = 'issued' AND u.created_at < ?1 AND COALESCE(l.status, '') <> 'leased')
        OR (u.status = 'committed' AND u.kind = 'shard' AND u.created_at < ?2 AND s.status IN ('consumed', 'quarantined'))
        OR (u.status = 'committed' AND u.kind IN ('resume', 'actor_model') AND u.created_at < ?1
            AND u.round <= r.current_round - ?3
            AND (u.kind = 'resume' OR u.round < r.current_round - r.max_model_lag_rounds)
            AND u.object_key IS NOT r.latest_resume_key AND u.object_key IS NOT r.latest_actor_model_key)
     LIMIT 500`,
  )
    .bind(before(ABANDONED_MS), before(SHARD_KEEP_MS), KEEP_ROUNDS)
    .all<{ id: string; object_key: string }>();
  if (!results.length) return 0;
  await env.ARTIFACT_BUCKET.delete(results.map((u) => u.object_key));
  const mark = env.DB.prepare(`UPDATE uploads SET status = 'deleted' WHERE id = ?`);
  await env.DB.batch(results.map((u) => mark.bind(u.id)));
  return results.length;
}
