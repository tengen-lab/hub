import { writeAudit } from "./audit";
import {
  assertAuthSecret,
  authenticate,
  createAuth,
  createWorkerKey,
  deviceTokenResponse,
  enabledProviders,
  profilePermissions,
} from "./auth";
import { GAME_CATALOG } from "./games";
import {
  completeLease,
  failLease,
  heartbeatLease,
  leaseNextTask,
  registerNode,
  sweepExpiredLeases,
} from "./scheduler";
import { getServiceSettings } from "./settings";
import { sha256OfBuffer, verifyBlobSignature } from "./storage";
import { matchesForRow } from "./strength";
import {
  getAdminState,
  handleAdminCreateInvite,
  handleAdminCreateNotice,
  handleAdminCreateRun,
  handleAdminNodeQuarantine,
  handleAdminPatchRun,
  handleAdminSettingsPatch,
  handleAdminUserApprove,
} from "./admin";
import type { Env, ServiceSettings, WorkerRole } from "./types";

const SPA_ROUTES = new Set(["/", "/login", "/connect", "/games", "/nodes", "/admin"]);

function estimateCost(settings: ServiceSettings, seconds: number) {
  return {
    gpu_hour_rate: settings.gpu_hour_rate,
    currency: settings.cost_currency,
    basis: settings.cost_basis,
    estimated:
      settings.gpu_hour_rate === null
        ? null
        : Math.round((seconds / 3600) * settings.gpu_hour_rate * 100) / 100,
  };
}

async function readJson<T = Record<string, unknown>>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

