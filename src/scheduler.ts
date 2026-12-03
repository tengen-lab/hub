import { compareEvaluations, scheduleRepeat } from "./eval-comparisons";
import type { Identity } from "./auth";
import { writeAudit } from "./audit";
import { GAME_CATALOG } from "./games";
import { issueBlobDownloadUrl } from "./storage";
import { readEvalReport, recordVerdicts, shardVerdicts, stopNode, validReason, type OfferedShard } from "./verification";
import type { Env, TrainingRunRow, WorkerRole } from "./types";
import { type ArtifactKind, checkUploads, type LeaseRef, type UploadRow, MAX_ACTIVE_LEASES_PER_USER } from "./uploads";

const LEASE_TTL_SEC = 1800;
const HEARTBEAT_INTERVAL_SEC = 15;

/** target_rounds 为 0 表示一直训，直到管理员暂停或归档。 */
const hasMoreRounds = (run: TrainingRunRow) => run.target_rounds === 0 || run.current_round < run.target_rounds;

/** 随机落子的试跑客户端只给 mini 规格的流程验证线，免得把随机棋谱交进正式训练。 */
const SMOKE_DRIVER = "rust_rollout";
const SMOKE_ARM = "mini";

export async function sweepExpiredLeases(db: D1Database): Promise<void> {
  const nowIso = new Date().toISOString();
  const staleNodeIso = new Date(Date.now() - 180_000).toISOString();
  await db.batch([
    db
      .prepare(
        `UPDATE task_leases
         SET status = 'expired', completed_at = ?
         WHERE status = 'leased' AND expires_at < ?`,
      )
      .bind(nowIso, nowIso),
    db
      .prepare(
        `UPDATE eval_results
         SET status = 'pending', node_id = NULL, user_id = NULL
         WHERE status = 'running'
           AND NOT EXISTS (
             SELECT 1 FROM task_leases l
             WHERE l.evaluation_id = eval_results.id
               AND l.role = 'evaluator'
               AND l.status = 'leased'
           )`,
      ),
    db.prepare(
      `UPDATE eval_results SET status = 'awaiting_verification' WHERE status = 'verifying'
         AND NOT EXISTS (SELECT 1 FROM task_leases l WHERE l.evaluation_id = eval_results.id AND l.role = 'learner' AND l.status = 'leased'
           AND json_extract(l.payload_json, '$.kind') = 'verify_eval')`,
    ),
    db
      .prepare(
        `UPDATE worker_nodes
         SET status = 'offline', current_run_id = NULL, current_role = NULL
         WHERE status IN ('online', 'idle') AND last_seen_at < ?`,
      )
      .bind(staleNodeIso),
  ]);
}

