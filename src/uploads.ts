// 产物上传：训完再领链接，大小和指纹先报给 hub；交任务时只认这里登记过的文件；过期的定时清理。
import type { Identity } from "./auth";
import { issueBlobUpload } from "./storage";
import type { Env, WorkerRole } from "./types";

export type ArtifactKind = "shard" | "report" | "actor_model" | "resume";

const MB = 1024 * 1024;
const KINDS: Record<ArtifactKind, { role: WorkerRole; maxBytes: number; dir: string; ext: string }> = {
  shard: { role: "actor", maxBytes: 256 * MB, dir: "shards", ext: "npz.zst" },
  report: { role: "evaluator", maxBytes: 20 * MB, dir: "evals", ext: "json" },
  actor_model: { role: "learner", maxBytes: 1024 * MB, dir: "models", ext: "pt.zst" },
  // 单次 PUT 的上限是 5 GiB
  resume: { role: "learner", maxBytes: 4096 * MB, dir: "checkpoints", ext: "pt.zst" },
};
/** 按每次签发链接的声明大小计入账号过去 24 小时的额度。 */
const DAILY_BYTES = { contributor: 20 * 1024 * MB, learner: 100 * 1024 * MB };
export const MAX_ACTIVE_LEASES_PER_USER = 1024;

const HOUR = 3600_000;
const ABANDONED_MS = 24 * HOUR;
const SHARD_KEEP_MS = 3 * 24 * HOUR;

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