async function getDashboardOverview(env: Env) {
  await sweepExpiredLeases(env.DB);
  const [
    settings,
    runsRes,
    nodesRes,
    leaderboardRes,
    latestMetricsRes,
    evalsRes,
    noticesRes,
    sampleRow,
  ] = await Promise.all([
    getServiceSettings(env.DB),
    env.DB.prepare(
      `SELECT r.*,
         (SELECT loss_total FROM round_metrics m WHERE m.run_id = r.id ORDER BY round DESC LIMIT 1) AS latest_loss,
         (SELECT elo_estimate FROM eval_results e WHERE e.run_id = r.id AND e.status = 'completed' ORDER BY milestone DESC LIMIT 1) AS latest_elo,
         (SELECT win_rate FROM eval_results e WHERE e.run_id = r.id AND e.status = 'completed' ORDER BY milestone DESC LIMIT 1) AS latest_win_rate,
         (SELECT COUNT(*) FROM selfplay_shards s WHERE s.run_id = r.id AND s.status = 'pending') AS pending_shards
       FROM training_runs r
       ORDER BY CASE WHEN r.status = 'active' THEN 0 WHEN r.status = 'paused' THEN 1 ELSE 2 END, r.priority DESC, r.updated_at DESC`,
    ).all(),
    env.DB.prepare(
      `SELECT n.id, n.node_name, p.display_name AS owner_name, n.gpu_name,
              n.roles_json, n.status, n.current_run_id, n.current_role,
              n.last_sps, n.evals_contributed, n.games_contributed, n.last_seen_at
       FROM worker_nodes n
       JOIN user_profiles p ON p.user_id = n.user_id
       ORDER BY CASE WHEN n.status = 'online' THEN 0 WHEN n.status = 'idle' THEN 1 ELSE 2 END, n.last_seen_at DESC`,
    ).all(),
    env.DB.prepare(
      `SELECT p.user_id, p.display_name, p.role, p.evals_contributed,
              p.games_contributed, p.eval_matches_contributed, p.gpu_seconds,
              (SELECT COUNT(*) FROM worker_nodes n WHERE n.user_id = p.user_id AND n.status IN ('online', 'idle')) AS active_nodes
       FROM user_profiles p
       WHERE p.approval_status = 'approved'
       ORDER BY p.evals_contributed DESC, p.eval_matches_contributed DESC
       LIMIT 30`,
    ).all(),
    env.DB.prepare(
      `SELECT COUNT(CASE WHEN approval_status = 'approved' THEN 1 END) AS total_users,
              COALESCE(SUM(gpu_seconds), 0) AS total_gpu_seconds
       FROM user_profiles`,
    ).first<{ total_users: number; total_gpu_seconds: number }>(),
    env.DB.prepare(
      `SELECT run_id, milestone, status, win_rate, elo_estimate, games_played, completed_at, matches_json,
              CASE WHEN matches_json IS NULL THEN summary_json END AS summary_json,
              CASE WHEN matches_json IS NULL THEN json_extract(sample_games_json, '$[0].opponent') END AS sample_opponent
       FROM eval_results ORDER BY run_id, milestone ASC`,
    ).all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT n.id, n.run_id, n.kind, n.round, n.body, n.occurred_at, n.created_at,
              r.title AS run_title, p.display_name AS author_name
       FROM run_notices n
       JOIN training_runs r ON r.id = n.run_id
       LEFT JOIN user_profiles p ON p.user_id = n.author_user_id
       ORDER BY n.occurred_at DESC, n.id DESC LIMIT 12`,
    ).all(),
    env.DB.prepare(
      `SELECT e.run_id, e.milestone, e.completed_at, r.game, r.title AS run_title,
              json_extract(e.sample_games_json, '$[0]') AS record_json
       FROM eval_results e JOIN training_runs r ON r.id = e.run_id
       WHERE e.status = 'completed' AND json_array_length(e.sample_games_json) > 0
       ORDER BY e.completed_at DESC LIMIT 1`,
    ).first<Record<string, unknown> & { record_json: string }>(),
  ]);

  const ratingsByRun = new Map<string, unknown[]>();
  for (const e of evalsRes.results ?? []) {
    const runId = String(e.run_id);
    if (!ratingsByRun.has(runId)) ratingsByRun.set(runId, []);
    ratingsByRun.get(runId)!.push({
      milestone: e.milestone,
      status: e.status,
      completed_at: e.completed_at,
      elo_estimate: e.elo_estimate,
      matches: matchesForRow(e),
    });
  }
  const runs: Record<string, unknown>[] = (runsRes.results ?? []).map((r) => ({
    ...r,
    ratings: ratingsByRun.get(String(r.id)) ?? [],
  }));
  const gpuSeconds = latestMetricsRes?.total_gpu_seconds ?? 0;
  const startedAt = runs.map((r) => String(r.created_at)).sort()[0] ?? null;
  const nodes = nodesRes.results ?? [];
  const onlineNodes = nodes.filter(
    (n: Record<string, unknown>) => n.status === "online" || n.status === "idle",
  );
  const liveSps = onlineNodes.reduce(
    (acc: number, n: Record<string, unknown>) => acc + Number(n.last_sps ?? 0),
    0,
  );
  const totalEvals = runs.reduce(
    (acc: number, r: Record<string, unknown>) => acc + Number(r.total_evals ?? 0),
    0,
  );
  const totalGames = runs.reduce(
    (acc: number, r: Record<string, unknown>) => acc + Number(r.total_games ?? 0),
    0,
  );

  return {
    summary: {
      active_runs: runs.filter((r: Record<string, unknown>) => r.status === "active").length,
      total_runs: runs.length,
      online_nodes: onlineNodes.length,
      total_nodes: nodes.length,
      approved_contributors: latestMetricsRes?.total_users ?? 0,
      live_sps: Math.round(liveSps * 10) / 10,
      total_evals: totalEvals,
      total_games: totalGames,
      registration_mode: settings.registration_mode,
      board_url: env.BOARD_URL || null,
      total_gpu_seconds: gpuSeconds,
      cost: estimateCost(settings, gpuSeconds),
      streaming_since: startedAt,
      server_time: new Date().toISOString(),
    },
    runs,
    nodes,
    leaderboard: leaderboardRes.results ?? [],
    games: GAME_CATALOG,
    notices: noticesRes.results ?? [],
    latest_sample: sampleRow
      ? {
          run_id: sampleRow.run_id,
          run_title: sampleRow.run_title,
          game: sampleRow.game,
          milestone: sampleRow.milestone,
          completed_at: sampleRow.completed_at,
          record: JSON.parse(sampleRow.record_json),
        }
      : null,
  };
}

async function getRunDetail(env: Env, runId: string) {
  const run = await env.DB.prepare(`SELECT * FROM training_runs WHERE id = ?`)
    .bind(runId)
    .first();
  if (!run) return null;

  const [settings, metricsRes, evalsRes, shardsRes, leasesRes, noticesRes, usageRes] = await Promise.all([
    getServiceSettings(env.DB),
    env.DB.prepare(
      `SELECT * FROM round_metrics WHERE run_id = ? ORDER BY round ASC`,
    )
      .bind(runId)
      .all(),
    env.DB.prepare(
      `SELECT e.*, p.display_name AS evaluator_owner
       FROM eval_results e
       LEFT JOIN user_profiles p ON p.user_id = e.user_id
       WHERE e.run_id = ?
       ORDER BY e.milestone ASC`,
    )
      .bind(runId)
      .all(),
    env.DB.prepare(
      `SELECT s.id, s.model_round, s.evals_spent, s.games_count, s.rows_count,
              s.status, s.quarantine_reason, s.consumed_in_round, s.created_at,
              n.node_name
       FROM selfplay_shards s
       LEFT JOIN worker_nodes n ON n.id = s.node_id
       WHERE s.run_id = ?
       ORDER BY s.created_at DESC
       LIMIT 40`,
    )
      .bind(runId)
      .all(),
    env.DB.prepare(
      `SELECT l.id, l.role, l.status, l.model_round, l.milestone,
              l.last_evals_done, l.last_games_done, l.last_sps,
              l.leased_at, l.heartbeat_at, n.node_name
       FROM task_leases l
       JOIN worker_nodes n ON n.id = l.node_id
       WHERE l.run_id = ? AND l.status = 'leased'
       ORDER BY l.leased_at DESC`,
    )
      .bind(runId)
      .all(),
    env.DB.prepare(
      `SELECT n.id, n.run_id, n.kind, n.round, n.body, n.occurred_at, n.created_at,
              p.display_name AS author_name
       FROM run_notices n
       LEFT JOIN user_profiles p ON p.user_id = n.author_user_id
       WHERE n.run_id = ?
       ORDER BY n.occurred_at DESC, n.id DESC LIMIT 100`,
    )
      .bind(runId)
      .all(),
    // 按租约计时，失败和超时的也算：过期租约只算到最后一次心跳。
    env.DB.prepare(
      `SELECT role, status, COUNT(*) AS leases,
              SUM(MAX(0, (julianday(CASE WHEN status = 'completed' OR status = 'failed' THEN completed_at ELSE heartbeat_at END)
                - julianday(leased_at)) * 86400.0)) AS seconds
       FROM task_leases WHERE run_id = ?
       GROUP BY role, status`,
    )
      .bind(runId)
      .all<{ role: string; status: string; leases: number; seconds: number }>(),
  ]);
  const usage = usageRes.results ?? [];
  const leaseSeconds = usage.reduce((a, u) => a + Number(u.seconds ?? 0), 0);

  return {
    run,
    metrics: metricsRes.results ?? [],
    evals: (evalsRes.results ?? []).map((e) => ({ ...e, matches: matchesForRow(e) })),
    recent_shards: shardsRes.results ?? [],
    active_leases: leasesRes.results ?? [],
    notices: noticesRes.results ?? [],
    usage: { lease_seconds: leaseSeconds, breakdown: usage, cost: estimateCost(settings, leaseSeconds) },
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    assertAuthSecret(env);
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const origin = new URL(env.BETTER_AUTH_URL).origin;

    // Better Auth handler (email/password, OAuth, RFC 8628 Device Flow)
    if (path.startsWith("/api/auth/")) {
      const auth = await createAuth(env);
      const response = await auth.handler(request);
      if (path === "/api/auth/device/token" && method === "POST") {
        return deviceTokenResponse(env, auth, request, response);
      }
      return response;
    }

    // Signed Blob Proxy / R2 Direct Fallback
    if (path.startsWith("/api/v1/blobs/")) {
      const encodedKey = path.slice("/api/v1/blobs/".length);
      const objectKey = decodeURIComponent(encodedKey);
      const op = url.searchParams.get("op");
      const exp = url.searchParams.get("exp");
      const sig = url.searchParams.get("sig");

      if (method === "PUT" && op === "put") {
        const ok = await verifyBlobSignature(env, "put", objectKey, exp, sig);
        if (!ok) {
          return Response.json({ error: "Invalid or expired upload signature" }, { status: 403 });
        }
        const buf = await request.arrayBuffer();
        await env.ARTIFACT_BUCKET.put(objectKey, buf);
        const sha256 = await sha256OfBuffer(buf);
        return Response.json({ ok: true, object_key: objectKey, size_bytes: buf.byteLength, sha256 });
      }
      if (method === "GET" && op === "get") {
        const ok = await verifyBlobSignature(env, "get", objectKey, exp, sig);
        if (!ok) {
          return Response.json({ error: "Invalid or expired download signature" }, { status: 403 });
        }
        const obj = await env.ARTIFACT_BUCKET.get(objectKey);
        if (!obj) return new Response("Not Found", { status: 404 });
        return new Response(obj.body, {
          headers: {
            "content-type": "application/octet-stream",
            "cache-control": "private, max-age=300",
          },
        });
      }
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    // Public read endpoints for website Dashboard & CLI status
    if (method === "GET" && path === "/api/v1/dashboard/overview") {
      return Response.json(await getDashboardOverview(env));
    }

    if (method === "GET" && path === "/api/v1/auth-meta") {
      const settings = await getServiceSettings(env.DB);
      const hasUsersRow = await env.DB.prepare('SELECT EXISTS(SELECT 1 FROM "user") AS ok').first<{ ok: number }>();
      return Response.json({
        registration_mode: settings.registration_mode,
        providers: enabledProviders(env),
        bootstrap_pending: (hasUsersRow?.ok ?? 0) === 0,
      });
    }

    if (method === "GET" && path === "/api/v1/games") {
      return Response.json({ games: GAME_CATALOG });
    }

    if (method === "GET" && path.startsWith("/api/v1/runs/")) {
      const runId = decodeURIComponent(path.slice("/api/v1/runs/".length));
      if (!runId || runId.includes("/")) {
        return Response.json({ error: "Invalid run id" }, { status: 400 });
      }
      const detail = await getRunDetail(env, runId);
      if (!detail) return Response.json({ error: "Run not found" }, { status: 404 });
      return Response.json(detail);
    }

    // Authenticated endpoints (Browser session or Bearer tengen_ API key)
    if (path.startsWith("/api/v1/")) {
      const auth = await createAuth(env);
      const authResult = await authenticate(request, env, auth);
      if (!authResult) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if ("retryAfter" in authResult) {
        return Response.json(
          { error: "rate_limited", retry_after: authResult.retryAfter },
          { status: 429, headers: { "retry-after": String(authResult.retryAfter) } },
        );
      }
      const identity = authResult;

      if (method === "GET" && path === "/api/v1/me") {
        const [{ results: myNodes }, { results: myKeys }, settings] = await Promise.all([
          env.DB.prepare(
            `SELECT * FROM worker_nodes WHERE user_id = ? ORDER BY last_seen_at DESC`,
          )
            .bind(identity.id)
            .all(),
          env.DB.prepare(
            `SELECT id, name, start, permissions, "expiresAt", "createdAt", "lastRequest"
             FROM apikey WHERE "referenceId" = ? ORDER BY "createdAt" DESC`,
          )
            .bind(identity.id)
            .all(),
          getServiceSettings(env.DB),
        ]);
        return Response.json({
          user: {
            id: identity.id,
            email: identity.email,
            name: identity.name,
            role: identity.profile.role,
            approval_status: identity.profile.approval_status,
            can_learn: identity.profile.can_learn === 1 || identity.profile.role === "admin",
            allowed_roles: identity.allowedRoles,
            evals_contributed: identity.profile.evals_contributed,
            games_contributed: identity.profile.games_contributed,
            eval_matches_contributed: identity.profile.eval_matches_contributed,
            gpu_seconds: identity.profile.gpu_seconds,
          },
          registration_mode: settings.registration_mode,
          nodes: myNodes ?? [],
          keys: myKeys ?? [],
        });
      }

      if (method === "POST" && path === "/api/v1/account/redeem-invite") {
        const body = await readJson<{ code?: string }>(request);
        const code = body?.code?.trim();
        if (!code) return Response.json({ error: "Invite code required" }, { status: 400 });
        const invite = await env.DB.prepare(
          `SELECT code, grants_learn, max_uses, used_count, expires_at
           FROM invite_codes WHERE code = ?`,
        )
          .bind(code)
          .first<{
            code: string;
            grants_learn: number;
            max_uses: number;
            used_count: number;
            expires_at: string | null;
          }>();
        if (
          !invite ||
          invite.used_count >= invite.max_uses ||
          (invite.expires_at && new Date(invite.expires_at).getTime() < Date.now())
        ) {
          return Response.json({ error: "Invalid or exhausted invite code" }, { status: 400 });
        }
        const nowIso = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE invite_codes SET used_count = used_count + 1 WHERE code = ? AND used_count < max_uses`,
          ).bind(invite.code),
          env.DB.prepare(
            `UPDATE user_profiles
             SET approval_status = 'approved',
                 can_learn = MAX(can_learn, ?),
                 invite_code_used = ?,
                 updated_at = ?
             WHERE user_id = ?`,
          ).bind(invite.grants_learn, invite.code, nowIso, identity.id),
        ]);
        await writeAudit(env.DB, identity.id, "account.redeem_invite", "invite_code", invite.code);
        return Response.json({ ok: true, approval_status: "approved" });
      }

      if (method === "POST" && path === "/api/v1/account/keys") {
        if (identity.keyId) {
          return Response.json({ error: "Browser session required to mint keys" }, { status: 403 });
        }
        if (identity.profile.approval_status !== "approved") {
          return Response.json({ error: "Account not yet approved" }, { status: 403 });
        }
        const body = await readJson<{ name?: string; expires_in_days?: number | null }>(request);
        const name = String(body?.name ?? "Tengen Worker Key").trim() || "Tengen Worker Key";
        const key = await createWorkerKey(
          auth,
          identity.id,
          identity.profile,
          name,
          body?.expires_in_days ?? 365,
        );
        return Response.json(
          { ...key, permissions: profilePermissions(identity.profile) },
          { status: 201 },
        );
      }

      if (method === "DELETE" && path.startsWith("/api/v1/account/keys/")) {
        if (identity.keyId) {
          return Response.json({ error: "Browser session required" }, { status: 403 });
        }
        const keyId = decodeURIComponent(path.slice("/api/v1/account/keys/".length));
        await env.DB.prepare('DELETE FROM apikey WHERE id = ? AND "referenceId" = ?')
          .bind(keyId, identity.id)
          .run();
        return Response.json({ ok: true });
      }

      // Worker protocol routes
      if (method === "POST" && path === "/api/v1/nodes/register") {
        const body = await readJson<{
          node_name: string;
          machine_fingerprint: string;
          roles: WorkerRole[];
          capabilities: Record<string, unknown>;
        }>(request);
        if (!body?.node_name || !body?.machine_fingerprint) {
          return Response.json({ error: "node_name and machine_fingerprint required" }, { status: 400 });
        }
        return Response.json(await registerNode(env, identity, body));
      }

      if (method === "POST" && path === "/api/v1/tasks/lease") {
        const body = await readJson<{
          node_id: string;
          roles: WorkerRole[];
          games: string[];
          run_id?: string | null;
          driver?: string;
        }>(request);
        if (!body?.node_id || !Array.isArray(body?.roles)) {
          return Response.json({ error: "Invalid lease request" }, { status: 400 });
        }
        const res = await leaseNextTask(env, origin, identity, body);
        return Response.json(res.body, { status: res.status });
      }

      const hbMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/heartbeat$/);
      if (method === "POST" && hbMatch) {
        const body = await readJson<{
          node_id: string;
          evals_done: number;
          games_done: number;
          sps: number;
        }>(request);
        if (!body?.node_id) return Response.json({ error: "node_id required" }, { status: 400 });
        const res = await heartbeatLease(env, identity, decodeURIComponent(hbMatch[1]), body);
        return Response.json(res.body, { status: res.status });
      }

      const compMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/complete$/);
      if (method === "POST" && compMatch) {
        const body = await readJson<{ node_id: string; report: Record<string, unknown> }>(request);
        if (!body?.node_id || !body?.report) {
          return Response.json({ error: "node_id and report required" }, { status: 400 });
        }
        const res = await completeLease(env, identity, decodeURIComponent(compMatch[1]), body);
        return Response.json(res.body, { status: res.status });
      }

      const failMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/fail$/);
      if (method === "POST" && failMatch) {
        const body = await readJson<{ node_id: string; error: string }>(request);
        if (!body?.node_id) return Response.json({ error: "node_id required" }, { status: 400 });
        const res = await failLease(env, identity, decodeURIComponent(failMatch[1]), body);
        return Response.json(res.body, { status: res.status });
      }

      // Admin-only routes
      if (path.startsWith("/api/v1/admin/")) {
        if (identity.keyId || identity.profile.role !== "admin") {
          return Response.json({ error: "admin_required" }, { status: 403 });
        }
        if (method === "GET" && path === "/api/v1/admin/state") {
          return Response.json(await getAdminState(env));
        }
        if (method === "PATCH" && path === "/api/v1/admin/settings") {
          const body = await readJson(request);
          return handleAdminSettingsPatch(env, identity, body ?? {});
        }
        const approveMatch = path.match(/^\/api\/v1\/admin\/users\/([^/]+)\/approve$/);
        if (method === "POST" && approveMatch) {
          const body = await readJson<{ approval_status?: "pending" | "approved" | "rejected" | "suspended"; can_learn?: boolean }>(request);
          return handleAdminUserApprove(
            env,
            identity,
            decodeURIComponent(approveMatch[1]),
            body ?? {},
          );
        }
        if (method === "POST" && path === "/api/v1/admin/invites") {
          const body = await readJson<{ note?: string; max_uses?: number; grants_learn?: boolean; code?: string }>(request);
          return handleAdminCreateInvite(env, identity, body ?? {});
        }
        if (method === "POST" && path === "/api/v1/admin/runs") {
          const body = await readJson(request);
          return handleAdminCreateRun(env, identity, body ?? {});
        }
        const noticeMatch = path.match(/^\/api\/v1\/admin\/runs\/([^/]+)\/notices$/);
        if (method === "POST" && noticeMatch) {
          const body = await readJson(request);
          return handleAdminCreateNotice(env, identity, decodeURIComponent(noticeMatch[1]), body ?? {});
        }
        const patchRunMatch = path.match(/^\/api\/v1\/admin\/runs\/([^/]+)$/);
        if (method === "PATCH" && patchRunMatch) {
          const body = await readJson(request);
          return handleAdminPatchRun(
            env,
            identity,
            decodeURIComponent(patchRunMatch[1]),
            body ?? {},
          );
        }
        const qNodeMatch = path.match(/^\/api\/v1\/admin\/nodes\/([^/]+)\/quarantine$/);
        if (method === "POST" && qNodeMatch) {
          const body = await readJson<{ quarantined?: boolean }>(request);
          return handleAdminNodeQuarantine(
            env,
            identity,
            decodeURIComponent(qNodeMatch[1]),
            body?.quarantined ?? true,
          );
        }
      }

      return Response.json({ error: "not_found" }, { status: 404 });
    }

    // Serve static frontend SPA (fallback to /index.html on client routes)
    if (SPA_ROUTES.has(path) || path.startsWith("/runs/")) {
      return env.ASSETS.fetch(new Request(new URL("/index.html", origin), request));
    }
    return env.ASSETS.fetch(request);
  },
};
