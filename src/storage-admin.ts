import type { Identity } from "./auth";
import type { Env } from "./types";
import {
  claimUploads,
  deleteMarkedUploads,
  type Deletion,
} from "./uploads";

const DAY = 86400_000;
interface FilePlan {
  id: string;
  run_id: string | null;
  bytes: number;
  protection: string | null;
  breaks_resume: number;
}
const listedFiles = `WITH ids(id) AS (
  SELECT id FROM uploads WHERE kind='actor_model' AND status='committed' UNION ALL
  SELECT id FROM uploads WHERE kind='resume' AND status='committed' UNION ALL
  SELECT id FROM uploads WHERE kind='replay_chunk' AND status='committed' UNION ALL
  SELECT id FROM uploads INDEXED BY abandoned_uploads WHERE status IN ('issued','superseded') AND kind IN ('actor_model','resume','replay_chunk')
) SELECT f.id,f.run_id,f.kind,f.round,f.created_at,f.status,f.size_bytes,f.stored_bytes,f.protection,f.breaks_resume
  FROM ids CROSS JOIN storage_files f ON ids.id=f.id ORDER BY f.run_id,f.round DESC,f.kind`;

export async function getStorage(env: Env) {
  const db = env.DB;
  const [runs, totals, files, inventory, orphans, archives] = await db.batch<
    Record<string, unknown>
  >([
    db.prepare(
      "SELECT id,title,status,restore_blocked FROM training_runs ORDER BY created_at DESC",
    ),
    db.prepare(
      "SELECT run_id,kind,files,bytes FROM storage_totals WHERE files>0",
    ),
    db.prepare(listedFiles),
    db.prepare(
      "SELECT checked_at,orphan_files,orphan_bytes FROM storage_inventory WHERE id=1",
    ),
    db.prepare(
      "SELECT '@orphan/'||object_key AS id,object_key,size_bytes,uploaded_at,deleting FROM storage_orphans ORDER BY uploaded_at LIMIT 500",
    ),
    db.prepare(
      "SELECT COUNT(*) AS files, COALESCE(SUM(size_bytes), 0) AS bytes FROM ladder_archives",
    ),
  ]);
  const inventoryRow = inventory.results[0];
  const archiveRow = archives.results[0] ?? { files: 0, bytes: 0 };
  const archiveBytes = Number(archiveRow.bytes ?? 0);
  const archiveFiles = Number(archiveRow.files ?? 0);
  const bytes = totals.results.reduce(
    (s, t) => s + Number(t.bytes),
    Number(inventoryRow.orphan_bytes) + archiveBytes,
  );
  const count = totals.results.reduce(
    (s, t) => s + Number(t.files),
    Number(inventoryRow.orphan_files) + archiveFiles,
  );
  return {
    total_bytes: bytes,
    total_files: count,
    monthly_usd: Math.max(0, bytes / 1e9 - 10) * 0.015,
    ladder_archives: { files: archiveFiles, bytes: archiveBytes },
    runs: runs.results.map((r) => ({
      ...r,
      kinds: totals.results.filter((t) => t.run_id === r.id),
      files: files.results
        .filter((f) => f.run_id === r.id)
        .map((f) => ({ ...f, can_delete: f.protection === null })),
    })),
    inventory: inventoryRow,
    orphans: orphans.results,
  };
}

// 删除前重新查桶，文件可能在上次盘点后被替换。
async function inspectOrphans(env: Env, keys: string[], now: number) {
  const result = new Map<string, { bytes: number; reason: string | null }>();
  for (let i = 0; i < keys.length; i += 16) {
    await Promise.all(keys.slice(i, i + 16).map(async key => {
      const head = await env.ARTIFACT_BUCKET.head(key);
      const reason = !head ? "unknown_file" : head.uploaded.getTime() > now - DAY ? "orphan_too_new" : null;
      result.set(key, { bytes: head?.size ?? 0, reason });
    }));
  }
  return result;
}

