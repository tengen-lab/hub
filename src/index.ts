import { routePath } from "hono/route";
import { requestLog, newUsage, measuredDatabase, identify, safeError } from "./request-log";
import {exportTasks,exportRounds,exportEvaluations} from "./telemetry-export";
import { actorBackend } from "./telemetry";
import { cleanupStorage, getStorage, reconcileStorage } from "./storage-admin";
import { cachedPublic, invalidateRatings } from "./public-cache";
import { onlineSince } from "./timing";
import { resolveEvaluation } from "./eval-comparisons";
import { compareNodes } from "./node-comparisons";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import {
  getAdminState,
  handleAdminAudit,
  handleAdminCreateInvite,
  handleAdminCreateNotice,
  handleAdminCreateRun,
  handleAdminNodeQuarantine, handleAdminNodeRoles,
  handleAdminPatchRun,
  handleAdminSettingsPatch,
  releaseVerificationGate, releaseVerifiedAccount, retryEvaluation,
  handleAdminUserApprove,
} from "./admin";
import { writeAudit } from "./audit";
import {
  ADMIN_KEY_PERMISSIONS,
  assertAuthSecret,
  type Auth,
  authenticate,
  createAuth,
  createKey,
  deviceTokenResponse,
  enabledProviders,
  type Identity,
  profilePermissions,
} from "./auth";
import { getDashboardOverview, getRunDetail, getRunGames, getRunMetrics, getRunTiming } from "./dashboard";
import { getLibrary } from "./library";
import { archiveLadderGames, listLadderArchives } from "./ladder-archive";
import { getLadderTiers, setLadderTiers, activeLadderNodes, applyLadderPresence, canRunLadder, compareNodePresence, getLadderGames, getPublicLadder, ladderCheckpoints, leaseLadderPairs, releaseLadderLeases, pruneLadderActivity, renewLadderLeases, saveLadderResults, sweepExpiredLadderLeases } from "./public-ladder";
import { GAME_CATALOG } from "./games";
import { commitResume, completeLease, failLease, publishActorModel, heartbeatLease, leaseImport, leaseLookaheadLearn, leaseNextTask, listAccountPeers, prefetchLearnInputs, registerNode, releaseSessions, sweepExpiredLeases, type LeaseRequest } from "./scheduler";
import { getServiceSettings, shouldBootstrapFirstUserAdmin } from "./settings";
import { handleBlob } from "./storage";
import { downloadRelease } from "./releases";
import type { ApprovalStatus, Env, WorkerRole } from "./types";
import { requestUpload, sweepArtifacts, pruneTrainingHistory } from "./uploads";

type HubEnv = { Bindings: Env; Variables: { auth: Auth; identity: Identity; leaseReceivedAt: string } };

async function readJson<T = Record<string, unknown>>(request: Request): Promise<T | null> {
  try {
    const body=await request.json() as T;
    identify((body as {node_id?:unknown}|null)?.node_id);
    return body;
  } catch {
    return null;
  }
}

const app = new Hono<HubEnv>();

/** 这次部署的构建号（构建时的毫秒时间）。网页拿它和自己的比，发现服务器更新了就在下次换页时整页重载。 */
const HUB_BUILD = typeof __HUB_BUILD__ === "string" ? __HUB_BUILD__ : "0";
app.use("/api/*", async (c, next) => {
  await next();
  // 边缘缓存命中的响应头不能改，复制一份再加；构建号按当前在跑的这一版写，不跟缓存走
  c.res = new Response(c.res.body, c.res);
  c.res.headers.set("x-hub-build", HUB_BUILD);
});

app.onError((err, c) => {
  return c.json({ error: "internal_error" }, 500);
});

