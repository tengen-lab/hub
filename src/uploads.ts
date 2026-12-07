// 产物上传：训完再领链接，大小和指纹先报给 hub；交任务时只认这里登记过的文件；过期的定时清理。
import type { Identity } from "./auth";
import { issueBlobUpload } from "./storage";
import type { Env, WorkerRole } from "./types";

export type ArtifactKind = "shard" | "report" | "actor_model" | "resume" | "replay_chunk";

const MB = 1024 * 1024;
const KINDS: Record<ArtifactKind, { role: WorkerRole; maxBytes: number; dir: string; ext: string }> = {
  shard: { role: "actor", maxBytes: 256 * MB, dir: "shards", ext: "npz.zst" },
  report: { role: "evaluator", maxBytes: 20 * MB, dir: "evals", ext: "json" },
  actor_model: { role: "learner", maxBytes: 1024 * MB, dir: "models", ext: "pt.zst" },
  // 单次 PUT 的上限是 5 GiB
  resume: { role: "learner", maxBytes: 4096 * MB, dir: "checkpoints", ext: "pt.zst" },
  replay_chunk: { role: "learner", maxBytes: 1024 * MB, dir: "chunks", ext: "rc.zst" },
};
/** 按每次签发链接的声明大小计入账号过去 24 小时的额度。 */
const DAILY_BYTES = { contributor: 20 * 1024 * MB, learner: 500 * 1024 * MB };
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
  delta_base_key?: string | null;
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

export const DELTA_ANCHOR_INTERVAL = 16;

/**
 * 学习租约完成后的后续动作（延后发布的权重重领链接、发布）的资格，同延迟存档：训练线 epoch 未变、未归档、
 * 没有因校验暂停，会话为空或仍归该节点，节点未隔离，账号已批准、可学习、没有校验停用原因。
 */
export async function learnerFollowUpAllowed(db: D1Database, runId: string, epoch: number, nodeId: string) {
  return Boolean(await db.prepare(
    `SELECT 1 FROM training_runs r, worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id
     WHERE r.id = ?1 AND r.epoch = ?2 AND (r.session_node IS NULL OR r.session_node = ?3) AND r.status <> 'archived'
       AND r.verification_pause_reason IS NULL AND n.id = ?3 AND n.status <> 'quarantined'
       AND p.approval_status = 'approved' AND (p.role = 'admin' OR p.can_learn) AND p.verification_reason IS NULL`,
  ).bind(runId, epoch, nodeId).first());
}