function claimOrphans(db: D1Database, observed: {key:string;bytes:number}[], now: number, operation: string) {
  return db.prepare(`UPDATE storage_orphans AS o SET deleting=1,cleanup_id=?1,claimed_at=?4,
      size_bytes=(SELECT j.value->>'$.bytes' FROM json_each(?2) j WHERE j.value->>'$.key'=o.object_key)
    WHERE o.object_key IN (SELECT value->>'$.key' FROM json_each(?2)) AND (o.deleting=0 OR o.claimed_at<=?3)
      AND o.uploaded_at<=?3 AND NOT EXISTS(SELECT 1 FROM uploads u WHERE u.id=o.object_key AND u.status<>'deleted')
      AND NOT EXISTS(SELECT 1 FROM ladder_archives a WHERE a.object_key=o.object_key)
    RETURNING '@orphan/'||object_key AS id,object_key,size_bytes AS bytes`)
    .bind(operation,JSON.stringify(observed),new Date(now-DAY).toISOString(),new Date(now).toISOString());
}

async function deleteConfirmedOrphans(env: Env, orphans: Deletion[], operation: string) {
  if (!orphans.length) return;
  const keys = orphans.map(o => o.object_key);
  const selected = JSON.stringify(keys);
  try {
    await env.ARTIFACT_BUCKET.delete(keys);
  } catch (err) {
    await env.DB.prepare(`UPDATE storage_orphans SET deleting=0,cleanup_id=NULL,claimed_at=NULL
      WHERE object_key IN (SELECT value FROM json_each(?)) AND cleanup_id=?`).bind(selected, operation).run();
    throw err;
  }
  await env.DB.prepare(`DELETE FROM storage_orphans WHERE object_key IN (SELECT value FROM json_each(?))
    AND cleanup_id=?`).bind(selected, operation).run();
}