app.use(async(c,next)=>{
  const start=performance.now();
  await next();
  const stats=requestLog.getStore()!;
  const route=routePath(c);
  const lease=c.req.path.match(/^\/api\/v1\/tasks\/(lease_[a-f0-9]{14})\//)?.[1];
  identify(null,lease);
  if(c.res.status<300 && (stats.quiet||route==="/api/v1/tasks/:id/heartbeat") && Math.random()>=0.1)return;
  const {quiet,...usage}=stats;
  const entry={method:c.req.method,route,status:c.res.status,duration_ms:Math.round(performance.now()-start),...usage};
  if(c.res.status>=500)console.error({...entry,error:safeError(c.error)});
  else console.log(entry);
});

// 正式网址是 https 时，http 请求一律跳转；本地开发的正式网址是 http，不受影响。308 保留请求方法和正文。
app.use(async (c, next) => {
  const url = new URL(c.req.url);
  if (url.protocol === "http:" && c.env.BETTER_AUTH_URL?.startsWith("https://")) {
    url.protocol = "https:";
    return c.redirect(url.href, 308);
  }
  await next();
});

app.use("/api/*", async (c, next) => {
  assertAuthSecret(c.env);
  await next();
});

// ---------------------------------------------------------------- Better Auth（邮箱密码、OAuth、RFC 8628 设备授权）

app.all("/api/auth/*", async (c) => {
  const auth = await createAuth(c.env);
  const response = await auth.handler(c.req.raw);
  if (c.req.path === "/api/auth/device/token" && c.req.method === "POST") {
    return deviceTokenResponse(c.env, auth, c.req.raw, response);
  }
  return response;
});

// ---------------------------------------------------------------- 签名 Blob 代理（未配置 R2 直传时使用）

app.all("/api/v1/blobs/*", (c) => handleBlob(c.env, c.req.raw));

// ---------------------------------------------------------------- 公开只读

for (const path of ["/install.sh", "/releases/*"]) {
  app.all(path, c => downloadRelease(c.req.raw, c.env.RELEASES, c.executionCtx));
}

for (const path of ["/api/v1/dashboard/overview", "/api/v1/games", "/api/v1/runs/:id{.*}", "/api/v1/auth-meta", "/api/v1/ladder/*"]) {
  app.on("GET", path, async (c, next) => cachedPublic(c.req.raw, async () => { await next(); return c.res; }));
}

app.get("/api/v1/dashboard/overview", async (c) => c.json(await getDashboardOverview(c.env)));

app.get("/api/v1/auth-meta", async (c) => {
  const [settings, users] = await Promise.all([
    getServiceSettings(c.env.DB),
    c.env.DB.prepare('SELECT EXISTS(SELECT 1 FROM "user") AS ok').first<{ ok: number }>(),
  ]);
  return c.json({
    registration_mode: settings.registration_mode,
    providers: enabledProviders(c.env),
    bootstrap_pending: shouldBootstrapFirstUserAdmin(c.env) && (users?.ok ?? 0) === 0,
    email_verification_required: (c.env.REQUIRE_EMAIL_VERIFICATION ?? "").toLowerCase() === "true",
  });
});

app.get("/api/v1/games", (c) => c.json({ games: GAME_CATALOG }));

app.get("/api/v1/runs/:id/metrics/:from{\\d{1,9}}/:to{\\d{1,9}}", async (c) => {
  const { id, from, to } = c.req.param();
  const part = await getRunMetrics(c.env, id, Number(from), Number(to));
  return part ? c.json(part) : c.json({ error: "Run not found" }, 404);
});

app.get("/api/v1/runs/:id/timing", async (c) => {
  const timing = await getRunTiming(c.env, c.req.param("id"));
  return timing ? c.json(timing) : c.json({ error: "Run not found" }, 404);
});

// 分页起点写在路径里（/games/before/48）：边缘缓存不看查询参数，放在 ? 后面会让每一页都读到第一页
for (const path of ["/api/v1/runs/:id/games", "/api/v1/runs/:id/games/:milestone{\\d{1,9}}", "/api/v1/runs/:id/games/before/:before{\\d{1,9}}"]) {
  app.get(path, async (c) => {
    const { id, milestone, before } = c.req.param() as { id: string; milestone?: string; before?: string };
    const games = await getRunGames(c.env, id, milestone !== undefined ? { milestone: Number(milestone) } : { before: before === undefined ? undefined : Number(before) });
    return games ? c.json(games) : c.json({ error: "Run not found" }, 404);
  });
}

app.get("/api/v1/runs/:id{.*}", async (c) => {
  const runId = c.req.param("id");
  if (!runId || runId.includes("/")) return c.json({ error: "Invalid run id" }, 400);
  const detail = await getRunDetail(c.env, runId);
  return detail ? c.json(detail) : c.json({ error: "Run not found" }, 404);
});

app.get("/api/v1/ladder/archives/:game", async (c) => {
  const game = c.req.param("game");
  if (!GAME_CATALOG.some((g) => g.game_id === game)) return c.json({ error: "unknown_game" }, 404);
  const archives = await listLadderArchives(c.env, new URL(c.env.BETTER_AUTH_URL).origin, game);
  return c.json({ game, archives });
});

app.get("/api/v1/ladder/:game", async (c) => {
  const ladder = await getPublicLadder(c.env, c.req.param("game"));
  return ladder ? c.json(ladder) : c.json({ error: "Ladder not found" }, 404);
});

app.get("/api/v1/ladder/library/:game/:kind/:result/:ending/:opponent/:page", async (c) => {
  const library = await getLibrary(c.env, c.req.param());
  return library ? c.json(library) : c.json({ error: "invalid_filter" }, 400);
});

app.get("/api/v1/ladder/games/:a/:b", async (c) => c.json({ games: await getLadderGames(c.env, c.req.param("a"), c.req.param("b")) }));

// ---------------------------------------------------------------- 以下都要登录（浏览器会话或 tengen_ API Key）

app.use("/api/v1/tasks/lease", async (c, next) => {
  c.set("leaseReceivedAt", new Date().toISOString());
  await next();
});

app.use("/api/v1/*", async (c, next) => {
  const auth = await createAuth(c.env);
  const result = await authenticate(c.req.raw, c.env, auth);
  if (!result) return c.json({ error: "unauthorized" }, 401);
  c.set("auth", auth);
  c.set("identity", result);
  await next();
});

app.get("/api/v1/me", async (c) => {
  const identity = c.get("identity");
  const { profile } = identity;
  const [nodes, ladderNodes, keys, settings] = await Promise.all([
    c.env.DB.prepare(`SELECT *, capabilities_json->>'$.actor_backend' AS actor_backend, CASE WHEN last_seen_at<?2 AND status<>'quarantined' THEN 'offline' ELSE status END AS effective_status FROM node_presence WHERE user_id = ?1 ORDER BY last_seen_at DESC`)
      .bind(identity.id,onlineSince())
      .all<Record<string, unknown> & { id: string; user_id: string; effective_status: string; current_role: string | null; current_run_id: string | null; wait_reason: string | null; last_seen_at: string }>(),
    activeLadderNodes(c.env.DB),
    c.env.DB.prepare(
      `SELECT id, name, start, permissions, "expiresAt", "createdAt", "lastRequest"
       FROM apikey WHERE "referenceId" = ? ORDER BY "createdAt" DESC`,
    )
      .bind(identity.id)
      .all(),
    getServiceSettings(c.env.DB),
  ]);
  return c.json({
    user: {
      id: identity.id,
      email: identity.email,
      name: identity.name,
      role: profile.role,
      approval_status: profile.approval_status,
      can_learn: profile.can_learn === 1 || profile.role === "admin",
      can_evaluate: profile.can_evaluate === 1 || profile.role === "admin",
      verification_reason: profile.verification_reason,
      allowed_roles: profile.verification_reason ? [] : identity.allowedRoles,
      evals_contributed: profile.evals_contributed,
      games_contributed: profile.games_contributed,
      eval_matches_contributed: profile.eval_matches_contributed,
      gpu_seconds: profile.gpu_seconds,
    },
    registration_mode: settings.registration_mode,
    nodes: nodes.results
      .map(({ effective_status, ...n }) =>
        applyLadderPresence({ ...n, actor_backend: actorBackend(n.actor_backend), status: effective_status }, ladderNodes, identity.id),
      )
      .sort(compareNodePresence),
    keys: keys.results ?? [],
  });
});

app.post("/api/v1/account/redeem-invite", async (c) => {
  const identity = c.get("identity");
  // 停用和拒绝是管理员的决定，不能靠邀请码自己恢复
  if (identity.profile.approval_status !== "pending") {
    return c.json({ error: "Only accounts awaiting approval can redeem an invite" }, 403);
  }
  const body = await readJson<{ code?: string }>(c.req.raw);
  const code = body?.code?.trim();
  if (!code) return c.json({ error: "Invite code required" }, 400);
  const invite = await c.env.DB.prepare(
    `SELECT code, grants_learn, max_uses, used_count, expires_at FROM invite_codes WHERE code = ?`,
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
    return c.json({ error: "Invalid or exhausted invite code" }, 400);
  }
  const nowIso = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE invite_codes SET used_count = used_count + 1 WHERE code = ? AND used_count < max_uses`,
    ).bind(invite.code),
    c.env.DB.prepare(
      `UPDATE user_profiles
       SET approval_status = 'approved',
           can_learn = MAX(can_learn, ?),
           invite_code_used = ?,
           updated_at = ?
       WHERE user_id = ? AND approval_status = 'pending'`,
    ).bind(invite.grants_learn, invite.code, nowIso, identity.id),
  ]);
  await writeAudit(c.env.DB, identity, "account.redeem_invite", "invite_code", invite.code);
  return c.json({ ok: true, approval_status: "approved" });
});

app.post("/api/v1/account/keys", async (c) => {
  const identity = c.get("identity");
  if (identity.keyId) return c.json({ error: "Browser session required to mint keys" }, 403);
  if (identity.profile.approval_status !== "approved") {
    return c.json({ error: "Account not yet approved" }, 403);
  }
  const body = await readJson<{ kind?: string; name?: string; expires_in_days?: number | null }>(c.req.raw);
  const kind = body?.kind ?? "worker";
  if (kind !== "worker" && kind !== "admin") return c.json({ error: "kind must be worker or admin" }, 400);
  if (kind === "admin" && !identity.canManage) return c.json({ error: "admin_required" }, 403);
  const days = body?.expires_in_days ?? (kind === "admin" ? 90 : 365);
  if (kind === "admin" && (!Number.isInteger(days) || days < 1 || days > 365)) {
    return c.json({ error: "expires_in_days must be an integer in 1..365" }, 400);
  }
  const fallbackName = kind === "admin" ? "Tengen Admin Key" : "Tengen Worker Key";
  const name = String(body?.name ?? "").trim() || fallbackName;
  const permissions = kind === "admin" ? ADMIN_KEY_PERMISSIONS : profilePermissions(identity.profile);
  const key = await createKey(c.get("auth"), identity.id, permissions, name, days);
  await writeAudit(c.env.DB, identity, "account.key.create", "apikey", key.id, { kind, name });
  return c.json(key, 201);
});

app.delete("/api/v1/account/keys/:id", async (c) => {
  const identity = c.get("identity");
  if (identity.keyId) return c.json({ error: "Browser session required" }, 403);
  const id = c.req.param("id");
  const { meta } = await c.env.DB.prepare('DELETE FROM apikey WHERE id = ? AND "referenceId" = ?')
    .bind(id, identity.id)
    .run();
  if (meta.changes) await writeAudit(c.env.DB, identity, "account.key.revoke", "apikey", id);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- tengen 客户端协议（与 engine/crates/tengen-protocol 对应）

const workerOnly = createMiddleware<HubEnv>(async (c, next) => {
  const { keyId, canManage } = c.get("identity");
  if (keyId && canManage) return c.json({ error: "Admin keys cannot run worker tasks" }, 403);
  await next();
});

app.use("/api/v1/nodes/*", workerOnly);
app.use("/api/v1/tasks/*", workerOnly);
app.use("/api/v1/sessions/*", workerOnly);

app.get("/api/v1/nodes/peers", async (c) => {
  const identity = c.get("identity");
  if (identity.profile.approval_status !== "approved" || Boolean(identity.profile.verification_reason)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const excludeNodeId = c.req.query("node_id") || null;
  const peers = await listAccountPeers(c.env.DB, identity.id, excludeNodeId);
  requestLog.getStore()!.quiet = true;
  return c.json({ peers });
});

app.post("/api/v1/nodes/register", async (c) => {
  const body = await readJson<{
    node_name: string;
    machine_fingerprint: string;
    roles: WorkerRole[];
    capabilities: Record<string, unknown>;
  }>(c.req.raw);
  if (!body?.node_name || !body?.machine_fingerprint) {
    return c.json({ error: "node_name and machine_fingerprint required" }, 400);
  }
  const registered = await registerNode(c.env, c.get("identity"), body);
  if ("node_id" in registered) identify(registered.node_id);
  return "error" in registered ? c.json(registered, 426) : c.json(registered);
});

app.post("/api/v1/tasks/import",async c=>{
  const body=await readJson(c.req.raw);
  if(typeof body?.node_id!=="string"||typeof body.run_id!=="string")return c.json({error:"node_id and run_id required"},400);
  const result=await leaseImport(c.env,c.get("identity"),body.node_id,body.run_id);
  identify(body.node_id,(result.body.lease as {lease_id?:string}|undefined)?.lease_id);
  return Response.json(result.body,{status:result.status});
});

function validExcludedRuns(value: unknown) {
  return value === undefined || (Array.isArray(value) && value.length <= 100 && value.every(id => typeof id === "string"));
}

const validFinalizingLease = (value: unknown) => value == null || (typeof value === "string" && value.length <= 64);

app.post("/api/v1/tasks/lease", async (c) => {
  const body = await readJson<LeaseRequest>(c.req.raw);
  if (!body?.node_id || !Array.isArray(body.roles) || !Array.isArray(body.games)) return c.json({ error: "Invalid lease request" }, 400);
  if (!validExcludedRuns(body.exclude_runs)) return c.json({ error: "invalid_exclude_runs" }, 400);
  if (!validFinalizingLease(body.finalizing_lease_id)) return c.json({ error: "invalid_finalizing_lease_id" }, 400);
  const origin = new URL(c.env.BETTER_AUTH_URL).origin;
  const res = await leaseNextTask(c.env, origin, c.get("identity"), body, null, c.get("leaseReceivedAt"));
  const lease=res.body.lease as {lease_id?:string}|null;
  identify(body.node_id,lease?.lease_id);
  if(res.status===200 && lease===null) requestLog.getStore()!.quiet=true;
  return Response.json(res.body, { status: res.status });
});

// 学习预领下一轮（v14）：常驻会话上的学习租约快训完时领下一轮，上一轮在后台交单。
app.post("/api/v1/tasks/:id/lookahead", async (c) => {
  const body = await readJson<{ node_id?: string; accepted_rows?: unknown; planned_samples?: unknown }>(c.req.raw);
  if (typeof body?.node_id !== "string" || !body.node_id) return c.json({ error: "node_id required" }, 400);
  const res = await leaseLookaheadLearn(c.env, new URL(c.env.BETTER_AUTH_URL).origin, c.get("identity"), c.req.param("id"),
    { ...body, node_id: body.node_id });
  const lease = res.body.lease as { lease_id?: string } | null | undefined;
  identify(body.node_id, lease?.lease_id);
  if (res.status === 200 && lease === null) requestLog.getStore()!.quiet = true;
  return Response.json(res.body, { status: res.status });
});

app.post("/api/v1/tasks/:id/heartbeat", async (c) => {
  const body = await readJson<{ node_id: string; evals_done: number; games_done: number; sps: number }>(
    c.req.raw,
  );
  if (!body?.node_id) return c.json({ error: "node_id required" }, 400);
  const res = await heartbeatLease(c.env, c.get("identity"), c.req.param("id"), body);
  return Response.json(res.body, { status: res.status });
});

app.post("/api/v1/tasks/:id/prefetch", async (c) => {
  const body = await readJson<{ node_id?: string }>(c.req.raw);
  if (typeof body?.node_id !== "string" || !body.node_id) return c.json({ error: "node_id required" }, 400);
  const origin = new URL(c.env.BETTER_AUTH_URL).origin;
  const res = await prefetchLearnInputs(c.env, origin, c.get("identity"), c.req.param("id"), body.node_id);
  if (res.status === 200) requestLog.getStore()!.quiet = true;
  return Response.json(res.body, { status: res.status });
});

app.post("/api/v1/tasks/:id/uploads", async (c) =>
  requestUpload(
    c.env,
    new URL(c.env.BETTER_AUTH_URL).origin,
    c.get("identity"),
    c.req.param("id"),
    (await readJson(c.req.raw)) ?? {},
  ),
);

// 延后发布的权重传完后发布（docs/learner-pipeline.md）。
app.post("/api/v1/tasks/:id/publish", async (c) => {
  const body = await readJson<{ node_id?: string; timings?: unknown }>(c.req.raw);
  if (typeof body?.node_id !== "string" || !body.node_id) return c.json({ error: "node_id required" }, 400);
  const res = await publishActorModel(c.env, c.get("identity"), c.req.param("id"), body.node_id, body.timings);
  return Response.json(res.body, { status: res.status });
});

app.post("/api/v1/tasks/:id/resume", async (c) => {
  const body = await readJson<{ node_id?: string; replay_chunks?: unknown }>(c.req.raw);
  if (typeof body?.node_id !== "string" || !body.node_id) return c.json({ error: "node_id required" }, 400);
  const res = await commitResume(c.env, c.get("identity"), c.req.param("id"), body.node_id, body.replay_chunks);
  return Response.json(res.body, { status: res.status });
});

app.post("/api/v1/tasks/:id/complete", async (c) => {
  const body = await readJson<{ node_id: string; report: Record<string, unknown>; next?: LeaseRequest | null }>(c.req.raw);
  if (!body?.node_id || !body?.report) return c.json({ error: "node_id and report required" }, 400);
  if(body.report.kind==="import_done" && body.next!=null)return c.json({error:"import_next_must_be_null"},400);
  if (body.next && (body.next.node_id !== body.node_id || !Array.isArray(body.next.roles) || !Array.isArray(body.next.games))) {
    return c.json({ error: "invalid_next_request" }, 400);
  }
  if (!validExcludedRuns(body.next?.exclude_runs)) return c.json({ error: "invalid_exclude_runs" }, 400);
  if (!validFinalizingLease(body.next?.finalizing_lease_id)) return c.json({ error: "invalid_finalizing_lease_id" }, 400);
  const identity = c.get("identity");
  const res = await completeLease(c.env, identity, c.req.param("id"), body);
  let requested = body.next;
  if (res.status !== 200) {
    // A competing completion can finish between our first read and artifact validation.
    const done = await c.env.DB.prepare("SELECT payload_json FROM task_leases WHERE id=? AND node_id=? AND user_id=? AND status='completed'")
      .bind(c.req.param("id"),body.node_id,identity.id).first<{payload_json:string}>();
    if (!done) return Response.json(res.body, {status: res.status});
    requested = JSON.parse(done.payload_json).next_request;
  } else if (body.report.kind === "verify_eval_done" || body.report.kind === "eval_done") {
    const runId = await c.env.DB.prepare("SELECT run_id FROM task_leases WHERE id=?").bind(c.req.param("id")).first<string>("run_id");
    if (runId) await invalidateRatings(c.req.url,runId);
  }
  const next = requested ? await leaseNextTask(c.env, new URL(c.env.BETTER_AUTH_URL).origin, identity, requested, c.req.param("id")) : null;
  return c.json({ ...(res.status === 200 ? res.body : {ok:true}), next: next?.status === 200 ? next.body : null });
});

app.post("/api/v1/tasks/:id/fail", async (c) => {
  const body = await readJson<{ node_id: string; error: string }>(c.req.raw);
  if (!body?.node_id) return c.json({ error: "node_id required" }, 400);
  const res = await failLease(c.env, c.get("identity"), c.req.param("id"), body);
  return Response.json(res.body, { status: res.status });
});

app.post("/api/v1/sessions/release", async (c) => {
  const body = await readJson<{
    node_id?: string;
    run_ids?: string[];
    sessions?: { run_id: string; session_id: string; epoch: number; round: number }[];
  }>(c.req.raw);
  if (typeof body?.node_id !== "string" || !body.node_id) return c.json({ error: "node_id required" }, 400);
  const res = await releaseSessions(c.env, c.get("identity"), {
    node_id: body.node_id,
    run_ids: body.run_ids,
    sessions: body.sessions,
  });
  return Response.json(res.body, { status: res.status });
});

// ---------------------------------------------------------------- 公开天梯的对局机：用有评测权限的节点密钥

app.use("/api/v1/ladder-runner/*", workerOnly, async (c, next) => {
  if (!canRunLadder(c.get("identity"))) return c.json({ error: "evaluator_required" }, 403);
  await next();
});

app.get("/api/v1/ladder-runner/checkpoints/:game", async (c) =>
  c.json(await ladderCheckpoints(c.env, new URL(c.env.BETTER_AUTH_URL).origin, c.req.param("game"))),
);

app.post("/api/v1/ladder-runner/lease", async (c) =>
  leaseLadderPairs(c.env, new URL(c.env.BETTER_AUTH_URL).origin, c.get("identity"), (await readJson(c.req.raw)) ?? {}),
);

app.post("/api/v1/ladder-runner/lease/renew", async (c) =>
  renewLadderLeases(c.env, c.get("identity"), (await readJson(c.req.raw)) ?? {}),
);

app.post("/api/v1/ladder-runner/lease/release", async (c) =>
  releaseLadderLeases(c.env, c.get("identity"), (await readJson(c.req.raw)) ?? {}),
);

app.post("/api/v1/ladder-runner/results", async (c) => saveLadderResults(c.env, (await readJson(c.req.raw)) ?? {}));

// ---------------------------------------------------------------- 管理：管理员的网页登录或管理密钥；领任务的密钥不行。用法见 docs/admin-api.md

const adminOnly = createMiddleware<HubEnv>(async (c, next) => {
  if (!c.get("identity").canManage) return c.json({ error: "admin_required" }, 403);
  await next();
});

app.use("/api/v1/admin/*", adminOnly);

app.get("/api/v1/admin/runs/:id/telemetry",c=>exportRounds(c.env.DB,c.req.param("id"),new URL(c.req.url).searchParams));
app.get("/api/v1/admin/runs/:id/evaluations",c=>exportEvaluations(c.env.DB,c.req.param("id"),new URL(c.req.url).searchParams));
app.get("/api/v1/admin/telemetry/tasks",c=>exportTasks(c.env.DB,new URL(c.req.url).searchParams));

app.get("/api/v1/admin/storage", async (c) => c.json(await getStorage(c.env)));
app.post("/api/v1/admin/storage/cleanup", async (c) => cleanupStorage(c.env,c.get("identity"),(await readJson(c.req.raw))??{}));

app.post("/api/v1/admin/ladder/archive", async (c) => {
  const rawText = await c.req.text();
  let body: { game?: unknown; retention_days?: unknown; max_games?: unknown } = {};
  if (rawText.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawText);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return c.json({ error: "invalid_json" }, 400);
      }
      body = parsed as { game?: unknown; retention_days?: unknown; max_games?: unknown };
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
  }
  if (body.game !== undefined && (typeof body.game !== "string" || !GAME_CATALOG.some((g) => g.game_id === body.game))) {
    return c.json({ error: "unknown_game" }, 400);
  }
  if (body.retention_days !== undefined && (!Number.isInteger(body.retention_days) || (body.retention_days as number) < 1 || (body.retention_days as number) > 3650)) {
    return c.json({ error: "invalid_retention_days" }, 400);
  }
  if (body.max_games !== undefined && (!Number.isInteger(body.max_games) || (body.max_games as number) < 1 || (body.max_games as number) > 500)) {
    return c.json({ error: "invalid_max_games" }, 400);
  }
  const summary = await archiveLadderGames(c.env, {
    game: body.game as string | undefined,
    retentionDays: body.retention_days as number | undefined,
    maxGames: body.max_games as number | undefined,
  });
  await writeAudit(c.env.DB, c.get("identity"), "admin.ladder.archive", "ladder", (body.game as string | undefined) ?? "all", {
    retention_days: body.retention_days ?? null,
    max_games: body.max_games ?? null,
    archived_games: summary.archived_games,
    pruned_games: summary.pruned_games,
    pinned_games: summary.pinned_games,
    chunks: summary.chunks.length,
    skipped_locked: summary.skipped_locked,
  });
  return c.json({ ok: true, ...summary });
});

app.get("/api/v1/admin/ladder/:game/tiers", async (c) => {
  const game = c.req.param("game");
  if (!GAME_CATALOG.some((g) => g.game_id === game)) return c.json({ error: "unknown_game" }, 400);
  return c.json(await getLadderTiers(c.env, game));
});
app.put("/api/v1/admin/ladder/:game/tiers", async (c) => {
  const game = c.req.param("game");
  if (!GAME_CATALOG.some((g) => g.game_id === game)) return c.json({ error: "unknown_game" }, 400);
  return setLadderTiers(c.env, c.get("identity"), game, await readJson(c.req.raw));
});

app.get("/api/v1/admin/state", async (c) => c.json(await getAdminState(c.env)));

app.get("/api/v1/admin/audit", async (c) => handleAdminAudit(c.env, c.req.query()));

app.patch("/api/v1/admin/settings", async (c) =>
  handleAdminSettingsPatch(c.env, c.get("identity"), (await readJson(c.req.raw)) ?? {}),
);

app.post("/api/v1/admin/users/:id/approve", async (c) => {
  const body = await readJson<{ approval_status?: ApprovalStatus; can_learn?: boolean; can_evaluate?: boolean }>(c.req.raw);
  return handleAdminUserApprove(c.env, c.get("identity"), c.req.param("id"), body ?? {});
});

app.post("/api/v1/admin/invites", async (c) => {
  const body = await readJson<{ note?: string; max_uses?: number; grants_learn?: boolean; code?: string }>(
    c.req.raw,
  );
  return handleAdminCreateInvite(c.env, c.get("identity"), body ?? {});
});

app.post("/api/v1/admin/runs", async (c) =>
  handleAdminCreateRun(c.env, c.get("identity"), (await readJson(c.req.raw)) ?? {}),
);

app.patch("/api/v1/admin/runs/:id", async (c) =>
  handleAdminPatchRun(c.env, c.get("identity"), c.req.param("id"), (await readJson(c.req.raw)) ?? {}),
);

app.post("/api/v1/admin/runs/:id/notices", async (c) =>
  handleAdminCreateNotice(c.env, c.get("identity"), c.req.param("id"), (await readJson(c.req.raw)) ?? {}),
);

app.post("/api/v1/admin/verification/release", (c) => releaseVerificationGate(c.env, c.get("identity")));
app.post("/api/v1/admin/users/:id/verification/release", (c) => releaseVerifiedAccount(c.env, c.get("identity"), c.req.param("id")));
app.post("/api/v1/admin/evaluations/:id/retry", (c) => retryEvaluation(c.env, c.get("identity"), Number(c.req.param("id"))));

app.post("/api/v1/admin/evaluations/:id/resolve", async (c) => {
  const body = await readJson<{ decision?: unknown }>(c.req.raw);
  const id=Number(c.req.param("id"));
  const result=await resolveEvaluation(c.env.DB,c.get("identity"),id,body?.decision);
  if (result.ok) {
    const run=await c.env.DB.prepare("SELECT run_id FROM eval_results WHERE id=?").bind(id).first<string>("run_id");
    if (run) await invalidateRatings(c.req.url,run);
  }
  return result;
});

app.post("/api/v1/admin/nodes/:id/quarantine", async (c) => {
  const body = await readJson<{ quarantined?: boolean }>(c.req.raw);
  return handleAdminNodeQuarantine(c.env, c.get("identity"), c.req.param("id"), body?.quarantined ?? true);
});

app.patch("/api/v1/admin/nodes/:id/roles", async (c) =>
  handleAdminNodeRoles(c.env, c.get("identity"), c.req.param("id"), await readJson(c.req.raw)));

// ---------------------------------------------------------------- 其余

app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));

// 页面和 /assets/ 以外的静态文件：交给静态文件服务，找不到的路径由它返回 index.html。
app.notFound((c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch(request:Request,env:Env,ctx?:ExecutionContext) {
    return requestLog.run(newUsage(),()=>app.fetch(request,{...env,DB:measuredDatabase(env.DB)},ctx));
  },
  async scheduled(_event, env) {
    const now=_event.scheduledTime || Date.now();
    await reconcileStorage(env,now,new Date(now).getUTCHours()===0);
    await Promise.all([
      sweepExpiredLeases(env.DB),
      sweepExpiredLadderLeases(env.DB, now)
        .then(() => pruneLadderActivity(env.DB, now))
        .catch((err) => {
          console.error("ladder lease sweep failed:", err);
        }),
    ]);
    const [deleted, archived] = await Promise.all([
      sweepArtifacts(env, now),
      // 每天 UTC 01:00 归档一次（与 UTC 00:00 的存储盘点错峰），避免每小时生成过多碎块。
      new Date(now).getUTCHours() === 1
        ? archiveLadderGames(env, { now }).catch((err) => {
            console.error("ladder archive failed:", err);
            return null;
          })
        : Promise.resolve(null),
      compareNodes(env.DB),
    ]);
    await pruneTrainingHistory(env.DB, now);
    if (deleted) console.log(`artifact sweep: deleted ${deleted}`);
    if (archived?.archived_games) console.log(`ladder archive: archived ${archived.archived_games}, pruned ${archived.pruned_games}, pinned ${archived.pinned_games}`);
  },
} satisfies ExportedHandler<Env>;