export async function registerNode(
  env: Env,
  identity: Identity,
  body: {
    node_name: string;
    machine_fingerprint: string;
    roles: WorkerRole[];
    capabilities: Record<string, unknown>;
  },
) {
  const now = new Date().toISOString();
  const minimum = (await env.DB.prepare("SELECT min_client_version FROM service_settings WHERE id = 1").first<number>("min_client_version"))!;
  const version = body.capabilities?.client_version;
  if ((Number.isSafeInteger(version) ? Number(version) : 0) < minimum) return { error: "client_outdated", min_client_version: minimum };
  const existing = await env.DB.prepare(
    `SELECT id, status FROM worker_nodes WHERE user_id = ? AND machine_fingerprint = ?`,
  )
    .bind(identity.id, body.machine_fingerprint)
    .first<{ id: string; status: string }>();

  const gpuName =
    typeof body.capabilities?.gpu_name === "string"
      ? body.capabilities.gpu_name
      : null;
  let nodeId = existing?.id;

  if (existing) {
    await env.DB.prepare(
      `UPDATE worker_nodes
       SET node_name = ?, roles_json = ?, capabilities_json = ?, gpu_name = ?, status = CASE WHEN status = 'quarantined' THEN status ELSE 'online' END, last_seen_at = ?
       WHERE id = ?`,
    )
      .bind(
        body.node_name,
        JSON.stringify(body.roles),
        JSON.stringify(body.capabilities ?? {}),
        gpuName,
        now,
        existing.id,
      )
      .run();
  } else {
    nodeId = `node_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await env.DB.prepare(
      `INSERT INTO worker_nodes (
         id, user_id, node_name, machine_fingerprint, roles_json,
         capabilities_json, gpu_name, status, last_seen_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'online', ?, ?)`,
    )
      .bind(
        nodeId,
        identity.id,
        body.node_name,
        body.machine_fingerprint,
        JSON.stringify(body.roles),
        JSON.stringify(body.capabilities ?? {}),
        gpuName,
        now,
        now,
      )
      .run();
    await writeAudit(env.DB, identity, "node.register", "worker_node", nodeId, {
      node_name: body.node_name,
      gpu_name: gpuName,
    });
  }

  return {
    node_id: nodeId!,
    owner_user_id: identity.id,
    owner_name: identity.name,
    approval_status: identity.profile.approval_status,
    can_learn: identity.profile.can_learn === 1 || identity.profile.role === "admin",
    can_evaluate: identity.profile.can_evaluate === 1 || identity.profile.role === "admin",
    allowed_roles: identity.allowedRoles,
  };
}

function toRunSummary(run: TrainingRunRow) {
  return {
    id: run.id,
    title: run.title,
    game: run.game,
    arm: run.arm,
    seed: run.seed,
    status: run.status,
    current_round: run.current_round,
    target_rounds: run.target_rounds,
    evals_per_round: run.evals_per_round,
    evals_per_shard: run.evals_per_shard,
    shards_per_round: run.shards_per_round,
    milestone_interval: run.milestone_interval,
    max_model_lag_rounds: run.max_model_lag_rounds,
    max_pending_shards: run.max_pending_shards,
    total_evals: run.total_evals,
    total_games: run.total_games,
    total_rows: run.total_rows,
  };
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const val = JSON.parse(raw);
    return val && typeof val === "object" ? (val as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function leaseNextTask(
  env: Env,
  origin: string,
  identity: Identity,
  body: {
    node_id: string;
    roles: WorkerRole[];
    games: string[];
    run_id?: string | null;
    driver?: string;
  },
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (identity.profile.approval_status !== "approved") {
    return {
      status: 403,
      body: {
        error: "account_not_approved",
        message: "Account has not been approved by an administrator yet.",
      },
    };
  }

  const node = await env.DB.prepare(
    `SELECT id, status, capabilities_json, (SELECT min_client_version FROM service_settings WHERE id = 1) AS minimum FROM worker_nodes WHERE id = ? AND user_id = ?`,
  )
    .bind(body.node_id, identity.id)
    .first<{ id: string; status: string; capabilities_json: string; minimum: number }>();
  if (!node) {
    return {
      status: 404,
      body: { error: "unknown_node", message: "Worker node not found for this account." },
    };
  }
  const capabilities = safeJsonParse(node.capabilities_json);
  const version = capabilities.client_version;
  if ((Number.isSafeInteger(version) ? Number(version) : 0) < node.minimum) {
    return { status: 426, body: { error: "client_outdated", min_client_version: node.minimum } };
  }
  if (node.status === "quarantined") {
    return {
      status: 403,
      body: { error: "node_quarantined", message: "This node is currently quarantined." },
    };
  }

  if (identity.profile.role !== "admin" && await env.DB.prepare(
    "SELECT 1 FROM worker_nodes WHERE user_id = ? AND verification_reason IS NOT NULL LIMIT 1",
  ).bind(identity.id).first()) {
    return { status: 403, body: { error: "account_nodes_quarantined" } };
  }

  const allowedSet = new Set(identity.allowedRoles);
  for (const r of body.roles) {
    if (!allowedSet.has(r)) {
      return {
        status: 403,
        body: {
          error: "forbidden_role",
          message: `Role '${r}' is not allowed for this account/token (allowed: ${identity.allowedRoles.join(", ")})`,
        },
      };
    }
  }

  await sweepExpiredLeases(env.DB);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + LEASE_TTL_SEC * 1000).toISOString();

  await env.DB.prepare(
    `UPDATE worker_nodes SET status = 'online', last_seen_at = ? WHERE id = ? AND status <> 'quarantined'`,
  )
    .bind(nowIso, node.id)
    .run();

  const busy = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM task_leases WHERE user_id = ? AND status = 'leased'`,
  )
    .bind(identity.id)
    .first<{ cnt: number }>();
  if ((busy?.cnt ?? 0) >= MAX_ACTIVE_LEASES_PER_USER) {
    return { status: 200, body: { lease: null, retry_after_sec: 30, reason: "too_many_active_leases" } };
  }

  const { results: runs } = await env.DB.prepare(
    `SELECT * FROM training_runs
     WHERE status = 'active'
        OR (status = 'completed' AND EXISTS (
          SELECT 1 FROM eval_results e WHERE e.run_id = training_runs.id AND e.status IN ('pending', 'awaiting_verification')
        ))
     ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, priority DESC, created_at ASC`,
  ).all<TrainingRunRow>();

  const wantedGames = new Set(body.games.filter(Boolean));
  const wantedRoles = new Set(body.roles);
  const smoke = body.driver === SMOKE_DRIVER;
  const driver = smoke ? SMOKE_DRIVER : "pytorch";
  const engines = capabilities.external_engines;
  // 评测要和外部引擎对局，只派给装了对应引擎的节点
  const canEvaluate = (run: TrainingRunRow) => {
    const need = GAME_CATALOG.find((g) => g.game_id === run.game)?.external_engine;
    return smoke || !need || (Array.isArray(engines) && engines.includes(need));
  };

  for (const run of runs) {
    if (body.run_id && run.id !== body.run_id) continue;
    if (wantedGames.size > 0 && !wantedGames.has(run.game)) continue;
    if (smoke && run.arm !== SMOKE_ARM) continue;
    if (run.worker_driver && run.worker_driver !== driver) continue;
    const overrides = safeJsonParse(run.config_overrides_json);

    const grant = async (payload: Record<string, unknown>, role: WorkerRole, modelRound: number | null,
      milestone: number | null, evalId: number | null = null) => {
      const leaseId = `lease_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
      const kind = payload.kind;
      const evalState = kind === "verify_eval" ? "awaiting_verification" : kind === "eval_milestone" ? "pending" : null;
      const db = env.DB;
      const stmts = [db.prepare(
        `INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, model_round, milestone,
            payload_json, leased_at, heartbeat_at, expires_at, evaluation_id, driver)
         SELECT ?1, r.id, n.id, p.user_id, ?2, 'leased', ?3, ?4, ?5, ?6, ?6, ?7, ?13, ?10
         FROM training_runs r, worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id
         WHERE r.id = ?8 AND n.id = ?9 AND n.status <> 'quarantined' AND p.approval_status = 'approved'
           AND (p.role = 'admin' OR NOT EXISTS (SELECT 1 FROM worker_nodes b WHERE b.user_id = p.user_id AND b.verification_reason IS NOT NULL))
           AND (p.role = 'admin' OR ?2 = 'actor' OR (?2 = 'learner' AND p.can_learn) OR (?2 = 'evaluator' AND p.can_evaluate))
           AND (r.worker_driver IS NULL OR r.worker_driver = ?10)
           AND (r.status = 'active' OR (r.status = 'completed' AND ?11 IS NOT NULL))
           AND (?11 IS NULL OR EXISTS (SELECT 1 FROM eval_results e WHERE e.id = ?13 AND e.status = ?11
             AND (?12 <> 'verify_eval' OR EXISTS (SELECT 1 FROM uploads u WHERE u.object_key = e.report_key
               AND u.sha256 = json_extract(?5, '$.report_download.sha256') AND u.status = 'committed'))))
           AND (?12 <> 'learn_round' OR (r.current_round = ?3 - 1 AND NOT EXISTS
             (SELECT 1 FROM task_leases l WHERE l.run_id = r.id AND l.role = 'learner' AND l.status = 'leased'
               AND json_extract(l.payload_json, '$.kind') = 'learn_round')))`,
      ).bind(leaseId, role, modelRound, milestone, JSON.stringify(payload), nowIso, expiresIso, run.id,
        node.id, driver, evalState, kind, evalId), db.prepare(
        `UPDATE worker_nodes SET status = 'online', current_run_id = ?, current_role = ?, last_seen_at = ?
         WHERE id = ? AND EXISTS (SELECT 1 FROM task_leases WHERE id = ?)`,
      ).bind(run.id, role, nowIso, node.id, leaseId)];
      if (evalState) {
        stmts.push(db.prepare(
          `UPDATE eval_results SET status = ?1, node_id = CASE WHEN ?1 = 'running' THEN ?2 ELSE node_id END,
             user_id = CASE WHEN ?1 = 'running' THEN ?3 ELSE user_id END
           WHERE id = ?4 AND EXISTS (SELECT 1 FROM task_leases WHERE id = ?5)`,
        ).bind(kind === "verify_eval" ? "verifying" : "running", node.id, identity.id, evalId, leaseId));
      }
      const [result] = await db.batch(stmts);
      return result.meta.changes ? { status: 200, body: { lease: { lease_id: leaseId, run_id: run.id,
        expires_at: expiresIso, heartbeat_interval_sec: HEARTBEAT_INTERVAL_SEC, payload }, retry_after_sec: 5, reason: null } } : null;
    };

    for (const verify of [true, false]) {
      if (verify ? !wantedRoles.has("learner") : !(wantedRoles.has("evaluator") && canEvaluate(run))) continue;
      const e = await env.DB.prepare(
        `SELECT e.*, u.size_bytes AS report_size, u.sha256 AS report_sha256 FROM eval_results e
         LEFT JOIN uploads u ON e.report_key = u.object_key
         WHERE e.run_id = ?1 AND e.status = ?2 AND (?3 OR e.attempt = 1 OR NOT EXISTS (
           SELECT 1 FROM eval_results original WHERE original.run_id = e.run_id AND original.milestone = e.milestone
           AND original.attempt = 1 AND original.node_id = ?4))
         ORDER BY e.milestone, e.attempt LIMIT 1`,
      ).bind(run.id, verify ? "awaiting_verification" : "pending", Number(verify), node.id).first<{
        id: number;
        milestone: number; checkpoint_key: string; checkpoint_sha256: string; checkpoint_size: number;
        meta_key: string | null; meta_sha256: string | null; meta_size: number | null;
        report_key: string; report_size: number; report_sha256: string;
      }>();
      if (!e) continue;
      const payload = {
        kind: verify ? "verify_eval" : "eval_milestone", run: toRunSummary(run), milestone: e.milestone,
        checkpoint_download: { url: await issueBlobDownloadUrl(env, origin, e.checkpoint_key), sha256: e.checkpoint_sha256,
          size_bytes: e.checkpoint_size, filename: `ckpt_m${e.milestone}.pt` },
        ...(verify ? { report_download: { url: await issueBlobDownloadUrl(env, origin, e.report_key),
          size_bytes: e.report_size, sha256: e.report_sha256, filename: "report.json" } }
          : { meta_download: e.meta_key ? { url: await issueBlobDownloadUrl(env, origin, e.meta_key),
            sha256: e.meta_sha256, size_bytes: e.meta_size, filename: "run_meta.json" } : null }),
        config_overrides: overrides,
      };
      const result = await grant(payload, verify ? "learner" : "evaluator", null, e.milestone, e.id);
      if (result) return result;
    }

    // 2. Learner round step (strictly single active learner lease per run)
    if (wantedRoles.has("learner") && hasMoreRounds(run)) {
      const activeLearn = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM task_leases
         WHERE run_id = ? AND role = 'learner' AND status = 'leased' AND json_extract(payload_json, '$.kind') = 'learn_round'`,
      )
        .bind(run.id)
        .first<{ cnt: number }>();

      if ((activeLearn?.cnt ?? 0) === 0) {
        const minModelRound = Math.max(0, run.current_round - run.max_model_lag_rounds);
        if (run.current_round > 0) {
          await env.DB.prepare(
            `UPDATE selfplay_shards
             SET status = 'quarantined', quarantine_reason = 'stale_model_lag'
             WHERE run_id = ? AND status = 'pending' AND model_round < ?`,
          )
            .bind(run.id, minModelRound)
            .run();
        }

        const { results: pendingShards } = await env.DB.prepare(
          `SELECT s.*, json_extract(l.payload_json, '$.target_evals') AS target_evals,
             CASE WHEN f.node_id IS NULL THEN 'normal' ELSE 'high' END AS check_level FROM selfplay_shards s
           LEFT JOIN node_comparison_flags f ON f.run_id = s.run_id AND f.node_id = s.node_id
           JOIN task_leases l ON l.id = s.lease_id
           WHERE s.run_id = ? AND s.status = 'pending'
           ORDER BY s.model_round DESC, s.created_at ASC, s.id`,
        )
          .bind(run.id)
          .all<{
            id: string;
            node_id: string | null;
            model_round: number;
            model_rounds: string;
            target_evals: number;
            check_level: string;
            object_key: string;
            sha256: string;
            size_bytes: number;
            evals_spent: number;
            games_count: number;
            rows_count: number;
            signature_json: string;
          }>();

        const totalPendingEvals = pendingShards.reduce((s, x) => s + x.evals_spent, 0);
        const isBootstrap = run.current_round === 0 && !run.latest_actor_model_key;
        const shardsReady =
          pendingShards.length >= run.shards_per_round ||
          (pendingShards.length >= 1 && totalPendingEvals >= run.evals_per_round);

        if (isBootstrap || shardsReady) {
          const targetRound = run.current_round + 1;
          const selectedShards = isBootstrap
            ? []
            : pendingShards.slice(0, Math.max(run.shards_per_round * 2, 1));
          const isMilestone =
            targetRound === run.target_rounds ||
            (run.milestone_interval > 0 && targetRound % run.milestone_interval === 0);

          const shardInputs = await Promise.all(
            selectedShards.map(async (sh) => ({
              shard_id: sh.id,
              url: await issueBlobDownloadUrl(env, origin, sh.object_key),
              sha256: sh.sha256,
              size_bytes: sh.size_bytes,
              model_round: sh.model_round,
              node_id: sh.node_id,
              model_rounds: JSON.parse(sh.model_rounds) as number[],
              target_evals: sh.target_evals,
              check_level: sh.check_level,
              actor_id: sh.node_id ?? "unknown_actor",
              evals_spent: sh.evals_spent,
              games_count: sh.games_count,
              rows_count: sh.rows_count,
              signature_json: sh.signature_json,
            })),
          );

          const rounds = [...new Set(shardInputs.flatMap((s) => s.model_rounds))];
          const { results: models } = await env.DB.prepare(
            `SELECT round, object_key, sha256, size_bytes FROM uploads WHERE run_id = ? AND kind = 'actor_model'
             AND status = 'committed' AND round BETWEEN ? AND ? AND round IN (SELECT value FROM json_each(?))
             ORDER BY round`,
          ).bind(run.id, minModelRound, run.current_round, JSON.stringify(rounds))
            .all<{ round: number; object_key: string; sha256: string; size_bytes: number }>();
          const payload = {
            kind: "learn_round" as const,
            run: toRunSummary(run),
            from_round: run.current_round,
            target_round: targetRound,
            shards: shardInputs,
            verify_models: await Promise.all(models.map(async (m) => ({
              round: m.round, sha256: m.sha256, size_bytes: m.size_bytes, filename: `model_r${m.round}.pt`,
              url: await issueBlobDownloadUrl(env, origin, m.object_key),
            }))),
            resume_download: run.latest_resume_key
              ? {
                  url: await issueBlobDownloadUrl(env, origin, run.latest_resume_key),
                  sha256: run.latest_resume_sha256,
                  size_bytes: run.latest_resume_size,
                  filename: `round_${run.current_round}_resume.pt.gz`,
                }
              : null,
            is_milestone: isMilestone,
            config_overrides: overrides,
          };

          const result = await grant(payload, "learner", targetRound, isMilestone ? targetRound : null);
          if (result) return result;
        }
      }
    }

    // 3. Actor self-play shard generation (subject to backpressure ceiling)
    if (
      wantedRoles.has("actor") &&
      hasMoreRounds(run) &&
      run.latest_actor_model_key
    ) {
      const counts = await env.DB.prepare(
        `SELECT
           (SELECT COUNT(*) FROM selfplay_shards WHERE run_id = ? AND status = 'pending') AS pending_cnt,
           (SELECT COUNT(*) FROM task_leases WHERE run_id = ? AND role = 'actor' AND status = 'leased') AS active_cnt`,
      )
        .bind(run.id, run.id)
        .first<{ pending_cnt: number; active_cnt: number }>();

      if ((counts?.pending_cnt ?? 0) + (counts?.active_cnt ?? 0) < run.max_pending_shards) {
        const payload = {
          kind: "self_play_batch" as const,
          run: toRunSummary(run),
          model_round: run.current_round,
          target_evals: run.evals_per_shard,
          model_download: {
            url: await issueBlobDownloadUrl(env, origin, run.latest_actor_model_key),
            sha256: run.latest_actor_model_sha256,
            size_bytes: run.latest_actor_model_size,
            filename: `model_r${run.current_round}.pt`,
          },
          config_overrides: overrides,
        };

        const result = await grant(payload, "actor", run.current_round, null);
        if (result) return result;
      }
    }
  }

  await env.DB.prepare(
    `UPDATE worker_nodes
     SET status = 'idle', current_run_id = NULL, current_role = NULL, last_seen_at = ?
     WHERE id = ? AND status <> 'quarantined'`,
  )
    .bind(nowIso, node.id)
    .run();

  return {
    status: 200,
    body: {
      lease: null,
      retry_after_sec: 5,
      reason: runs.length === 0 ? "no_active_runs" : "waiting_for_work",
    },
  };
}