export async function requestUpload(
  env: Env,
  origin: string,
  identity: Identity,
  leaseId: string,
  body: { node_id?: unknown; kind?: unknown; size_bytes?: unknown; sha256?: unknown },
): Promise<Response> {
  const lease = await env.DB.prepare(
    `SELECT id, run_id, role, model_round, milestone, status, json_extract(payload_json, '$.kind') AS task_kind, json_extract(payload_json, '$.upload_resume') AS upload_resume FROM task_leases
     WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, String(body.node_id ?? ""), identity.id)
    .first<LeaseRef & { status: string; task_kind: string; upload_resume: number | null }>();
  if (!lease) return fail(404, "lease_not_found");
  if (lease.status !== "leased") return fail(409, `lease_not_active_${lease.status}`);

  const kind = body.kind as ArtifactKind;
  if (typeof kind !== "string" || !Object.hasOwn(KINDS, kind) || KINDS[kind].role !== lease.role || lease.task_kind === "verify_eval" ||
      (kind === "resume" && !lease.upload_resume)) {
    return fail(400, "artifact_kind_not_expected");
  }
  const size = body.size_bytes;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return fail(400, "invalid_size_bytes");
  const { maxBytes, dir, ext } = KINDS[kind];
  if (size > maxBytes) return fail(413, "artifact_too_large", { max_bytes: maxBytes });
  const sha256 = String(body.sha256 ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) return fail(400, "invalid_sha256");

  const now = new Date().toISOString();
  const db = env.DB;
  const learner = identity.profile.role === "admin" || identity.profile.can_learn === 1;
  const quota = learner ? DAILY_BYTES.learner : DAILY_BYTES.contributor;
  const round = lease.milestone ?? lease.model_round ?? 0;
  const key = `runs/${lease.run_id}/${dir}/r${round}_${lease.id}/${sha256}.${ext}`;
  let objectKey: string;
  try {
    // 登记文件和额度时，数据库同时检查租约、版本与配额，见 docs/d1-triggers.md。
    const [, , registered] = await db.batch<{ object_key: string }>([
      db.prepare(`UPDATE uploads SET grant_times=(SELECT json_group_array(value) FROM json_each(grant_times) WHERE value>?1)
        WHERE user_id=?2 AND json_array_length(grant_times)>0 AND json_extract(grant_times,'$[0]')<=?1`)
        .bind(Date.parse(now)-ABANDONED_MS,identity.id),
      db.prepare("UPDATE uploads SET status = 'superseded' WHERE lease_id = ? AND kind = ? AND sha256 <> ? AND status = 'issued'")
        .bind(lease.id, kind, sha256),
      db.prepare(
        `INSERT INTO uploads (id, lease_id, run_id, user_id, kind, round, sha256, size_bytes, created_at, grant_times, last_grant_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?9, json_array(?10), ?9)
         ON CONFLICT (id) DO UPDATE SET status = 'issued', last_grant_at=excluded.last_grant_at, grant_times=json_insert(uploads.grant_times,'$[#]',?10)
         RETURNING object_key`,
      ).bind(key, lease.id, lease.run_id, identity.id, kind, round, sha256, size, now, Date.parse(now)),
    ]);
    objectKey = registered.results[0].object_key;
  } catch (err) {
    const message = String(err);
    if (message.includes("daily_upload_quota_exceeded")) return fail(429, "daily_upload_quota_exceeded", { quota_bytes: quota });
    if (message.includes("too_many_upload_versions")) return fail(429, "too_many_upload_versions");
    for (const conflict of ["conflicting_upload_size", "lease_not_active"]) {
      if (message.includes(conflict)) return fail(409, conflict);
    }
    throw err;
  }
  return Response.json(await issueBlobUpload(env, origin, { key: objectKey, size, sha256 }), { status: 201 });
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
    // commit_current_upload 会拒绝核对后被替换或进入清理的记录，见 docs/d1-triggers.md。
    commit: env.DB.prepare("UPDATE uploads SET status = 'committed' WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(results.map((r) => r.id))),
  };
}

/** Claim objects in D1 before removing them from R2. A retry finishes any interrupted deletion. */
export async function sweepArtifacts(env: Env, now = Date.now()): Promise<number> {
  const before = (ms: number) => new Date(now - ms).toISOString();
  let removed = 0;
  for (;;) {
    const { results } = await env.DB.prepare(
      `WITH candidates(id) AS MATERIALIZED (
        SELECT id FROM uploads INDEXED BY pending_deletions WHERE deleting=1 UNION ALL SELECT id FROM uploads INDEXED BY abandoned_uploads WHERE status IN ('issued','superseded') AND last_grant_at<?1
        UNION ALL SELECT id FROM uploads INDEXED BY retired_uploads WHERE status='committed' AND retired_at IS NOT NULL AND retired_at<?3
        UNION ALL SELECT id FROM uploads INDEXED BY live_shard_uploads WHERE status='committed' AND kind='shard' AND created_at<?2
      ), milestones AS (
        SELECT e.run_id, e.milestone, e.checkpoint_key, e.created_at,
          row_number() OVER (PARTITION BY e.run_id ORDER BY e.milestone) AS ordinal,
          max(e.milestone) OVER (PARTITION BY e.run_id) AS latest
        FROM eval_results e WHERE e.attempt = 1
      ), rated AS (
        SELECT e.run_id, e.milestone, row_number() OVER (PARTITION BY e.run_id ORDER BY
          avg(m.value->>'$.score') DESC, e.milestone DESC) AS rank
        FROM eval_results e, json_each(e.matches_json) m WHERE e.status = 'completed' AND m.value->>'$.kind' = 'external'
        GROUP BY e.run_id, e.milestone
      ), keep_milestones AS (
        SELECT m.checkpoint_key FROM milestones m LEFT JOIN rated t ON t.run_id = m.run_id AND t.milestone = m.milestone
        WHERE m.created_at >= ?4 OR m.ordinal % 8 = 0 OR m.milestone = m.latest OR t.rank <= 3
        UNION ALL SELECT checkpoint_key FROM eval_results WHERE status IN ('pending', 'running', 'awaiting_verification', 'verifying', 'disputed')
      )
      UPDATE uploads SET deleting = 1 WHERE id IN (
        SELECT u.id FROM candidates c CROSS JOIN uploads u ON u.id=c.id JOIN training_runs r ON r.id = u.run_id
        LEFT JOIN task_leases l ON l.id = u.lease_id LEFT JOIN selfplay_shards s ON s.id = u.lease_id
        WHERE u.status <> 'deleted' AND (u.deleting = 1 OR
          (u.status IN ('issued','superseded') AND u.last_grant_at < ?1 AND COALESCE(l.status, '') <> 'leased') OR
          (u.status = 'committed' AND (
            (u.kind = 'shard' AND s.settled_at < ?2 AND (s.status = 'quarantined' OR
               (s.status = 'consumed' AND s.consumed_in_round <= r.latest_resume_round))
               AND NOT EXISTS (SELECT 1 FROM task_leases t, json_each(t.payload_json, '$.shards') j
                 WHERE t.run_id = r.id AND t.status = 'leased' AND j.value->>'$.shard_id' = s.id))
            OR (u.kind = 'resume' AND u.retired_at < ?3 AND u.object_key IS NOT r.latest_resume_key
               AND NOT EXISTS (SELECT 1 FROM task_leases t WHERE t.run_id = r.id AND t.status = 'leased'
                 AND json_extract(t.payload_json, '$.resume_download.sha256') = u.sha256))
            OR (u.kind = 'actor_model' AND u.retired_at < ?3 AND u.object_key IS NOT r.latest_actor_model_key
               AND (u.invalidated OR (u.round <= r.current_round - r.max_model_lag_rounds - 2 AND u.round <> r.latest_resume_round))
               AND NOT EXISTS (SELECT 1 FROM keep_milestones k WHERE k.checkpoint_key = u.object_key)
               AND (u.invalidated OR NOT EXISTS (
                 SELECT 1 FROM selfplay_shards sh, json_each(sh.model_rounds) m WHERE sh.run_id = r.id
                   AND (sh.status = 'pending' OR (sh.status = 'consumed' AND sh.consumed_in_round > r.latest_resume_round))
                   AND m.value = u.round))
               AND NOT EXISTS (SELECT 1 FROM task_leases t WHERE t.run_id = r.id AND t.status = 'leased' AND
                 (json_extract(t.payload_json, '$.model_download.sha256') = u.sha256 OR EXISTS
                   (SELECT 1 FROM json_each(t.payload_json, '$.verify_models') m WHERE m.value->>'$.sha256' = u.sha256))))
          ))) LIMIT 500
      ) RETURNING id, object_key`,
    ).bind(before(ABANDONED_MS), before(SHARD_KEEP_MS), before(2 * HOUR), before(30 * 24 * HOUR))
      .all<{ id: string; object_key: string }>();
    if (!results.length) return removed;
    const ids = JSON.stringify(results.map((u) => u.id));
    await env.DB.prepare(
      `UPDATE eval_results SET checkpoint_key = NULL WHERE checkpoint_key IN
       (SELECT object_key FROM uploads WHERE id IN (SELECT value FROM json_each(?)))`,
    ).bind(ids).run();
    await env.ARTIFACT_BUCKET.delete(results.map((u) => u.object_key));
    await env.DB.prepare("UPDATE uploads SET status = 'deleted', deleting = 0 WHERE id IN (SELECT value FROM json_each(?))")
      .bind(ids).run();
    removed += results.length;
  }
}
