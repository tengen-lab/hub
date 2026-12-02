import type { Identity } from "./auth";
import { writeAudit } from "./audit";
import {
  issueBlobDownloadUrl,
  issueBlobUploadUrl,
  verifyUploadedObject,
} from "./storage";
import { normalizeMatches } from "./strength";
import type { Env, TrainingRunRow, WorkerRole } from "./types";

const LEASE_TTL_SEC = 1800;
const HEARTBEAT_INTERVAL_SEC = 15;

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
             WHERE l.run_id = eval_results.run_id
               AND l.milestone = eval_results.milestone
               AND l.role = 'evaluator'
               AND l.status = 'leased'
           )`,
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
    const nextStatus = existing.status === "quarantined" ? "quarantined" : "online";
    await env.DB.prepare(
      `UPDATE worker_nodes
       SET node_name = ?, roles_json = ?, capabilities_json = ?, gpu_name = ?, status = ?, last_seen_at = ?
       WHERE id = ?`,
    )
      .bind(
        body.node_name,
        JSON.stringify(body.roles),
        JSON.stringify(body.capabilities ?? {}),
        gpuName,
        nextStatus,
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
    await writeAudit(env.DB, identity.id, "node.register", "worker_node", nodeId, {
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
    `SELECT id, status FROM worker_nodes WHERE id = ? AND user_id = ?`,
  )
    .bind(body.node_id, identity.id)
    .first<{ id: string; status: string }>();
  if (!node) {
    return {
      status: 404,
      body: { error: "unknown_node", message: "Worker node not found for this account." },
    };
  }
  if (node.status === "quarantined") {
    return {
      status: 403,
      body: { error: "node_quarantined", message: "This node is currently quarantined." },
    };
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
    `UPDATE worker_nodes SET status = 'online', last_seen_at = ? WHERE id = ?`,
  )
    .bind(nowIso, node.id)
    .run();

  const { results: runs } = await env.DB.prepare(
    `SELECT * FROM training_runs
     WHERE status = 'active'
        OR (status = 'completed' AND EXISTS (
          SELECT 1 FROM eval_results e WHERE e.run_id = training_runs.id AND e.status = 'pending'
        ))
     ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, priority DESC, created_at ASC`,
  ).all<TrainingRunRow>();

  const wantedGames = new Set(body.games.filter(Boolean));
  const wantedRoles = new Set(body.roles);

  for (const run of runs) {
    if (body.run_id && run.id !== body.run_id) continue;
    if (wantedGames.size > 0 && !wantedGames.has(run.game)) continue;
    const overrides = safeJsonParse(run.config_overrides_json);

    // 1. Pending milestone evaluation (highest priority after checkpoints land)
    if (wantedRoles.has("evaluator")) {
      const pendingEval = await env.DB.prepare(
        `SELECT * FROM eval_results
         WHERE run_id = ? AND status = 'pending'
         ORDER BY milestone ASC LIMIT 1`,
      )
        .bind(run.id)
        .first<{
          id: number;
          milestone: number;
          checkpoint_key: string;
          checkpoint_sha256: string | null;
          checkpoint_size: number | null;
          meta_key: string | null;
          meta_sha256: string | null;
          meta_size: number | null;
        }>();

      if (pendingEval) {
        const claim = await env.DB.prepare(
          `UPDATE eval_results
           SET status = 'running', node_id = ?, user_id = ?
           WHERE id = ? AND status = 'pending'`,
        )
          .bind(node.id, identity.id, pendingEval.id)
          .run();

        if ((claim.meta?.changes ?? 0) > 0) {
          const leaseId = `lease_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
          const reportObjectKey = `runs/${run.id}/evals/m${pendingEval.milestone}_report.json`;
          const payload = {
            kind: "eval_milestone" as const,
            run: toRunSummary(run),
            milestone: pendingEval.milestone,
            checkpoint_download: {
              url: await issueBlobDownloadUrl(env, origin, pendingEval.checkpoint_key),
              sha256: pendingEval.checkpoint_sha256,
              size_bytes: pendingEval.checkpoint_size,
              filename: `ckpt_m${pendingEval.milestone}.pt`,
            },
            meta_download: pendingEval.meta_key
              ? {
                  url: await issueBlobDownloadUrl(env, origin, pendingEval.meta_key),
                  sha256: pendingEval.meta_sha256,
                  size_bytes: pendingEval.meta_size,
                  filename: "run_meta.json",
                }
              : null,
            report_upload_url: await issueBlobUploadUrl(env, origin, reportObjectKey),
            report_object_key: reportObjectKey,
            config_overrides: overrides,
          };
          await createLeaseRecord(env.DB, {
            leaseId,
            runId: run.id,
            nodeId: node.id,
            userId: identity.id,
            role: "evaluator",
            milestone: pendingEval.milestone,
            payloadJson: JSON.stringify(payload),
            nowIso,
            expiresIso,
          });
          return {
            status: 200,
            body: {
              lease: {
                lease_id: leaseId,
                run_id: run.id,
                expires_at: expiresIso,
                heartbeat_interval_sec: HEARTBEAT_INTERVAL_SEC,
                payload,
              },
              retry_after_sec: 5,
              reason: null,
            },
          };
        }
      }
    }

    // 2. Learner round step (strictly single active learner lease per run)
    if (wantedRoles.has("learner") && run.current_round < run.target_rounds) {
      const activeLearn = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM task_leases
         WHERE run_id = ? AND role = 'learner' AND status = 'leased'`,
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
          `SELECT * FROM selfplay_shards
           WHERE run_id = ? AND status = 'pending'
           ORDER BY model_round DESC, created_at ASC`,
        )
          .bind(run.id)
          .all<{
            id: string;
            node_id: string | null;
            model_round: number;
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
          const leaseId = `lease_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
          const actorModelKey = `runs/${run.id}/models/round_${targetRound}_actor.pt`;
          const resumeKey = `runs/${run.id}/checkpoints/round_${targetRound}_resume.pt`;
          const isMilestone =
            targetRound === run.target_rounds ||
            (run.milestone_interval > 0 && targetRound % run.milestone_interval === 0);
          const milestoneKey = isMilestone
            ? `runs/${run.id}/milestones/m${targetRound}.pt`
            : null;
          const metaKey = isMilestone
            ? `runs/${run.id}/milestones/m${targetRound}_meta.json`
            : null;

          const shardInputs = await Promise.all(
            selectedShards.map(async (sh) => ({
              shard_id: sh.id,
              url: await issueBlobDownloadUrl(env, origin, sh.object_key),
              sha256: sh.sha256,
              size_bytes: sh.size_bytes,
              model_round: sh.model_round,
              actor_id: sh.node_id ?? "unknown_actor",
              evals_spent: sh.evals_spent,
              games_count: sh.games_count,
              rows_count: sh.rows_count,
              signature_json: sh.signature_json,
            })),
          );

          const payload = {
            kind: "learn_round" as const,
            run: toRunSummary(run),
            from_round: run.current_round,
            target_round: targetRound,
            shards: shardInputs,
            resume_download: run.latest_resume_key
              ? {
                  url: await issueBlobDownloadUrl(env, origin, run.latest_resume_key),
                  sha256: run.latest_resume_sha256,
                  size_bytes: run.latest_resume_size,
                  filename: `round_${run.current_round}_resume.pt`,
                }
              : null,
            actor_model_upload_url: await issueBlobUploadUrl(env, origin, actorModelKey),
            actor_model_object_key: actorModelKey,
            resume_upload_url: await issueBlobUploadUrl(env, origin, resumeKey),
            resume_object_key: resumeKey,
            milestone_ckpt_upload_url: milestoneKey
              ? await issueBlobUploadUrl(env, origin, milestoneKey)
              : null,
            milestone_ckpt_object_key: milestoneKey,
            meta_upload_url: metaKey
              ? await issueBlobUploadUrl(env, origin, metaKey)
              : null,
            meta_object_key: metaKey,
            config_overrides: overrides,
          };

          await createLeaseRecord(env.DB, {
            leaseId,
            runId: run.id,
            nodeId: node.id,
            userId: identity.id,
            role: "learner",
            modelRound: targetRound,
            payloadJson: JSON.stringify(payload),
            nowIso,
            expiresIso,
          });

          return {
            status: 200,
            body: {
              lease: {
                lease_id: leaseId,
                run_id: run.id,
                expires_at: expiresIso,
                heartbeat_interval_sec: HEARTBEAT_INTERVAL_SEC,
                payload,
              },
              retry_after_sec: 5,
              reason: null,
            },
          };
        }
      }
    }

    // 3. Actor self-play shard generation (subject to backpressure ceiling)
    if (
      wantedRoles.has("actor") &&
      run.current_round < run.target_rounds &&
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
        const leaseId = `lease_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
        const shardKey = `runs/${run.id}/shards/r${run.current_round}_${leaseId}.npz`;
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
          shard_upload_url: await issueBlobUploadUrl(env, origin, shardKey),
          shard_object_key: shardKey,
          config_overrides: overrides,
        };

        await createLeaseRecord(env.DB, {
          leaseId,
          runId: run.id,
          nodeId: node.id,
          userId: identity.id,
          role: "actor",
          modelRound: run.current_round,
          payloadJson: JSON.stringify(payload),
          nowIso,
          expiresIso,
        });

        return {
          status: 200,
          body: {
            lease: {
              lease_id: leaseId,
              run_id: run.id,
              expires_at: expiresIso,
              heartbeat_interval_sec: HEARTBEAT_INTERVAL_SEC,
              payload,
            },
            retry_after_sec: 5,
            reason: null,
          },
        };
      }
    }
  }

  await env.DB.prepare(
    `UPDATE worker_nodes
     SET status = 'idle', current_run_id = NULL, current_role = NULL, last_seen_at = ?
     WHERE id = ?`,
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

async function createLeaseRecord(
  db: D1Database,
  args: {
    leaseId: string;
    runId: string;
    nodeId: string;
    userId: string;
    role: WorkerRole;
    modelRound?: number;
    milestone?: number;
    payloadJson: string;
    nowIso: string;
    expiresIso: string;
  },
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO task_leases (
           id, run_id, node_id, user_id, role, status,
           model_round, milestone, payload_json, leased_at, heartbeat_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, 'leased', ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        args.leaseId,
        args.runId,
        args.nodeId,
        args.userId,
        args.role,
        args.modelRound ?? null,
        args.milestone ?? null,
        args.payloadJson,
        args.nowIso,
        args.nowIso,
        args.expiresIso,
      ),
    db
      .prepare(
        `UPDATE worker_nodes
         SET status = 'online', current_run_id = ?, current_role = ?, last_seen_at = ?
         WHERE id = ?`,
      )
      .bind(args.runId, args.role, args.nowIso, args.nodeId),
  ]);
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
    `SELECT id, run_id, role, status FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, body.node_id, identity.id)
    .first<{ id: string; run_id: string; role: WorkerRole; status: string }>();

  if (!lease) {
    return { status: 404, body: { ok: false, cancel: true, expires_at: null } };
  }
  if (lease.status !== "leased") {
    return { status: 200, body: { ok: false, cancel: true, expires_at: null } };
  }
  const run = await env.DB.prepare(`SELECT status FROM training_runs WHERE id = ?`)
    .bind(lease.run_id)
    .first<{ status: string }>();
  const runStillAllows =
    run && (run.status === "active" || (run.status === "completed" && lease.role === "evaluator"));
  if (!runStillAllows) {
    return { status: 200, body: { ok: true, cancel: true, expires_at: null } };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + LEASE_TTL_SEC * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE task_leases
       SET last_evals_done = ?, last_games_done = ?, last_sps = ?, heartbeat_at = ?, expires_at = ?
       WHERE id = ?`,
    ).bind(
      Math.max(0, Math.floor(body.evals_done)),
      Math.max(0, Math.floor(body.games_done)),
      Number(body.sps) || 0,
      nowIso,
      expiresIso,
      leaseId,
    ),
    env.DB.prepare(
      `UPDATE worker_nodes SET last_sps = ?, last_seen_at = ? WHERE id = ?`,
    ).bind(Number(body.sps) || 0, nowIso, body.node_id),
  ]);

  return { status: 200, body: { ok: true, cancel: false, expires_at: expiresIso } };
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
    .first<{
      id: string;
      run_id: string;
      node_id: string;
      user_id: string;
      role: WorkerRole;
      status: string;
    }>();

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
  const quarantinedOut: string[] = [];

  if (kind === "self_play_done" && lease.role === "actor") {
    const shard = rep.shard as { object_key: string; sha256: string; size_bytes: number };
    const check = await verifyUploadedObject(env, shard.object_key, shard.size_bytes);
    if (!check.exists) {
      return { status: 400, body: { error: "missing_shard_artifact" } };
    }
    const modelRound = Number(rep.model_round ?? 0);
    const evalsSpent = Math.max(0, Math.floor(Number(rep.evals_spent ?? 0)));
    const gamesCount = Math.max(0, Math.floor(Number(rep.games_count ?? 0)));
    const rowsCount = Math.max(0, Math.floor(Number(rep.rows_count ?? 0)));
    const wallSec = Math.max(0, Number(rep.wall_sec ?? 0));
    const isStale = modelRound < run.current_round - run.max_model_lag_rounds;
    const shardId = `sh_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    if (isStale) quarantinedOut.push(shardId);

    const sps = wallSec > 0 ? evalsSpent / wallSec : 0;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO selfplay_shards (
           id, run_id, node_id, user_id, lease_id, model_round, object_key,
           sha256, size_bytes, evals_spent, games_count, rows_count, signature_json,
           status, quarantine_reason, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        nowIso,
      ),
      env.DB.prepare(
        `UPDATE task_leases SET status = 'completed', completed_at = ? WHERE id = ?`,
      ).bind(nowIso, lease.id),
      env.DB.prepare(
        `UPDATE worker_nodes
         SET status = 'idle', current_run_id = NULL, current_role = NULL,
             last_sps = ?, evals_contributed = evals_contributed + ?,
             games_contributed = games_contributed + ?, last_seen_at = ?
         WHERE id = ?`,
      ).bind(sps, evalsSpent, gamesCount, nowIso, lease.node_id),
      env.DB.prepare(
        `UPDATE user_profiles
         SET evals_contributed = evals_contributed + ?,
             games_contributed = games_contributed + ?,
             gpu_seconds = gpu_seconds + ?,
             updated_at = ?
         WHERE user_id = ?`,
      ).bind(evalsSpent, gamesCount, wallSec, nowIso, identity.id),
    ]);
    return { status: 200, body: { ok: true, quarantined_shards: quarantinedOut } };
  }

  if (kind === "eval_done" && lease.role === "evaluator") {
    const reportArt = rep.report as { object_key: string; sha256: string; size_bytes: number };
    const check = await verifyUploadedObject(env, reportArt.object_key, reportArt.size_bytes);
    if (!check.exists) {
      return { status: 400, body: { error: "missing_eval_report_artifact" } };
    }
    const milestone = Number(rep.milestone);
    const gamesPlayed = Math.max(0, Math.floor(Number(rep.games_played ?? 0)));
    const wallSec = Math.max(0, Number(rep.wall_sec ?? 0));
    const winRate = Number(rep.win_rate ?? 0.5);
    const elo = rep.elo_estimate === null || rep.elo_estimate === undefined ? null : Number(rep.elo_estimate);
    const firstSample = Array.isArray(rep.sample_games)
      ? (rep.sample_games[0] as { opponent?: string } | undefined)
      : undefined;
    const matches = normalizeMatches({
      win_rate: winRate,
      games_played: gamesPlayed,
      summary: rep.summary_json,
      sample_opponent: firstSample?.opponent ?? null,
    });

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE eval_results
         SET status = 'completed', node_id = ?, user_id = ?, elo_estimate = ?, win_rate = ?,
             games_played = ?, wall_sec = ?, report_key = ?, summary_json = ?,
             sample_games_json = ?, matches_json = ?, completed_at = ?
         WHERE run_id = ? AND milestone = ?`,
      ).bind(
        lease.node_id,
        identity.id,
        elo,
        winRate,
        gamesPlayed,
        wallSec,
        reportArt.object_key,
        JSON.stringify(rep.summary_json ?? {}),
        JSON.stringify(rep.sample_games ?? []),
        JSON.stringify(matches),
        nowIso,
        run.id,
        milestone,
      ),
      env.DB.prepare(
        `UPDATE task_leases SET status = 'completed', completed_at = ? WHERE id = ?`,
      ).bind(nowIso, lease.id),
      env.DB.prepare(
        `UPDATE worker_nodes
         SET status = 'idle', current_run_id = NULL, current_role = NULL, last_seen_at = ?
         WHERE id = ?`,
      ).bind(nowIso, lease.node_id),
      env.DB.prepare(
        `UPDATE user_profiles
         SET eval_matches_contributed = eval_matches_contributed + ?,
             gpu_seconds = gpu_seconds + ?,
             updated_at = ?
         WHERE user_id = ?`,
      ).bind(gamesPlayed, wallSec, nowIso, identity.id),
    ]);
    return { status: 200, body: { ok: true, quarantined_shards: [] } };
  }

  if (kind === "learn_done" && lease.role === "learner") {
    const actorArt = rep.actor_model as { object_key: string; sha256: string; size_bytes: number };
    const resumeArt = rep.resume_ckpt as { object_key: string; sha256: string; size_bytes: number };
    const msArt = (rep.milestone_ckpt ?? null) as {
      object_key: string;
      sha256: string;
      size_bytes: number;
    } | null;
    const metaArt = (rep.meta_json ?? null) as {
      object_key: string;
      sha256: string;
      size_bytes: number;
    } | null;

    const [aOk, rOk] = await Promise.all([
      verifyUploadedObject(env, actorArt.object_key, actorArt.size_bytes),
      verifyUploadedObject(env, resumeArt.object_key, resumeArt.size_bytes),
    ]);
    if (!aOk.exists || !rOk.exists) {
      return { status: 400, body: { error: "missing_learner_model_artifacts" } };
    }

    const newRound = Number(rep.new_round);
    const evalsAdded = Math.max(0, Math.floor(Number(rep.evals_added ?? 0)));
    const gamesAdded = Math.max(0, Math.floor(Number(rep.games_added ?? 0)));
    const rowsAdded = Math.max(0, Math.floor(Number(rep.rows_added ?? 0)));
    const flopsAdded = Math.max(0, Number(rep.flops_added ?? 0));
    const lossTotal = Number(rep.loss_total ?? 0);
    const lossPolicy = Number(rep.loss_policy ?? 0);
    const lossValue = Number(rep.loss_value ?? 0);
    const wallSec = Math.max(0, Number(rep.wall_sec ?? 0));
    const ingestedIds = Array.isArray(rep.ingested_shard_ids)
      ? rep.ingested_shard_ids.map(String)
      : [];
    const rejectedIds = Array.isArray(rep.rejected_shard_ids)
      ? rep.rejected_shard_ids.map(String)
      : [];
    quarantinedOut.push(...rejectedIds);

    const newTotalEvals = run.total_evals + evalsAdded;
    const newTotalGames = run.total_games + gamesAdded;
    const newTotalRows = run.total_rows + rowsAdded;
    const newTotalFlops = run.total_flops + flopsAdded;
    const nextRunStatus = newRound >= run.target_rounds ? "completed" : run.status;

    const stmts: D1PreparedStatement[] = [];
    for (const sid of ingestedIds) {
      stmts.push(
        env.DB.prepare(
          `UPDATE selfplay_shards
           SET status = 'consumed', consumed_in_round = ?
           WHERE id = ? AND run_id = ?`,
        ).bind(newRound, sid, run.id),
      );
    }
    for (const sid of rejectedIds) {
      stmts.push(
        env.DB.prepare(
          `UPDATE selfplay_shards
           SET status = 'quarantined', quarantine_reason = 'rejected_by_learner'
           WHERE id = ? AND run_id = ?`,
        ).bind(sid, run.id),
      );
    }

    stmts.push(
      env.DB.prepare(
        `UPDATE training_runs
         SET current_round = ?, status = ?,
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
        ingestedIds.length,
        nowIso,
      ),
      env.DB.prepare(
        `UPDATE task_leases SET status = 'completed', completed_at = ? WHERE id = ?`,
      ).bind(nowIso, lease.id),
      env.DB.prepare(
        `UPDATE worker_nodes
         SET status = 'idle', current_run_id = NULL, current_role = NULL, last_seen_at = ?
         WHERE id = ?`,
      ).bind(nowIso, lease.node_id),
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

    await env.DB.batch(stmts);
    return { status: 200, body: { ok: true, quarantined_shards: quarantinedOut } };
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
    `SELECT id, run_id, role, milestone, status FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, body.node_id, identity.id)
    .first<{
      id: string;
      run_id: string;
      role: WorkerRole;
      milestone: number | null;
      status: string;
    }>();
  if (!lease) return { status: 404, body: { error: "lease_not_found" } };

  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE task_leases SET status = 'failed', error_text = ?, completed_at = ? WHERE id = ?`,
    ).bind(String(body.error ?? "").slice(0, 2000), nowIso, lease.id),
    env.DB.prepare(
      `UPDATE worker_nodes SET status = 'idle', current_run_id = NULL, current_role = NULL, last_seen_at = ? WHERE id = ?`,
    ).bind(nowIso, body.node_id),
  ];
  if (lease.role === "evaluator" && lease.milestone !== null) {
    stmts.push(
      env.DB.prepare(
        `UPDATE eval_results SET status = 'pending', node_id = NULL, user_id = NULL
         WHERE run_id = ? AND milestone = ? AND status = 'running'`,
      ).bind(lease.run_id, lease.milestone),
    );
  }
  await env.DB.batch(stmts);
  return { status: 200, body: { ok: true } };
}