export async function cleanupStorage(
  env: Env,
  admin: Identity,
  body: {
    file_ids?: unknown;
    dry_run?: unknown;
    allow_unrecoverable?: unknown;
    allow_unregistered?: unknown;
  },
) {
  if (
    !Array.isArray(body.file_ids) ||
    !body.file_ids.length ||
    body.file_ids.length > 500 ||
    !body.file_ids.every((v) => typeof v === "string" && v.length > 0) ||
    typeof body.dry_run !== "boolean" ||
    (body.allow_unrecoverable !== undefined &&
      typeof body.allow_unrecoverable !== "boolean") ||
    (body.allow_unregistered !== undefined && typeof body.allow_unregistered !== "boolean")
  ) {
    return Response.json({ error: "invalid_cleanup_request" }, { status: 400 });
  }
  const ids = [...new Set<string>(body.file_ids)],
    selected = JSON.stringify(ids),
    now = Date.now();
  const orphanKeys = ids
    .filter((v) => v.startsWith("@orphan/"))
    .map((v) => v.slice(8));
  const confirmed = await inspectOrphans(env, orphanKeys, now);
  const oldObjects = [...confirmed]
    .filter(([, o]) => !o.reason)
    .map(([key, o]) => ({ key, bytes: o.bytes }));
  const plan = env.DB.prepare(
    `WITH wanted AS (SELECT value AS id FROM json_each(?))
    SELECT w.id,f.run_id,COALESCE(f.stored_bytes,o.size_bytes,0) AS bytes,COALESCE(f.breaks_resume,0) AS breaks_resume,
      CASE WHEN f.id IS NOT NULL THEN f.protection WHEN o.object_key IS NULL THEN 'unknown_file' WHEN o.deleting AND o.claimed_at>?2 THEN 'deleting'
       WHEN o.uploaded_at>?2 THEN 'orphan_too_new' WHEN EXISTS(SELECT 1 FROM uploads u WHERE u.id=o.object_key AND u.status<>'deleted')
       OR EXISTS(SELECT 1 FROM ladder_archives a WHERE a.object_key=o.object_key) THEN 'registered' END AS protection
    FROM wanted w LEFT JOIN storage_files f ON f.id=w.id LEFT JOIN storage_orphans o ON w.id LIKE '@orphan/%' AND o.object_key=substr(w.id,9)`,
  ).bind(selected, new Date(now - DAY).toISOString());
  let rows: FilePlan[];
  if (body.dry_run) rows = (await plan.all<FilePlan>()).results;
  else {
    const op = crypto.randomUUID();
    const [snapshot, files, orphans] = await env.DB.batch<FilePlan & Deletion>([
      plan,
      claimUploads(
        env.DB,
        "SELECT value FROM json_each(?)",
        [selected],
        body.allow_unrecoverable === true,
        op,
      ),
      claimOrphans(env.DB, body.allow_unregistered === true ? oldObjects : [], now, op),
      env.DB.prepare(
        `WITH claimed(id,bytes,critical) AS (
        SELECT f.id,COALESCE(f.stored_bytes,0),f.breaks_resume FROM uploads u JOIN storage_files f ON u.id=f.id
          WHERE u.id IN (SELECT value FROM json_each(?1)) AND u.cleanup_id=?2
        UNION ALL SELECT '@orphan/'||object_key,size_bytes,0 FROM storage_orphans WHERE object_key IN (SELECT value FROM json_each(?3)) AND cleanup_id=?2
      ) INSERT INTO audit_log(actor_user_id,actor_key_id,actor_key_name,action,target_type,target_id,detail_json,created_at)
        SELECT ?4,?5,?6,'admin.storage.cleanup','storage',?2,json_object('requested',json(?1),'file_ids',json_group_array(id),
          'bytes',COALESCE(SUM(bytes),0),'allow_unrecoverable',json(?7),'allow_unregistered',json(?9),'unrecoverable_files',json_group_array(id) FILTER(WHERE critical)),?8 FROM claimed`,
      ).bind(
        selected,
        op,
        JSON.stringify(orphanKeys),
        admin.id,
        admin.keyId ?? null,
        admin.keyName ?? null,
        JSON.stringify(body.allow_unrecoverable === true),
        new Date(now).toISOString(),
        JSON.stringify(body.allow_unregistered === true),
      ),
    ]);
    rows = snapshot.results;
    const accepted = new Set(
      [...files.results, ...orphans.results].map((f) => f.id),
    );
    for (const row of rows) {
      if (accepted.has(row.id) || row.protection) continue;
      if (row.id.startsWith("@orphan/") && !body.allow_unregistered) row.protection = "unregistered_confirmation_required";
      else row.protection = row.breaks_resume ? "confirmation_required" : "unavailable";
    }
    await Promise.all([deleteMarkedUploads(env, files.results), deleteConfirmedOrphans(env, orphans.results, op)]);
  }
  for (const row of rows) {
    const seen = row.id.startsWith("@orphan/")
      ? confirmed.get(row.id.slice(8))
      : undefined;
    if (seen) {
      row.bytes = seen.bytes;
      if (seen.reason) row.protection = seen.reason;
    }
  }
  const chosen = rows.filter((r) => r.protection === null);
  return Response.json({
    dry_run: body.dry_run,
    count: chosen.length,
    bytes: chosen.reduce((s, r) => s + r.bytes, 0),
    file_ids: chosen.map((r) => r.id),
    rejected: rows
      .filter((r) => r.protection !== null)
      .map((r) => ({ id: r.id, reason: r.protection })),
    makes_unrecoverable: rows.some(
      (r) =>
        r.breaks_resume &&
        (r.protection === null || r.protection === "confirmation_required"),
    ),
    unregistered_files: chosen.filter((r) => r.id.startsWith("@orphan/")).map((r) => r.id),
    unrecoverable_files: rows
      .filter((r) => r.breaks_resume)
      .map((r) => ({ id: r.id, run_id: r.run_id })),
  });
}