export async function heartbeatLease(
  env: Env,
  identity: Identity,
  leaseId: string,
  body: {
    node_id: string;
    evals_done: number;
    games_done: number;
    sps: number;
  },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const lease = await env.DB.prepare(
    `SELECT id, run_id, role, status, expires_at, json_extract(payload_json, '$.kind') AS kind FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, body.node_id, identity.id)
    .first<{ id: string; run_id: string; role: WorkerRole; status: string; expires_at: string; kind: string }>();

  if (!lease) {
    return { status: 404, body: { ok: false, cancel: true, expires_at: null } };
  }
  if (lease.status !== "leased" || lease.expires_at <= new Date().toISOString()) {
    return { status: 200, body: { ok: false, cancel: true, expires_at: null } };
  }
  const run = await env.DB.prepare(`SELECT status FROM training_runs WHERE id = ?`)
    .bind(lease.run_id)
    .first<{ status: string }>();
  const runStillAllows =
    run && (run.status === "active" || (run.status === "completed" && (lease.role === "evaluator" || lease.kind === "verify_eval")));
  if (!runStillAllows) {
    return { status: 200, body: { ok: true, cancel: true, expires_at: null } };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + LEASE_TTL_SEC * 1000).toISOString();
  const [heartbeat] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE task_leases
       SET last_evals_done = ?, last_games_done = ?, last_sps = ?, heartbeat_at = ?, expires_at = ?
       WHERE id = ? AND status = 'leased' AND expires_at > ?`,
    ).bind(
      Math.max(0, Math.floor(body.evals_done)),
      Math.max(0, Math.floor(body.games_done)),
      Number(body.sps) || 0,
      nowIso,
      expiresIso,
      leaseId, nowIso,
    ),
    env.DB.prepare(
      `UPDATE worker_nodes SET last_sps = ?, last_seen_at = ? WHERE id = ?`,
    ).bind(Number(body.sps) || 0, nowIso, body.node_id),
  ]);

  return { status: 200, body: heartbeat.meta.changes ? { ok: true, cancel: false, expires_at: expiresIso } : { ok: false, cancel: true, expires_at: null } };
}