export async function requestUpload(
  env: Env,
  origin: string,
  identity: Identity,
  leaseId: string,
  body: { node_id?: unknown; kind?: unknown; size_bytes?: unknown; sha256?: unknown; delta_base_sha256?: unknown },
): Promise<Response> {
  const nodeId = String(body.node_id ?? "");
  const lease = await env.DB.prepare(
    `SELECT id, run_id, role, model_round, milestone, status,
       COALESCE(task_kind, json_extract(payload_json, '$.kind')) AS task_kind,
       json_extract(payload_json, '$.upload_resume') AS upload_resume,
       json_extract(payload_json, '$.epoch') AS epoch,
       json_extract(payload_json, '$.publish.upload_id') AS publish_upload_id,
       json_extract(payload_json, '$.publish.epoch') AS publish_epoch
     FROM task_leases
     WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, nodeId, identity.id)
    .first<LeaseRef & { status: string; task_kind: string | null; upload_resume: number | null; epoch: number | null;
      publish_upload_id: string | null; publish_epoch: number | null }>();
  if (!lease) return fail(404, "lease_not_found");
  // 抽检任务只读已有分片和权重，不产出任何文件。
  if (lease.task_kind === "verify_shards") return fail(403, "upload_not_allowed_for_task");

  const kind = body.kind as ArtifactKind;
  // 延后发布的权重：完成后只为仍在等待发布的回执记录重签链接，不改上传状态，沿用原大小和摘要。
  if (lease.status === "completed" && kind === "actor_model" && lease.publish_upload_id !== null) {
    const run = await env.DB.prepare("SELECT epoch FROM training_runs WHERE id = ?").bind(lease.run_id).first<number>("epoch");
    if (run === null || run !== lease.publish_epoch) return fail(409, "stale_round");
    if (!await learnerFollowUpAllowed(env.DB, lease.run_id, run, nodeId)) return fail(409, "publish_not_allowed");
    const now = new Date().toISOString();
    let record: { object_key: string; size_bytes: number; sha256: string } | null;
    try {
      record = await env.DB.prepare(
        `UPDATE uploads SET last_grant_at = ?1, grant_times = json_insert(grant_times, '$[#]', ?2)
         WHERE id = ?3 AND EXISTS (SELECT 1 FROM pending_publish p WHERE p.upload_id = uploads.id)
         RETURNING object_key, size_bytes, sha256`,
      ).bind(now, Date.parse(now), lease.publish_upload_id).first();
    } catch (err) {
      if (String(err).includes("daily_upload_quota_exceeded")) return fail(429, "daily_upload_quota_exceeded");
      throw err;
    }
    if (!record) {
      // 没有待发布的记录可签：按实际情况答复，和 /publish 一致。
      const now = await env.DB.prepare("SELECT r.epoch, u.status FROM training_runs r, uploads u WHERE r.id = ? AND u.id = ?")
        .bind(lease.run_id, lease.publish_upload_id).first<{ epoch: number; status: string }>();
      return fail(409, now?.epoch === lease.publish_epoch && now.status === "committed" ? "already_published" : "stale_round");
    }
    return Response.json(await issueBlobUpload(env, origin, { key: record.object_key, size: record.size_bytes, sha256: record.sha256 }), { status: 201 });
  }
  if (lease.status !== "leased") {
    const delayedResume =
      (kind === "resume" || kind === "replay_chunk") &&
      lease.task_kind === "learn_round" &&
      lease.status === "completed" &&
      Boolean(lease.upload_resume);
    if (!delayedResume) return fail(409, `lease_not_active_${lease.status}`);
    if (lease.epoch === null || lease.model_round === null) return fail(409, "stale_resume_round");
    const allowed = await env.DB.prepare(
      `SELECT 1 AS ok
       FROM training_runs r, worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id
       WHERE r.id = ?1 AND r.epoch = ?2
         AND (r.session_node IS NULL OR r.session_node = ?3)
         AND r.status <> 'archived'
         AND r.verification_pause_reason IS NULL
         AND r.latest_resume_round < ?4
         AND EXISTS (
           SELECT 1 FROM uploads m
           WHERE m.run_id = r.id AND m.kind = 'actor_model' AND m.round = ?4
             AND m.status = 'committed' AND m.invalidated = 0 AND m.deleting = 0
         )
         AND n.id = ?3 AND n.status <> 'quarantined'
         AND p.approval_status = 'approved'
         AND (p.role = 'admin' OR p.can_learn)
         AND p.verification_reason IS NULL`,
    )
      .bind(lease.run_id, lease.epoch, nodeId, lease.model_round)
      .first<{ ok: number }>();
    if (!allowed) {
      return fail(409, "stale_resume_round");
    }
  }

  if (typeof kind !== "string" || !Object.hasOwn(KINDS, kind) || KINDS[kind].role !== lease.role || lease.task_kind === "verify_eval" ||
      ((kind === "resume" || kind === "replay_chunk") && !lease.upload_resume)) {
    return fail(400, "artifact_kind_not_expected");
  }
  const size = body.size_bytes;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return fail(400, "invalid_size_bytes");
  const { maxBytes, dir, ext } = KINDS[kind];
  if (size > maxBytes) return fail(413, "artifact_too_large", { max_bytes: maxBytes });
  const sha256 = String(body.sha256 ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) return fail(400, "invalid_sha256");

  let deltaBaseKey: string | null = null;
  if (body.delta_base_sha256 !== undefined && body.delta_base_sha256 !== null && body.delta_base_sha256 !== "") {
    if (
      kind !== "actor_model" ||
      lease.task_kind !== "learn_round" ||
      lease.milestone !== null ||
      Boolean(lease.upload_resume) ||
      (lease.model_round ?? 0) <= 1 ||
      (lease.model_round ?? 0) % DELTA_ANCHOR_INTERVAL === 0
    ) {
      return fail(400, "delta_not_allowed");
    }
    const baseSha = String(body.delta_base_sha256).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(baseSha)) return fail(400, "invalid_delta_base_sha256");
    const anchor = await env.DB.prepare(
      `SELECT r.latest_actor_anchor_key, r.latest_actor_anchor_sha256, r.latest_actor_anchor_round,
              u.status AS base_status, u.invalidated AS base_invalidated, u.deleting AS base_deleting, u.delta_base_key AS base_delta,
              (SELECT min_client_version FROM service_settings WHERE id = 1) AS minimum
       FROM training_runs r
       LEFT JOIN uploads u ON u.id = r.latest_actor_anchor_key
       WHERE r.id = ?`,
    )
      .bind(lease.run_id)
      .first<{
        latest_actor_anchor_key: string | null;
        latest_actor_anchor_sha256: string | null;
        latest_actor_anchor_round: number | null;
        base_status: string | null;
        base_invalidated: number | null;
        base_deleting: number | null;
        base_delta: string | null;
        minimum: number | null;
      }>();
    if ((anchor?.minimum ?? 0) < 11) {
      return fail(400, "delta_not_allowed");
    }
    if (
      !anchor?.latest_actor_anchor_key ||
      anchor.latest_actor_anchor_sha256 !== baseSha ||
      anchor.latest_actor_anchor_round === null ||
      (lease.model_round ?? 0) - anchor.latest_actor_anchor_round >= DELTA_ANCHOR_INTERVAL ||
      anchor.base_status !== "committed" ||
      anchor.base_invalidated !== 0 ||
      anchor.base_deleting !== 0 ||
      anchor.base_delta !== null
    ) {
      return fail(409, "delta_base_unavailable");
    }
    deltaBaseKey = anchor.latest_actor_anchor_key;
  }

  const now = new Date().toISOString();
  const db = env.DB;
  const learner = identity.profile.role === "admin" || identity.profile.can_learn === 1;
  const quota = learner ? DAILY_BYTES.learner : DAILY_BYTES.contributor;
  const round = lease.milestone ?? lease.model_round ?? 0;
  const key = `runs/${lease.run_id}/${dir}/r${round}_${lease.id}/${sha256}.${ext}`;
  let objectKey: string;
  try {
    // 登记文件和额度时，数据库同时检查租约、版本与配额，见 docs/d1-triggers.md。
    const batch: D1PreparedStatement[] = [
      db.prepare(`UPDATE uploads SET grant_times=(SELECT json_group_array(value) FROM json_each(grant_times) WHERE value>?1)
        WHERE user_id=?2 AND json_array_length(grant_times)>0 AND json_extract(grant_times,'$[0]')<=?1`)
        .bind(Date.parse(now)-ABANDONED_MS,identity.id),
    ];
    if (kind !== "replay_chunk") {
      batch.push(
        db.prepare("UPDATE uploads SET status = 'superseded' WHERE lease_id = ? AND kind = ? AND kind <> 'replay_chunk' AND sha256 <> ? AND status IN ('issued', 'committed') AND status = 'issued'")
          .bind(lease.id, kind, sha256),
      );
    }
    batch.push(
      db.prepare(
        `INSERT INTO uploads (id, lease_id, run_id, user_id, kind, round, sha256, size_bytes, created_at, grant_times, last_grant_at, delta_base_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?9, json_array(?10), ?9, ?11)
         ON CONFLICT (id) DO UPDATE SET status = 'issued', last_grant_at=excluded.last_grant_at, grant_times=json_insert(uploads.grant_times,'$[#]',?10)
         RETURNING object_key`,
      ).bind(key, lease.id, lease.run_id, identity.id, kind, round, sha256, size, now, Date.parse(now), deltaBaseKey),
    );
    const results = await db.batch<{ object_key: string }>(batch);
    objectKey = results[results.length - 1].results[0].object_key;
  } catch (err) {
    const message = String(err);
    if (message.includes("daily_upload_quota_exceeded")) return fail(429, "daily_upload_quota_exceeded", { quota_bytes: quota });
    if (message.includes("too_many_upload_versions")) return fail(429, "too_many_upload_versions");
    for (const conflict of ["conflicting_upload_size", "lease_not_active", "artifact_deleting"]) {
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
    `SELECT id, kind, object_key, sha256, size_bytes, delta_base_key FROM uploads WHERE lease_id = ? AND kind <> 'replay_chunk' AND status IN ('issued', 'committed') AND status = 'issued'`,
  )
    .bind(lease.id)
    .all<UploadRow>();
  const files = new Map(results.map((u) => [u.kind, u]));
  for (const kind of required) if (!files.has(kind)) return { error: { error: "missing_artifact", kind } };
  const checked = await Promise.all([...files.values()].map(async (u) => ({ u, head: await env.ARTIFACT_BUCKET.head(u.object_key) })));
  // 大小不符的对象都删掉，免得下次交单还读到；报错按登记顺序报第一个问题。
  const mismatched = checked.filter(({ u, head }) => head && head.size !== u.size_bytes).map(({ u }) => u.object_key);
  if (mismatched.length) await env.ARTIFACT_BUCKET.delete(mismatched);
  const failed = checked.find(({ u, head }) => !head || head.size !== u.size_bytes);
  if (failed) return { error: { error: failed.head ? "artifact_size_mismatch" : "missing_artifact", kind: failed.u.kind } };
  return {
    files,
    // commit_current_upload 会拒绝核对后被替换或进入清理的记录，见 docs/d1-triggers.md。
    commit: env.DB.prepare("UPDATE uploads SET status = 'committed', stored_bytes=size_bytes, observed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(results.map((r) => r.id))),
  };
}


export async function resolveReplayChunks(
  env: Env,
  lease: LeaseRef,
  rawShas: unknown,
): Promise<{ error: Record<string, unknown> } | { keys: string[]; newlyIssuedIds: string[] }> {
  if (rawShas === undefined || rawShas === null) return { keys: [], newlyIssuedIds: [] };
  if (!Array.isArray(rawShas) || rawShas.length > 64) {
    return { error: { error: "invalid_replay_chunks" } };
  }
  const shas: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawShas) {
    if (typeof raw !== "string") return { error: { error: "invalid_replay_chunks" } };
    const sha = raw.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha) || seen.has(sha)) {
      return { error: { error: "invalid_replay_chunks" } };
    }
    seen.add(sha);
    shas.push(sha);
  }
  if (!shas.length) return { keys: [], newlyIssuedIds: [] };

  const { results } = await env.DB.prepare(
    `SELECT id, lease_id, object_key, sha256, size_bytes, status
     FROM uploads
     WHERE run_id = ? AND kind = 'replay_chunk'
       AND status IN ('issued', 'committed')
       AND invalidated = 0 AND deleting = 0
       AND sha256 IN (SELECT value FROM json_each(?))
     ORDER BY CASE WHEN status = 'committed' THEN 0 ELSE 1 END, round DESC`,
  )
    .bind(lease.run_id, JSON.stringify(shas))
    .all<{
      id: string;
      lease_id: string;
      object_key: string;
      sha256: string;
      size_bytes: number;
      status: string;
    }>();

  const chosen = new Map<string, (typeof results)[number]>();
  for (const row of results) {
    if (row.status === "issued" && row.lease_id !== lease.id) continue;
    if (!chosen.has(row.sha256)) chosen.set(row.sha256, row);
  }

  const keys: string[] = [];
  const newlyIssuedIds: string[] = [];
  for (const sha of shas) {
    const row = chosen.get(sha);
    if (!row) return { error: { error: "missing_artifact", kind: "replay_chunk", sha256: sha } };
    if (row.status === "issued") {
      const head = await env.ARTIFACT_BUCKET.head(row.object_key);
      if (!head) return { error: { error: "missing_artifact", kind: "replay_chunk", sha256: sha } };
      if (head.size !== row.size_bytes) {
        await env.ARTIFACT_BUCKET.delete(row.object_key);
        return { error: { error: "artifact_size_mismatch", kind: "replay_chunk", sha256: sha } };
      }
      newlyIssuedIds.push(row.id);
    }
    keys.push(row.object_key);
  }
  return { keys, newlyIssuedIds };
}

export interface Deletion { id: string; object_key: string; bytes: number }

// Both manual and scheduled claims check the live references in storage_files in the marking statement.
export function claimUploads(db: D1Database, candidates: string, params: (string | number)[], allowUnrecoverable: boolean, operation: string) {
  return db.prepare(`WITH wanted(id) AS MATERIALIZED (${candidates})
    UPDATE uploads SET deleting=1,cleanup_id=? WHERE id IN (
      SELECT f.id FROM wanted w CROSS JOIN storage_files f ON f.id=w.id WHERE f.protection IS NULL AND (? OR NOT f.breaks_resume))
    RETURNING id,object_key,COALESCE(stored_bytes,0) AS bytes`).bind(...params,operation,Number(allowUnrecoverable));
}

export async function deleteMarkedUploads(env: Env, files: Deletion[]) {
  if (!files.length) return;
  await env.ARTIFACT_BUCKET.delete(files.map(f => f.object_key));
  await env.DB.prepare(`UPDATE uploads SET status='deleted',stored_bytes=NULL,deleting=0
    WHERE deleting=1 AND id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(files.map(f => f.id))).run();
}