// Walk matching key ranges. Confirmed objects cost no D1 writes when their size and presence agree.
export async function reconcileStorage(
  env: Env,
  now = Date.now(),
  start = true,
) {
  const state = await env.DB.prepare(
    "SELECT checked_at,scan_started_at,cursor,after_key FROM storage_inventory WHERE id=1",
  ).first<{
    checked_at: string | null;
    scan_started_at: string | null;
    cursor: string | null;
    after_key: string | null;
  }>();
  const today = new Date(now).toISOString();
  if (
    !state!.scan_started_at &&
    (!start || state!.checked_at?.slice(0, 10) === today.slice(0, 10))
  )
    return;
  const started = state!.scan_started_at ?? today;
  let cursor = state!.cursor ?? undefined,
    previous = state!.after_key;
  // A large daily inventory can resume on the next hourly invocation.
  for (let n = 0; n < 12; n++) {
    const page = await env.ARTIFACT_BUCKET.list({ cursor, limit: 1000 });
    const objects = page.objects.map((o) => ({
      key: o.key,
      bytes: o.size,
      uploaded: o.uploaded.toISOString(),
    }));
    const high = page.truncated ? objects.at(-1)!.key : null,
      json = JSON.stringify(objects);
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE uploads SET stored_bytes=j.value->>'$.bytes',observed_at=?2 FROM json_each(?1) j
        WHERE uploads.id=j.value->>'$.key' AND uploads.status<>'deleted' AND uploads.deleting=0 AND uploads.stored_bytes IS NOT j.value->>'$.bytes'
          AND COALESCE(uploads.observed_at,'')<?2`,
      ).bind(json, started),
      env.DB.prepare(
        `UPDATE uploads SET stored_bytes=NULL,observed_at=?1 WHERE id>?2 AND (?3 IS NULL OR id<=?3) AND stored_bytes IS NOT NULL
        AND deleting=0 AND COALESCE(observed_at,'')<?1 AND id NOT IN (SELECT value->>'$.key' FROM json_each(?4))`,
      ).bind(started, previous ?? "", high, json),
      env.DB.prepare(
        `INSERT INTO storage_orphans(object_key,size_bytes,uploaded_at)
        SELECT j.value->>'$.key',j.value->>'$.bytes',j.value->>'$.uploaded' FROM json_each(?1) j
        WHERE NOT EXISTS(SELECT 1 FROM uploads u WHERE u.id=j.value->>'$.key' AND u.status<>'deleted')
          AND NOT EXISTS(SELECT 1 FROM ladder_archives a WHERE a.object_key=j.value->>'$.key')
        ON CONFLICT(object_key) DO UPDATE SET size_bytes=excluded.size_bytes,uploaded_at=excluded.uploaded_at,
          deleting=0,cleanup_id=NULL,claimed_at=NULL
        WHERE (storage_orphans.deleting=0 AND (size_bytes<>excluded.size_bytes OR uploaded_at<>excluded.uploaded_at))
          OR (storage_orphans.deleting=1 AND claimed_at<=?2)`,
      ).bind(json, new Date(now - DAY).toISOString()),
      env.DB.prepare(
        `DELETE FROM storage_orphans WHERE object_key>?1 AND (?2 IS NULL OR object_key<=?2) AND (deleting=0 OR claimed_at<=?4)
        AND (object_key NOT IN (SELECT value->>'$.key' FROM json_each(?3)) OR EXISTS
          (SELECT 1 FROM uploads u WHERE u.id=storage_orphans.object_key AND u.status<>'deleted')
          OR EXISTS(SELECT 1 FROM ladder_archives a WHERE a.object_key=storage_orphans.object_key))`,
      ).bind(previous ?? "", high, json, new Date(now - DAY).toISOString()),
    ]);
    previous = high;
    cursor = page.truncated ? page.cursor : undefined;
    await env.DB.prepare(
      "UPDATE storage_inventory SET checked_at=CASE WHEN ?1 IS NULL THEN ?2 ELSE checked_at END,scan_started_at=?3,cursor=?1,after_key=?4 WHERE id=1",
    )
      .bind(cursor ?? null, today, cursor ? started : null, previous)
      .run();
    if (!cursor) return;
  }
}