async function finishLease(db: D1Database, leaseId: string, now: string, effects: D1PreparedStatement[],
  response: Record<string, unknown>, error?: string) {
  try {
    await db.batch([
      db.prepare("UPDATE task_leases SET status = ?, completed_at = ?, error_text = ? WHERE id = ?")
        .bind(error === undefined ? "completed" : "failed", now, error ?? null, leaseId),
      ...effects,
    ]);
  } catch (err) {
    const message = String(err);
    for (const conflict of ["lease_not_active", "shard_no_longer_pending"]) {
      if (message.includes(conflict)) return { status: 409, body: { error: conflict } };
    }
    throw err;
  }
  return { status: 200, body: response };
}

export async function completeLease(
  env: Env,
  identity: Identity,
  leaseId: string,
  body: { node_id: string; report: Record<string, unknown> },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const lease = await env.DB.prepare(
    `SELECT * FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, body.node_id, identity.id)
    .first<LeaseRef & { node_id: string; user_id: string; status: string; payload_json: string; expires_at: string; evaluation_id: number | null; driver: string }>();

  if (!lease) {
    return { status: 404, body: { error: "lease_not_found" } };
  }
  if (lease.status !== "leased") {
    return { status: 409, body: { error: `lease_not_active_${lease.status}` } };
  }

  const run = await env.DB.prepare(`SELECT * FROM training_runs WHERE id = ?`)
    .bind(lease.run_id)
    .first<TrainingRunRow>();
  if (!run) {
    return { status: 404, body: { error: "run_not_found" } };
  }

  const nowIso = new Date().toISOString();
  const rep = body.report;
  const kind = String(rep.kind ?? "");
  const payload = JSON.parse(lease.payload_json);
  const db = env.DB;
  const selfCheckSec = rep.self_check_sec;
  if (selfCheckSec !== undefined && (typeof selfCheckSec !== "number" || !Number.isFinite(selfCheckSec) || selfCheckSec < 0)) {
    return { status: 400, body: { error: "invalid_self_check_sec" } };
  }
  const timing = selfCheckSec === undefined ? [] :
    [db.prepare("UPDATE task_leases SET self_check_sec = ? WHERE id = ?").bind(selfCheckSec, lease.id)];
  const releasedNode = db.prepare(
    `UPDATE worker_nodes SET status = 'idle', current_run_id = NULL, current_role = NULL, last_seen_at = ?
     WHERE id = ? AND status <> 'quarantined'`,
  ).bind(nowIso, lease.node_id);
  if (lease.expires_at <= nowIso) return { status: 409, body: { error: "lease_not_active" } };

  if (kind === "self_play_done" && lease.role === "actor") {
    const rounds = rep.model_rounds;
    if (!Array.isArray(rounds) || !rounds.every((r, i) => Number.isSafeInteger(r) && r >= 0 && (i === 0 || rounds[i - 1] < r))) {
      return { status: 400, body: { error: "invalid_model_rounds" } };
    }
    const up = await checkUploads(env, lease, ["shard"]);
    if ("error" in up) return { status: 400, body: up.error };
    const shard = up.files.get("shard")!;
    const modelRound = lease.model_round ?? 0;
    const evalsSpent = Math.max(0, Math.floor(Number(rep.evals_spent ?? 0)));
    const gamesCount = Math.max(0, Math.floor(Number(rep.games_count ?? 0)));
    const rowsCount = Math.max(0, Math.floor(Number(rep.rows_count ?? 0)));
    const wallSec = Math.max(0, Number(rep.wall_sec ?? 0));
    const isStale = modelRound < run.current_round - run.max_model_lag_rounds;
    const shardId = `sh_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;


    const sps = wallSec > 0 ? evalsSpent / wallSec : 0;
    return finishLease(db, lease.id, nowIso, [
      env.DB.prepare(
        `INSERT INTO selfplay_shards (
           id, run_id, node_id, user_id, lease_id, model_round, object_key,
           sha256, size_bytes, evals_spent, games_count, rows_count, signature_json,
           status, quarantine_reason, created_at, model_rounds
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        shardId,
        run.id,
        lease.node_id,
        identity.id,
        lease.id,
        modelRound,
        shard.object_key,
        shard.sha256,
        shard.size_bytes,
        evalsSpent,
        gamesCount,
        rowsCount,
        String(rep.signature_json ?? "{}"),
        isStale ? "quarantined" : "pending",
        isStale ? "stale_on_arrival" : null,
        nowIso, JSON.stringify(rounds),
      ),
      up.commit,
      ...timing, releasedNode,
      db.prepare("UPDATE worker_nodes SET last_sps = ? WHERE id = ?").bind(sps, lease.node_id),
      db.prepare("UPDATE user_profiles SET gpu_seconds = gpu_seconds + ?, updated_at = ? WHERE user_id = ?")
        .bind(wallSec, nowIso, identity.id),
    ], { ok: true, quarantined_shards: isStale ? [shardId] : [] });
  }

  if ((kind === "eval_done" && payload.kind === "eval_milestone") ||
      (kind === "verify_eval_done" && payload.kind === "verify_eval")) {
    const verify = kind === "verify_eval_done";
    const milestone = lease.milestone!;
    if (rep.milestone !== milestone || typeof rep.wall_sec !== "number" || !Number.isFinite(rep.wall_sec) || rep.wall_sec < 0 ||
        (verify && (typeof rep.ok !== "boolean" || !validReason(rep.reason)))) {
      return { status: 400, body: { error: "invalid_evaluation_result" } };
    }
    const engine = GAME_CATALOG.find((g) => g.game_id === run.game)?.external_engine;
    const external = run.arm !== SMOKE_ARM && Boolean(engine);
    const evalId = lease.evaluation_id!;
    const submission = await db.prepare(
      `SELECT u.id, u.kind, u.object_key, u.sha256, u.size_bytes, e.node_id, e.user_id, e.attempt FROM eval_results e JOIN uploads u
       ON u.run_id = e.run_id AND u.kind = 'report' AND
        ((?1 AND e.status = 'verifying' AND e.report_key = u.object_key AND u.status = 'committed') OR
         (NOT ?1 AND e.status = 'running' AND u.lease_id = ?2 AND u.status = 'issued'))
       WHERE e.id = ?3`,
    ).bind(Number(verify), lease.id, evalId).first<UploadRow & { node_id: string; user_id: string; attempt: number }>();
    if (!submission) return { status: 400, body: { error: "missing_artifact", kind: "report" } };
    let invalid: string | null = null;
    const stmts = [...timing, releasedNode, db.prepare(
      "UPDATE user_profiles SET gpu_seconds = gpu_seconds + ?, updated_at = ? WHERE user_id = ?",
    ).bind(rep.wall_sec, nowIso, identity.id)];
    if (!verify) {
      stmts.push(db.prepare("UPDATE uploads SET status = 'committed' WHERE id = ?").bind(submission.id),
        db.prepare("UPDATE eval_results SET report_key = ?, wall_sec = ? WHERE id = ?")
          .bind(submission.object_key, rep.wall_sec, evalId));
    }
    if (external && !verify) {
      const head = await env.ARTIFACT_BUCKET.head(submission.object_key);
      if (!head || head.size !== submission.size_bytes) invalid = "评测报告缺失或大小不符";
      else stmts.push(db.prepare("UPDATE eval_results SET status = 'awaiting_verification' WHERE id = ?")
        .bind(evalId));
    } else if (verify && (payload.report_download.sha256 !== submission.sha256 || payload.report_download.size_bytes !== submission.size_bytes)) {
      invalid = "评测报告与校验任务的指纹不符";
    } else if (verify && !rep.ok) {
      invalid = (rep.reason as string | null) || "评测校验未通过";
    } else {
      const result = await readEvalReport(env, submission, run.game, milestone, external);
      if (result.error) invalid = result.error;
      else {
        stmts.push(db.prepare(
          `UPDATE eval_results SET status = ?, elo_estimate = ?, win_rate = ?, games_played = ?,
             summary_json = ?, sample_games_json = ?, matches_json = ?, completed_at = ?
           WHERE id = ?`,
        ).bind(submission.attempt === 1 ? "completed" : "reviewed", result.elo, result.rate, result.played, JSON.stringify(result.summary), JSON.stringify(result.samples),
          JSON.stringify(result.matches), nowIso, evalId), db.prepare(
          "UPDATE user_profiles SET eval_matches_contributed = eval_matches_contributed + ? WHERE user_id = ?",
        ).bind(result.played, submission.user_id));
        if (submission.attempt === 2) {
          const original = await db.prepare(
            "SELECT id, matches_json FROM eval_results WHERE run_id = ? AND milestone = ? AND attempt = 1",
          ).bind(run.id, milestone).first<{ id: number; matches_json: string }>();
          const test = compareEvaluations(JSON.parse(original!.matches_json), result.matches);
          stmts.push(db.prepare("UPDATE eval_results SET status = ?, repeat_p = ? WHERE id = ?")
            .bind(test && test.p < 0.001 ? "disputed" : "completed", test?.p ?? null, original!.id));
        } else if (verify && engine) {
          const prob = await db.prepare("SELECT spot_check_prob FROM service_settings WHERE id = 1").first<number>("spot_check_prob");
          if (Math.random() < prob!) stmts.push(scheduleRepeat(db, evalId, engine, run.game, nowIso));
        }
      }
    }
    if (invalid) {
      stmts.push(stopNode(db, submission.node_id, `第 ${milestone} 轮评测：${invalid}`),
        db.prepare("UPDATE uploads SET status = 'issued' WHERE id = ?").bind(submission.id),
        db.prepare(
          `UPDATE eval_results SET status = 'pending', report_key = NULL, node_id = NULL, user_id = NULL,
             wall_sec = 0 WHERE id = ?`,
        ).bind(evalId));
    }
    return finishLease(db, lease.id, nowIso, stmts, { ok: true, quarantined_shards: [] });
  }

  if (kind === "learn_done" && payload.kind === "learn_round") {
    const newRound = lease.model_round!;
    if (run.current_round !== newRound - 1) {
      return { status: 409, body: { error: "round_already_advanced", current_round: run.current_round } };
    }
    const required: ArtifactKind[] = ["actor_model", "resume"];
    if (lease.milestone !== null) required.push("milestone");
    const up = await checkUploads(env, lease, required);
    if ("error" in up) return { status: 400, body: up.error };
    const actorArt = up.files.get("actor_model")!;
    const resumeArt = up.files.get("resume")!;
    const msArt = up.files.get("milestone");
    const metaArt = up.files.get("meta");

    const evalsAdded = Math.max(0, Math.floor(Number(rep.evals_added ?? 0)));
    const gamesAdded = Math.max(0, Math.floor(Number(rep.games_added ?? 0)));
    const rowsAdded = Math.max(0, Math.floor(Number(rep.rows_added ?? 0)));
    const flopsAdded = Math.max(0, Number(rep.flops_added ?? 0));
    const lossTotal = Number(rep.loss_total ?? 0);
    const lossPolicy = Number(rep.loss_policy ?? 0);
    const lossValue = Number(rep.loss_value ?? 0);
    const wallSec = Math.max(0, Number(rep.wall_sec ?? 0));
    const offered: OfferedShard[] = payload.shards;
    const rules = GAME_CATALOG.find((g) => g.game_id === run.game)!.rule_variants;
    const verdicts = shardVerdicts(rep.shard_verdicts, offered, rules.length > 1 ? rules : ["standard"]);
    if (!verdicts) return { status: 400, body: { error: "invalid_shard_verdicts" } };
    const ingested = verdicts.filter((v) => v.outcome === "ingested");
    const quarantined = verdicts.filter((v) => v.outcome !== "deferred" && v.outcome !== "ingested");

    const newTotalEvals = run.total_evals + evalsAdded;
    const newTotalGames = run.total_games + gamesAdded;
    const newTotalRows = run.total_rows + rowsAdded;
    const newTotalFlops = run.total_flops + flopsAdded;
    const nextRunStatus = run.target_rounds > 0 && newRound >= run.target_rounds ? "completed" : run.status;

    const stmts = [up.commit, releasedNode, ...recordVerdicts(db, verdicts, offered, newRound, run.id)];
    stmts.push(
      env.DB.prepare(
        `UPDATE training_runs
         SET current_round = ?, status = ?, worker_driver = COALESCE(worker_driver, ?),
             total_evals = ?, total_games = ?, total_rows = ?, total_flops = ?,
             latest_actor_model_key = ?, latest_actor_model_sha256 = ?, latest_actor_model_size = ?,
             latest_resume_key = ?, latest_resume_sha256 = ?, latest_resume_size = ?,
             latest_meta_key = COALESCE(?, latest_meta_key),
             latest_meta_sha256 = COALESCE(?, latest_meta_sha256),
             latest_meta_size = COALESCE(?, latest_meta_size),
             updated_at = ?
         WHERE id = ?`,
      ).bind(
        newRound,
        nextRunStatus,
        lease.driver,
        newTotalEvals,
        newTotalGames,
        newTotalRows,
        newTotalFlops,
        actorArt.object_key,
        actorArt.sha256,
        actorArt.size_bytes,
        resumeArt.object_key,
        resumeArt.sha256,
        resumeArt.size_bytes,
        metaArt?.object_key ?? null,
        metaArt?.sha256 ?? null,
        metaArt?.size_bytes ?? null,
        nowIso,
        run.id,
      ),
      env.DB.prepare(
        `INSERT OR REPLACE INTO round_metrics (
           run_id, round, evals_added, total_evals, games_added, rows_added,
           flops_added, total_flops, loss_total, loss_policy, loss_value,
           wall_sec, shards_ingested, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        run.id,
        newRound,
        evalsAdded,
        newTotalEvals,
        gamesAdded,
        rowsAdded,
        flopsAdded,
        newTotalFlops,
        lossTotal,
        lossPolicy,
        lossValue,
        wallSec,
        ingested.length,
        nowIso,
      ),
      env.DB.prepare(
        `UPDATE user_profiles SET gpu_seconds = gpu_seconds + ?, updated_at = ? WHERE user_id = ?`,
      ).bind(wallSec, nowIso, identity.id),
    );

    if (msArt) {
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO eval_results (
             run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size,
             meta_key, meta_sha256, meta_size, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        ).bind(
          run.id,
          newRound,
          msArt.object_key,
          msArt.sha256,
          msArt.size_bytes,
          metaArt?.object_key ?? null,
          metaArt?.sha256 ?? null,
          metaArt?.size_bytes ?? null,
          nowIso,
        ),
      );
    }

    return finishLease(db, lease.id, nowIso, stmts, { ok: true, quarantined_shards: quarantined.map((v) => v.shard_id) });
  }

  return { status: 400, body: { error: `Mismatched completion kind=${kind} for role=${lease.role}` } };
}

export async function failLease(
  env: Env,
  identity: Identity,
  leaseId: string,
  body: { node_id: string; error: string },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const lease = await env.DB.prepare(
    `SELECT id, run_id, role, milestone, status, evaluation_id, json_extract(payload_json, '$.kind') AS kind FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, body.node_id, identity.id)
    .first<{
      id: string;
      run_id: string;
      role: WorkerRole;
      evaluation_id: number;
      kind: string;
      milestone: number | null;
      status: string;
    }>();
  if (!lease) return { status: 404, body: { error: "lease_not_found" } };

  const nowIso = new Date().toISOString();
  const stmts = [env.DB.prepare(
    `UPDATE worker_nodes SET status = 'idle', current_run_id = NULL, current_role = NULL, last_seen_at = ?
     WHERE id = ? AND status <> 'quarantined'`,
  ).bind(nowIso, body.node_id)];
  if (lease.role === "evaluator") {
    stmts.push(env.DB.prepare(
      `UPDATE eval_results SET status = 'pending', node_id = NULL, user_id = NULL
       WHERE id = ? AND status = 'running'`,
    ).bind(lease.evaluation_id));
  } else if (lease.kind === "verify_eval") {
    stmts.push(env.DB.prepare(
      "UPDATE eval_results SET status = 'awaiting_verification' WHERE id = ? AND status = 'verifying'",
    ).bind(lease.evaluation_id));
  }
  return finishLease(env.DB, lease.id, nowIso, stmts, { ok: true }, String(body.error ?? "").slice(0, 2000));
}