export async function sweepArtifacts(env: Env, now=Date.now()): Promise<number> {
  const db=env.DB, before=(ms:number)=>new Date(now-ms).toISOString();
  // Latest and top-three retention changes only when an evaluation changes.
  const changed=await db.prepare("SELECT id FROM training_runs WHERE retention_dirty=1").all<{id:string}>();
  for(const {id} of changed.results) await db.batch([db.prepare(
    `WITH wanted(id) AS MATERIALIZED (
      SELECT checkpoint_key FROM (SELECT checkpoint_key FROM eval_results WHERE run_id=?1 AND attempt=1 ORDER BY milestone DESC LIMIT 1)
      UNION SELECT checkpoint_key FROM (SELECT checkpoint_key FROM eval_results WHERE run_id=?1 AND status='completed' AND fixed_score IS NOT NULL
                                        ORDER BY fixed_score DESC,milestone DESC LIMIT 3))
     UPDATE uploads SET keep_rank=id IN (SELECT id FROM wanted WHERE id IS NOT NULL)
     WHERE id IN (SELECT id FROM wanted UNION ALL SELECT id FROM uploads WHERE run_id=?1 AND keep_rank=1)`).bind(id),
    db.prepare("UPDATE training_runs SET retention_dirty=0 WHERE id=?").bind(id)]);
  let removed=0;
  for (;;) {
    const candidates=`WITH due(id) AS MATERIALIZED (
      SELECT id FROM uploads INDEXED BY abandoned_uploads WHERE status IN ('issued','superseded') AND last_grant_at<?1
      UNION ALL SELECT id FROM uploads INDEXED BY retired_uploads WHERE status='committed' AND retired_at IS NOT NULL
        AND keep_rank=0 AND keep_eighth=0 AND keep_eval=0 AND MAX(julianday(retired_at)+2.0/24,COALESCE(julianday(milestone_at)+30,0))<julianday(?3)
      UNION ALL SELECT s.object_key FROM training_runs r CROSS JOIN selfplay_shards s INDEXED BY recent_run_shards
        WHERE s.run_id=r.id AND s.created_at<?2 AND s.status<>'pending' AND s.settled_at<?2)
    SELECT u.id FROM due c CROSS JOIN uploads u ON u.id=c.id JOIN training_runs r ON r.id=u.run_id
      JOIN storage_files f ON f.id=u.id LEFT JOIN selfplay_shards s ON s.id=u.lease_id
      WHERE f.protection IS NULL AND NOT f.breaks_resume AND (u.status IN ('issued','superseded') OR
        (u.kind='shard' AND s.status IN ('consumed','quarantined') AND s.settled_at<?2) OR u.kind IN ('resume','replay_chunk') OR
        (u.kind='actor_model' AND (u.invalidated OR u.round<=r.current_round-r.max_model_lag_rounds-2) AND (u.milestone_at IS NULL OR r.retention_dirty=0))) LIMIT 500`;
    await claimUploads(db,candidates,[before(ABANDONED_MS),before(SHARD_KEEP_MS),new Date(now).toISOString()],false,"hourly").run();
    const files=(await db.prepare("SELECT id,object_key,COALESCE(stored_bytes,0) AS bytes FROM uploads WHERE deleting=1 LIMIT 500").all<Deletion>()).results;
    if (!files.length) return removed;
    await deleteMarkedUploads(env,files);
    removed+=files.length;
  }
}

// Keep shard decisions available for replay until an uploaded checkpoint covers their learning round.
export async function pruneTrainingHistory(db: D1Database, now: number) {
  const dayAgo = new Date(now - ABANDONED_MS).toISOString();
  const settledBefore = new Date(now - SHARD_KEEP_MS).toISOString();
  const statements = [
    // 发布回执所在的租约在发布或回退前保留（pending_publish，docs/learner-pipeline.md）。
    db.prepare(`DELETE FROM task_leases WHERE id IN (SELECT id FROM task_leases
      WHERE status<>'leased' AND completed_at<=? AND NOT EXISTS (SELECT 1 FROM pending_publish p WHERE p.lease_id = task_leases.id) LIMIT 500)`).bind(dayAgo),
    db.prepare(`DELETE FROM selfplay_shards WHERE id IN (
      SELECT s.id FROM training_runs r CROSS JOIN selfplay_shards s INDEXED BY recent_run_shards
      WHERE s.run_id=r.id AND s.created_at<=?1 AND s.status<>'pending' AND s.settled_at<=?1
        AND (s.status='quarantined' OR s.consumed_in_round<=r.latest_resume_round OR r.restore_blocked=1)
        AND NOT EXISTS (SELECT 1 FROM uploads u WHERE u.id=s.object_key AND u.status<>'deleted')
        AND NOT EXISTS (SELECT 1 FROM task_leases l, json_each(l.payload_json,'$.shards') j
          WHERE l.run_id=r.id AND l.role='learner' AND l.status='leased' AND j.value->>'$.shard_id'=s.id)
      LIMIT 500)`).bind(settledBefore),
    db.prepare(`DELETE FROM uploads WHERE id IN (SELECT id FROM uploads
      WHERE status='deleted' AND last_grant_at<=? LIMIT 500)`).bind(dayAgo),
  ];
  // Deletion also clears expired upload charges and preserves the last node contact (docs/d1-triggers.md).
  let batch;
  do {
    batch = await db.batch(statements);
  } while (batch.some(r => r.meta.changes >= 500));
}
