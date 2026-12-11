import { isDeepStrictEqual } from "node:util";
import { requiredClientVersionForOverrides } from "./admin";
import { cleanPublishTimings, cleanTimings, diagnostic, summarizeActors, versions, type TaskTelemetry } from "./telemetry";
import {
  CONTACT_TTL_SEC,
  HEARTBEAT_INTERVAL_SEC,
  LEARN_HEARTBEAT_INTERVAL_SEC,
  LEARN_LEASE_TTL_SEC,
  RESUME_INTERVAL_MS,
  SEEN_INTERVAL_SEC,
  SESSION_SEEN_INTERVAL_SEC,
  onlineSince,
  sessionOnlineSince,
} from "./timing";
import { pendingSupply, runSupply } from "./supply";
import {
  DEFAULT_FULL_SEARCH_PROB,
  DEFAULT_MAX_EVALS,
  Z95_ONE_SIDED,
  budgetRowsScaleFactor,
  effectiveEvalsFast,
  effectiveEvalsFull,
  shouldPromoteHorizontal,
  supportsBudgetProbe,
  wilsonOneSidedLcb95,
} from "./auto-budget";
import {
  evalSliceId,
  finalizeReadySlicedEvaluations,
  maybeBudgetProbeStatement,
  tryFinalizeSlicedEvaluation,
  type SliceResultCache,
} from "./eval-slices";
import type { EvalMatch } from "./strength";
import { TARGET_SHARD_SEC, learnerCanPlay, neededRows, learnerGapEvals, learnerRetryDelay, retryDelay } from "./dispatch";
import {
  EVAL_YIELD_MAX_WAIT_SEC,
  canCoRunActorWithSession,
  computeGpuSpeedPriors,
  planEvaluation,
  planLearner,
  supportsNativeCudaSelfPlay,
  type ClusterNode,
  type GpuSpeedPriors,
  type LearnerPlan,
  type SpeedSampleRow,
} from "./planner";
import { HANDOVER_MIN_CLIENT_VERSION, rollbackIfUnavailable, type LiveSession } from "./checkpoints";
import { compareEvaluations, scheduleRepeat } from "./eval-comparisons";
import { milestonePairCounts, type InternalResult } from "./eval-opponents";
import type { Identity } from "./auth";
import { auditStatement, writeAudit } from "./audit";
import { GAME_CATALOG } from "./games";
import { issueBlobDownloadUrl } from "./storage";
import { readEvalReport, recordVerdicts, shardVerdicts, assessEvidence, validEvidence, validReason, type EvalOpponent, type OfferedShard } from "./verification";
import type { Env, TrainingRunRow, VerificationMode, WorkerRole } from "./types";
import { activeLadderNodes } from "./public-ladder";
import { AUDIT_BATCH_SHARDS, AUDIT_DEFER_MS, auditBatchSql, auditDeferral, isVerificationExempt, LEGACY_SHARD_FORMAT, readableShardFormats, readableSql, ROOT_OUTPUTS_MIN_CLIENT_VERSION, ROOT_OUTPUTS_SHARD_FORMAT, settleAudit, trustedShard } from "./shard-audit";
import { checkUploads, DELTA_ANCHOR_INTERVAL, learnerFollowUpAllowed, resolveReplayChunks, type LeaseRef, type UploadRow, MAX_ACTIVE_LEASES_PER_USER } from "./uploads";

const DELTA_MIN_CLIENT_VERSION = 11;
/** 支持对弈后台收尾、旁路抽检和学习预领下一轮的客户端版本。 */
export const PIPELINE_MIN_CLIENT_VERSION = 14;


/** target_rounds 为 0 表示一直训，直到管理员暂停或归档。 */
const hasMoreRounds = (run: TrainingRunRow) => run.target_rounds === 0 || run.current_round < run.target_rounds;

/** 随机落子的试跑客户端只给 mini 规格的流程验证线，免得把随机棋谱交进正式训练。 */
const SMOKE_DRIVER = "rust_rollout";
const SMOKE_ARM = "mini";

const expireLease = "UPDATE task_leases SET status='expired',payload_json='{}',completed_at=? WHERE status='leased' AND ";

export async function sweepExpiredLeases(db: D1Database): Promise<void> {
  const now = new Date().toISOString();
  await db.prepare(expireLease + "user_id IN (SELECT user_id FROM user_profiles) AND expires_at<=?").bind(now,now).run();
  await finalizeReadySlicedEvaluations(db, now);
}

export interface AccountPeer {
  node_id: string;
  node_name: string;
  addrs: string[];
}

function validPeerAddrs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const addr = item.trim();
    if (!addr || addr.length > 96 || /\s/.test(addr) || addr.includes("://") || addr.includes("/")) continue;
    // Accept IPv4:port, [IPv6]:port, or hostname:port
    const m = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+):(\d{1,5})$/.exec(addr);
    if (!m) continue;
    const port = Number(m[1]);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) continue;
    if (!out.includes(addr)) out.push(addr);
    if (out.length >= 8) break;
  }
  return out;
}

export async function listAccountPeers(
  db: D1Database,
  userId: string,
  excludeNodeId?: string | null,
): Promise<AccountPeer[]> {
  const { results } = await db
    .prepare(
      `SELECT id, node_name, capabilities_json
       FROM worker_nodes
       WHERE user_id = ? AND status <> 'quarantined' AND last_seen_at >= ?
       ORDER BY last_seen_at DESC
       LIMIT 32`,
    )
    .bind(userId, onlineSince())
    .all<{ id: string; node_name: string; capabilities_json: string }>();
  const peers: AccountPeer[] = [];
  for (const row of results) {
    if (excludeNodeId && row.id === excludeNodeId) continue;
    const caps = safeJsonParse(row.capabilities_json);
    const addrs = validPeerAddrs(caps.p2p_addrs);
    if (addrs.length > 0) {
      peers.push({ node_id: row.id, node_name: row.node_name, addrs });
    }
  }
  return peers;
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
  // 声明了可读格式就按 readableShardFormats 规范化后入库，SQL 直接读 capabilities_json（nodeFormatsSql）时和这里同一结果；没声明的留空，两边都按旧格式。
  if (body.capabilities && "shard_formats" in body.capabilities) {
    body = { ...body, capabilities: { ...body.capabilities, shard_formats: readableShardFormats(body.capabilities) } };
  }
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

  const peers = await listAccountPeers(env.DB, identity.id, nodeId!);
  return {
    node_id: nodeId!,
    owner_user_id: identity.id,
    owner_name: identity.name,
    approval_status: identity.profile.approval_status,
    can_learn: identity.profile.can_learn === 1 || identity.profile.role === "admin",
    can_evaluate: identity.profile.can_evaluate === 1 || identity.profile.role === "admin",
    allowed_roles: identity.profile.verification_reason ? [] : identity.allowedRoles,
    peers,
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
    epoch: run.epoch,
    target_rounds: run.target_rounds,
    samples_per_round: run.samples_per_round,
    reuse: run.reuse,
    sample_credit: run.sample_credit,
    milestone_interval: run.milestone_interval,
    max_model_lag_rounds: run.max_model_lag_rounds,
    total_evals: run.total_evals,
    total_games: run.total_games,
    total_rows: run.total_rows,
  };
}

function recordLearnerSpeed(db: D1Database, run: string, node: string, seconds: number) {
  // Winsorize single-round network/retry spikes at 2x existing EMA so one transient stall never distorts scheduling.
  return db.prepare(`INSERT INTO node_run_speeds (run_id,node_id,learner_seconds) VALUES (?1,?2,?3)
    ON CONFLICT(run_id,node_id) DO UPDATE SET learner_seconds=COALESCE(learner_seconds*0.75 + MIN(?3, learner_seconds*2.0)*0.25, ?3)`).bind(run,node,seconds);
}

function fixedScore(matches: {kind:string;score:number}[]) {
  const external=matches.filter((m)=>m.kind==="external");
  return external.length ? external.reduce((s,m)=>s+m.score,0)/external.length : null;
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const val = JSON.parse(raw);
    return val && typeof val === "object" ? (val as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

type ShardRow = {
  id: string;
  node_id: string | null;
  model_round: number;
  model_rounds: string;
  producer_epoch: number;
  target_evals: number;
  check_level: string;
  object_key: string;
  sha256: string;
  size_bytes: number;
  evals_spent: number;
  games_count: number;
  rows_count: number;
  signature_json: string;
  config_overrides_json: string | null;
  credited: number;
  shard_format: number;
  producer_role?: string | null;
};
const SHARD_COLUMNS = `s.id, s.node_id, s.model_round, s.model_rounds, s.producer_epoch, s.target_evals,
  s.object_key, s.sha256, s.size_bytes, s.evals_spent, s.games_count, s.rows_count, s.signature_json,
  s.config_overrides_json, s.credited, s.shard_format, CASE WHEN f.node_id IS NULL THEN 'normal' ELSE 'high' END AS check_level`;

/**
 * 学习可用的待吸收分片：模型不太旧，没有被这条线在途的学习租约占用，格式在领取节点声明能读的格式里（readableShardFormats）。
 * withProducer 时带上生产账号的角色，供判断是否免检、能否延后抽检。
 * 分片文件或所用权重失效时，触发器（claim_artifact_deletion、rollback_training）在写入当刻就把它隔离，这里只认 status。
 */
function pendingLearnShards(db: D1Database, run: Pick<TrainingRunRow, "id" | "epoch">, minModelRound: number, nowIso: string, withProducer: boolean,
  formats: number[], limit = -1) {
  return db.prepare(
    `SELECT ${SHARD_COLUMNS}, CASE WHEN ?5 THEN (SELECT p.role FROM user_profiles p WHERE p.user_id = s.user_id) END AS producer_role
     FROM selfplay_shards s
     LEFT JOIN node_comparison_flags f ON f.run_id = s.run_id AND f.node_id = s.node_id
     WHERE s.run_id = ?1 AND s.epoch = ?2 AND s.status = 'pending' AND s.model_round >= ?3
       AND ${readableSql("?7")}
       AND s.id NOT IN (SELECT j.value->>'$.shard_id' FROM task_leases l, json_each(l.payload_json, '$.shards') j
         WHERE l.run_id = ?1 AND l.role = 'learner' AND l.status = 'leased' AND l.expires_at > ?4)
     ORDER BY s.model_round ASC, s.created_at ASC, s.id
     LIMIT ?6`,
  ).bind(run.id, run.epoch, minModelRound, nowIso, Number(withProducer), limit, JSON.stringify(formats)).all<ShardRow>();
}

function shardInput(sh: ShardRow, url: string, deferAudit = false, exempt = false) {
  return {
    shard_id: sh.id,
    url,
    sha256: sh.sha256,
    size_bytes: sh.size_bytes,
    model_round: sh.model_round,
    node_id: sh.node_id,
    producer_epoch: sh.producer_epoch,
    model_rounds: JSON.parse(sh.model_rounds) as number[],
    target_evals: sh.target_evals,
    check_level: sh.check_level,
    actor_id: sh.node_id ?? "unknown_actor",
    evals_spent: sh.evals_spent,
    games_count: sh.games_count,
    rows_count: sh.rows_count,
    shard_format: sh.shard_format,
    signature_json: sh.signature_json,
    ...(sh.config_overrides_json !== null ? { config_overrides: safeJsonParse(sh.config_overrides_json) } : {}),
    ...(deferAudit ? { audit: "deferred" as const } : {}),
    verification: exempt ? "exempt" as const : "full" as const,
  };
}

type ModelRow = {
  round: number;
  object_key: string;
  sha256: string;
  size_bytes: number;
  base_object_key: string | null;
  base_sha256: string | null;
  base_size_bytes: number | null;
  base_round: number | null;
};
/** 核对分片要用的对弈权重（delta 权重连同锚点）。 */
function actorModels(db: D1Database, runId: string, fromRound: number, toRound: number, rounds: number[]) {
  return db.prepare(
    `SELECT u.round, u.object_key, u.sha256, u.size_bytes,
            b.object_key AS base_object_key, b.sha256 AS base_sha256, b.size_bytes AS base_size_bytes, b.round AS base_round
     FROM uploads u
     LEFT JOIN uploads b ON b.id = u.delta_base_key
     WHERE u.run_id = ? AND u.kind = 'actor_model'
       AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
       AND (u.delta_base_key IS NULL OR (b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0))
       AND u.round BETWEEN ? AND ? AND u.round IN (SELECT value FROM json_each(?))
     ORDER BY u.round`,
  ).bind(runId, fromRound, toRound, JSON.stringify(rounds)).all<ModelRow>();
}

function modelInput(m: ModelRow, url: string, baseUrl: string | null) {
  return {
    round: m.round,
    sha256: m.sha256,
    size_bytes: m.size_bytes,
    filename: `model_r${m.round}.pt`,
    url,
    ...(baseUrl && m.base_sha256 && m.base_size_bytes
      ? { delta_base: { url: baseUrl, sha256: m.base_sha256, size_bytes: m.base_size_bytes, filename: `model_r${m.base_round ?? 0}.pt` } }
      : {}),
  };
}

/** 租约里留存的分片摘要：交单时据此核对结果，在途租约据此占住分片。 */
const storedShards = (shards: NonNullable<DispatchPayload["shards"]>) =>
  shards.map(({ shard_id, node_id, model_rounds, rows_count, audit }) => ({ shard_id, node_id, model_rounds, rows_count, ...(audit ? { audit } : {}) }));

/** 分片输入和核对它们要用的权重；reference 登记任务引用的文件并返回下载用的键。 */
async function learnInputs(
  db: D1Database,
  runId: string,
  rows: ShardRow[],
  fromRound: number,
  toRound: number,
  reference: (key: string) => string,
  auditable: Set<string> | null = null,
  verificationMode: VerificationMode = "all",
  canDeferClient = false,
) {
  const shards: NonNullable<DispatchPayload["shards"]> = [];
  const offered: OfferedShard[] = [];
  for (const sh of rows) {
    // verification 在领任务这一刻定下，随租约冻结；audit 只管旁路抽检的安排，学习节点不再据它判断是否免检。
    const exempt = isVerificationExempt(verificationMode, sh.producer_role);
    // auditable 只含 auditDeferral 从受信候选里筛出的分片。
    const sidecar = !exempt && auditable?.has(sh.id) === true;
    const wire = shardInput(sh, reference(sh.object_key), sidecar || (exempt && canDeferClient), exempt);
    shards.push(wire);
    offered.push({
      shard_id: wire.shard_id,
      node_id: wire.node_id ?? "unknown_actor",
      model_rounds: wire.model_rounds,
      rows_count: wire.rows_count,
      ...(sidecar ? { audit: "deferred" as const } : {}),
    });
  }
  const { results: models } = await actorModels(db, runId, fromRound, toRound, [...new Set(shards.flatMap((s) => s.model_rounds))]);
  const verifyModels = models.map((m) => modelInput(m, reference(m.object_key), m.base_object_key ? reference(m.base_object_key) : null));
  return { shards, offered, models, verifyModels };
}

/** 这一轮能否只传相对锚点的 delta 权重；能的话返回锚点。里程碑、存档轮和锚点轮必须传完整权重。 */
function deltaBaseFor(run: TrainingRunRow, targetRound: number, minimum: number, clientVersion: number) {
  const ok = minimum >= DELTA_MIN_CLIENT_VERSION && clientVersion >= DELTA_MIN_CLIENT_VERSION && targetRound > 1 &&
    targetRound % DELTA_ANCHOR_INTERVAL !== 0 &&
    Boolean(run.latest_actor_anchor_key && run.latest_actor_anchor_sha256 && run.latest_actor_anchor_size) &&
    run.latest_actor_anchor_round !== null && targetRound - run.latest_actor_anchor_round < DELTA_ANCHOR_INTERVAL;
  return ok ? { round: run.latest_actor_anchor_round!, sha256: run.latest_actor_anchor_sha256!, size_bytes: run.latest_actor_anchor_size! } : null;
}

/** 已发布的对弈权重的 delta 基底：取这条上传记录自己的 delta_base_key（训练锚点可能已前移到一轮未发布的完整权重）。 */
function publishedBase(db: D1Database, modelKey: string) {
  return db.prepare(
    `SELECT b.object_key, b.sha256, b.size_bytes, b.round FROM uploads u JOIN uploads b ON b.id = u.delta_base_key WHERE u.id = ?`,
  ).bind(modelKey).first<{ object_key: string; sha256: string; size_bytes: number; round: number }>();
}

/** 已发布轮次：已发布上传记录的 round，还没有权重时为 0。 */
async function publishedRound(db: D1Database, modelKey: string | null) {
  return modelKey ? (await db.prepare("SELECT round FROM uploads WHERE id = ?").bind(modelKey).first<number>("round")) ?? 0 : 0;
}

/** 距上次存档是否已满存档间隔。 */
async function resumeTimerDue(db: D1Database, run: TrainingRunRow) {
  if (run.resume_requested_at) return Date.now() - Date.parse(run.resume_requested_at) >= RESUME_INTERVAL_MS;
  const savedAt = await db.prepare("SELECT created_at FROM round_metrics WHERE run_id=? AND round=?")
    .bind(run.id, run.latest_resume_round).first<string>("created_at");
  return savedAt === null || Date.now() - Date.parse(savedAt) >= RESUME_INTERVAL_MS;
}

/** 最近在线、领过学习任务的其他节点。 */
async function otherLearnerOnline(db: D1Database, nodeId: string, nowMs: number) {
  return Boolean(await db.prepare(
    `SELECT 1 FROM worker_nodes
     WHERE id <> ?1 AND status <> 'quarantined' AND dispatch_json IS NOT NULL
       AND last_seen_at >= ?2
       AND dispatch_json LIKE '%"learner"%'
     LIMIT 1`,
  ).bind(nodeId, onlineSince(nowMs)).first());
}

export interface LeaseRequest {
  node_id: string;
  roles: WorkerRole[];
  games: string[];
  run_id?: string | null;
  exclude_runs?: string[];
  driver?: string;
  live_sessions?: LiveSession[];
  /** 本节点正在后台收尾（自检、上传、交单）的对弈租约；领新任务时不回收它，但它仍占账号的在途名额。 */
  finalizing_lease_id?: string | null;
  /** 学习节点主动停机交接中：只领未存档会话的交接轮，不接新活。 */
  departing?: boolean;
}
type NodeRow = {
  id: string;
  status: string;
  gpu_name: string | null;
  capabilities_json: string;
  minimum: number;
  verification_mode: VerificationMode;
  current_lease_id: string | null;
  idle_next_json: string | null;
  current_status: string | null;
  current_kind: string | null;
  current_started: string | null;
  current_completed_at: string | null;
  current_run_id: string | null;
  current_release_session: number | string | null;
  admin_roles_json: string | null;
};
async function eligibleNode(
  env: Env,
  identity: Identity,
  nodeId: string,
  roles: WorkerRole[],
  options: { allowOutdated?: boolean } = {},
): Promise<
  { denied: { status: number; body: Record<string, unknown> } } | { node: NodeRow; capabilities: Record<string, unknown>; outdated: boolean }
> {
  const deny=(status:number,error:string,detail:Record<string,unknown>={})=>({denied:{status,body:{error,...detail}}});
  if(identity.profile.approval_status!=="approved") return deny(403,"account_not_approved",{message:"Account has not been approved by an administrator yet."});
  const node=await env.DB.prepare(`SELECT n.id,n.status,n.gpu_name,n.capabilities_json,n.current_lease_id,n.idle_next_json,n.admin_roles_json,l.status AS current_status,l.task_kind AS current_kind,l.leased_at AS current_started,
    l.completed_at AS current_completed_at, l.run_id AS current_run_id, l.payload_json->>'$.release_session' AS current_release_session,
    s.min_client_version AS minimum, s.verification_mode AS verification_mode
    FROM worker_nodes n JOIN service_settings s ON s.id=1 LEFT JOIN task_leases l ON l.id=n.current_lease_id WHERE n.id=? AND n.user_id=?`).bind(nodeId,identity.id).first<NodeRow>();
  if(!node)return deny(404,"unknown_node",{message:"Worker node not found for this account."});
  const capabilities=safeJsonParse(node.capabilities_json);
  const clientVer = Number.isSafeInteger(capabilities.client_version) ? Number(capabilities.client_version) : 0;
  const outdated = clientVer < node.minimum;
  if (outdated && !options.allowOutdated)
    return deny(426,"client_outdated",{min_client_version:node.minimum});
  if(node.status==="quarantined") return deny(403,"node_quarantined",{message:"This node is currently quarantined."});
  if(identity.profile.verification_reason) return deny(403,"account_nodes_quarantined",{reason:identity.profile.verification_reason});
  for(const role of roles) if(!identity.allowedRoles.includes(role)) return deny(403,"forbidden_role",{
    message:`Role '${role}' is not allowed for this account/token (allowed: ${identity.allowedRoles.join(", ")})`});
  return {node,capabilities,outdated};
}

export async function leaseImport(env:Env, identity:Identity, nodeId:string, runId:string) {
  if(!identity.keyId) return {status:403,body:{error:"worker_key_required"}};
  const access=await eligibleNode(env,identity,nodeId,["learner"]);
  if("denied" in access)return access.denied;
  const db=env.DB;
  const run=await db.prepare("SELECT * FROM training_runs WHERE id=?").bind(runId).first<TrainingRunRow>();
  if(!run)return {status:404,body:{error:"run_not_found"}};
  if(run.created_by!==identity.id)return {status:403,body:{error:"import_owner_required"}};
  const importReqVer=requiredClientVersionForOverrides(safeJsonParse(run.config_overrides_json));
  const importClientVer=Number.isSafeInteger(access.capabilities.client_version)?Number(access.capabilities.client_version):0;
  if(importClientVer<importReqVer)return {status:426,body:{error:"client_outdated",min_client_version:importReqVer}};
  await sweepExpiredLeases(db);
  const id=`lease_${crypto.randomUUID().replaceAll("-","").slice(0,14)}`;
  const now=new Date(),at=now.toISOString(),end=new Date(now.getTime()+CONTACT_TTL_SEC*1000).toISOString();
  const [inserted]=await db.batch([
    db.prepare(`INSERT INTO task_leases(id,run_id,node_id,user_id,role,status,model_round,payload_json,leased_at,heartbeat_at,expires_at,
        driver,task_kind,wait_reason,versions_json)
      SELECT ?1,r.id,n.id,p.user_id,'learner','leased',i.round,'{"kind":"import","upload_resume":true}',?5,?5,?6,'pytorch','import',n.wait_reason,?7
      FROM training_runs r JOIN run_imports i ON i.run_id=r.id JOIN user_profiles p ON p.user_id=r.created_by
        JOIN worker_nodes n ON n.user_id=p.user_id WHERE r.id=?2 AND n.id=?3 AND p.user_id=?4 AND r.status='paused'
        AND r.latest_resume_round=0 AND r.latest_actor_model_key IS NULL AND r.current_round=i.round
        AND p.approval_status='approved' AND (p.role='admin' OR p.can_learn) AND n.status<>'quarantined' AND p.verification_reason IS NULL
        AND NOT EXISTS(SELECT 1 FROM task_leases l WHERE l.run_id=r.id AND l.role='learner' AND l.status='leased')
        AND (SELECT COUNT(*) FROM task_leases l WHERE l.user_id=p.user_id AND l.status='leased')<${MAX_ACTIVE_LEASES_PER_USER}`)
      .bind(id,runId,nodeId,identity.id,at,end,JSON.stringify(versions(access.capabilities))),
    db.prepare(`UPDATE worker_nodes SET current_lease_id=CASE WHEN EXISTS(SELECT 1 FROM task_leases l WHERE l.id=current_lease_id
      AND l.task_kind IS NOT 'import' AND (l.status='leased' OR l.payload_json->'$.next_request' IS NOT NULL)) THEN current_lease_id ELSE ? END,
      last_seen_at=? WHERE id=? AND changes()>0`).bind(id,at,nodeId),
  ]);
  if(!inserted.meta.changes)return {status:409,body:{error:"import_not_available"}};
  return {status:200,body:{lease:{lease_id:id,run_id:run.id,expires_at:end,heartbeat_interval_sec:HEARTBEAT_INTERVAL_SEC,
    payload:{kind:"import",run:toRunSummary(run),round:run.current_round,config_overrides:safeJsonParse(run.config_overrides_json)}},retry_after_sec:0,reason:null}};
}

type DispatchPayload = {
  kind: string;
  target_evals?: number;
  shards?: { shard_id: string; node_id: string | null; model_rounds: number[]; rows_count: number; url: string; config_overrides?: Record<string, unknown>; audit?: "deferred" }[];
  verify_models?: { url: string; delta_base?: { url: string } }[];
  model_download?: { url: string; delta_base?: { url: string } };
  delta_base?: { round: number; sha256: string; size_bytes: number } | null;
  resume_download?: { url: string } | null;
  resume_replay_chunks?: { url: string; sha256: string; size_bytes: number; filename: string }[];
  chunked_resume?: boolean;
  checkpoint_download?: { url: string };
  opponents?: { milestone: number; pairs?: number; checkpoint_download: { url: string; sha256: string; size_bytes: number; filename: string } }[];
  report_download?: { url: string; sha256: string; size_bytes: number };
  session_id?: string | null;
  upload_resume?: boolean;
  release_session?: boolean;
  is_milestone?: boolean;
  probe_id?: number;
  from_evals?: number;
  to_evals?: number;
  pairs?: number;
};

async function leasedTask(
  env: Env,
  origin: string,
  id: string,
  run: string,
  expires: string,
  issued: string,
  payload: DispatchPayload,
  discardSessions: string[] = [],
  supportsHandover = true,
) {
  const downloads = [
    payload.model_download,
    payload.model_download?.delta_base,
    payload.resume_download,
    payload.checkpoint_download,
    payload.report_download,
    ...(payload.shards ?? []),
    ...(payload.verify_models ?? []),
    ...(payload.verify_models ?? []).map((m) => m.delta_base),
    ...(payload.resume_replay_chunks ?? []),
    ...(payload.opponents ?? []).map(o => o.checkpoint_download),
  ];
  const issuedAt = new Date(issued);
  await Promise.all(downloads.map(async file => {
    if (file) file.url = await issueBlobDownloadUrl(env, origin, file.url, issuedAt);
  }));
  const heartbeatSec =
    payload.kind === "learn_round" && supportsHandover
      ? LEARN_HEARTBEAT_INTERVAL_SEC
      : HEARTBEAT_INTERVAL_SEC;
  return {
    lease: { lease_id: id, run_id: run, expires_at: expires, heartbeat_interval_sec: heartbeatSec, payload },
    retry_after_sec: 5,
    reason: null,
    ...(discardSessions.length > 0 ? { discard_sessions: discardSessions } : {}),
  };
}

async function replayHandoff(env: Env, origin: string, nodeId: string, parent: string) {
  const row = await env.DB.prepare(
    `SELECT n.idle_next_json, n.capabilities_json, l.id, l.run_id, l.expires_at, l.leased_at,
            l.payload_json->'$.reply' AS reply, l.payload_json->'$.discard_sessions' AS discard_sessions
     FROM worker_nodes n LEFT JOIN task_leases l ON l.id=n.current_lease_id AND l.status='leased' AND l.expires_at>?
       AND l.payload_json->>'$.parent'=? WHERE n.id=?`
  ).bind(new Date().toISOString(), parent, nodeId)
    .first<{
      idle_next_json: string | null;
      capabilities_json: string | null;
      id: string | null;
      run_id: string;
      expires_at: string;
      leased_at: string;
      reply: string | null;
      discard_sessions: string | null;
    }>();
  if (row?.id && row.reply) {
    const caps = safeJsonParse(row.capabilities_json ?? "{}");
    const clientVer = Number.isSafeInteger(caps.client_version) ? Number(caps.client_version) : 0;
    const discard = row.discard_sessions ? (JSON.parse(row.discard_sessions) as string[]) : [];
    const body = await leasedTask(
      env,
      origin,
      row.id,
      row.run_id,
      row.expires_at,
      row.leased_at,
      JSON.parse(row.reply),
      discard,
      clientVer >= HANDOVER_MIN_CLIENT_VERSION,
    );
    return { status: 200, body };
  }
  const idle = JSON.parse(row?.idle_next_json ?? "null");
  if (idle?.parent === parent) return { status: 200, body: idle.body };
  return { status: 409, body: { error: "handoff_no_longer_current" } };
}

export async function leaseNextTask(
  env: Env, origin: string, identity: Identity, body: LeaseRequest,
  parent: string | null = null, receivedAt = new Date().toISOString(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const access = await eligibleNode(env, identity, body.node_id, body.roles, { allowOutdated: true });
  if("denied" in access)return access.denied;
  const { node, capabilities, outdated } = access;
  // 管理员限制了这台机器能做的活时，只按允许的角色派。
  const adminRoles=node.admin_roles_json?safeJsonParse(node.admin_roles_json):null;
  if(Array.isArray(adminRoles))body={...body,roles:body.roles.filter((r)=>adminRoles.includes(r))};
  const clientVersion = Number.isSafeInteger(capabilities.client_version) ? Number(capabilities.client_version) : 0;
  const supportsHandover = clientVersion >= HANDOVER_MIN_CLIENT_VERSION;
  const readerFormats = readableShardFormats(capabilities);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + CONTACT_TTL_SEC * 1000).toISOString();
  const learnExpiresIso = supportsHandover
    ? new Date(now.getTime() + LEARN_LEASE_TTL_SEC * 1000).toISOString()
    : expiresIso;
  const handoverGraceIso = new Date(now.getTime() - 120_000).toISOString();

  const locals = body.live_sessions ?? [];
  if ((!Array.isArray(body.live_sessions) && body.roles.includes("learner")) ||
      !Array.isArray(locals) || !locals.every((x) => x && typeof x.run_id === "string" && Number.isSafeInteger(x.epoch) &&
        Number.isSafeInteger(x.round) && typeof x.session_id === "string" && x.session_id.length)) {
    return { status: 400, body: { error: "invalid_live_sessions" } };
  }
  let departing = false;
  let awaitingCompletedRunHandover = false;
  if (outdated || body.departing === true) {
    const sessionState =
      body.roles.includes("learner") && locals.length > 0
        ? await env.DB.prepare(
            `SELECT
               MAX(CASE WHEN r.status = 'active' AND (r.target_rounds = 0 OR r.current_round < r.target_rounds) THEN 1 ELSE 0 END) AS active_unarchived,
               MAX(CASE WHEN EXISTS (
                 SELECT 1 FROM task_leases hl
                 WHERE hl.run_id = r.id AND hl.node_id = ?1
                   AND hl.role = 'learner' AND hl.status = 'completed'
                   AND hl.model_round = r.current_round
                   AND hl.completed_at >= ?3
                   AND json_extract(hl.payload_json, '$.release_session') = 1
               ) THEN 1 ELSE 0 END) AS awaiting_commit
             FROM training_runs r, json_each(?2) j
             WHERE r.session_node = ?1
               AND r.current_round > r.latest_resume_round
               AND j.value->>'$.run_id' = r.id
               AND j.value->>'$.session_id' = r.session_id
               AND j.value->>'$.epoch' = r.epoch
               AND (
                 j.value->>'$.round' = r.current_round
                 OR (?4 AND j.value->>'$.round' = r.current_round + 1 AND EXISTS (
                   SELECT 1 FROM task_leases dl
                   WHERE dl.run_id = r.id AND dl.node_id = ?1
                     AND dl.role = 'learner' AND dl.task_kind = 'learn_round' AND dl.status = 'leased'
                     AND dl.model_round = r.current_round + 1
                     AND dl.payload_json->>'$.session_id' = r.session_id
                 ))
               )`,
          )
            .bind(node.id, JSON.stringify(locals), handoverGraceIso, Number(clientVersion >= PIPELINE_MIN_CLIENT_VERSION))
            .first<{ active_unarchived: number | null; awaiting_commit: number | null }>()
        : null;
    const hasUnarchivedSession = Boolean(sessionState?.active_unarchived || sessionState?.awaiting_commit);
    if (outdated && !hasUnarchivedSession) {
      return { status: 426, body: { error: "client_outdated", min_client_version: node.minimum } };
    }
    departing = true;
    awaitingCompletedRunHandover = Boolean(sessionState?.awaiting_commit);
  }
  const previous = node.current_lease_id;
  if (parent && (previous !== parent || JSON.parse(node.idle_next_json ?? "null")?.parent === parent)) {
    return replayHandoff(env, origin, node.id, parent);
  }
  // A poll already in flight at grant time cannot have abandoned the new lease.
  if (!parent && node.current_status === "leased" && node.current_kind !== "import" && node.current_started && node.current_started > receivedAt) {
    return { status: 200, body: { lease: null, retry_after_sec: 1, reason: "waiting_for_work" } };
  }
  await sweepExpiredLeases(env.DB);
  // 学习会话已经练到这份学习租约的目标轮，说明它在后台交付（v14 学习预领），领新任务时不回收，会话也不清。
  const delivering = `?4 AND role='learner' AND task_kind='learn_round' AND EXISTS (SELECT 1 FROM training_runs r, json_each(?5) j
    WHERE r.id=task_leases.run_id AND r.session_node=?2 AND r.session_id=task_leases.payload_json->>'$.session_id'
      AND task_leases.model_round=r.current_round+1 AND j.value->>'$.run_id'=r.id AND j.value->>'$.epoch'=r.epoch
      AND j.value->>'$.session_id'=r.session_id AND j.value->>'$.round'=task_leases.model_round)`;
  // The account cap already visits its active leases. Its covering index also identifies
  // any older grants for this node, including ones no longer named by current_lease_id.
  // 后台收尾中的对弈租约和交付中的学习租约仍占账号名额，只是不回收。
  // 真正保住的收尾租约记为新租约的 predecessor_id：同一台机器两单重叠的时间只计一次（account_finished_lease）。
  const busy = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt,
       json_group_array(id) FILTER (WHERE node_id=?2 AND task_kind IS NOT 'import' AND NOT (id IS ?3 AND role='actor') AND NOT (${delivering})) AS own,
       json_group_array(run_id) FILTER (WHERE node_id=?2 AND ${delivering}) AS delivering,
       MAX(id) FILTER (WHERE node_id=?2 AND id IS ?3 AND role='actor' AND task_kind IS NOT 'import') AS kept
     FROM task_leases WHERE user_id=?1 AND status='leased'`
  ).bind(identity.id, node.id, body.finalizing_lease_id || null, Number(clientVersion >= PIPELINE_MIN_CLIENT_VERSION), JSON.stringify(locals))
    .first<{ cnt: number; own: string; delivering: string; kept: string | null }>();
  const keptFinalizingId = busy?.kept ?? null;
  const deliveringRuns = new Set<string>(JSON.parse(busy?.delivering ?? "[]"));
  let activeCount = busy?.cnt ?? 0;
  if (busy && busy.own !== "[]") {
    const reclaimed = await env.DB.prepare(expireLease + `task_kind IS NOT 'import' AND id IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM worker_nodes WHERE id=? AND current_lease_id IS ?)`)
      .bind(nowIso, busy.own, node.id, previous).run();
    activeCount -= reclaimed.meta.changes;
  }
  const requestInfo = JSON.stringify({ roles: body.roles, games: body.games, run_id: body.run_id ?? null,
    driver: body.driver ?? "pytorch", exclude_runs: body.exclude_runs });
  let seenBefore = new Date(now.getTime() - SEEN_INTERVAL_SEC * 1000).toISOString();
  await env.DB.prepare(
      `UPDATE training_runs SET session_id=NULL, session_node=NULL
       WHERE session_node=?1
         AND NOT EXISTS (
           SELECT 1 FROM json_each(?2) j
           WHERE j.value->>'$.run_id'=training_runs.id
             AND (j.value->>'$.round'=current_round OR training_runs.id IN (SELECT value FROM json_each(?5)))
             AND j.value->>'$.epoch'=epoch
             AND j.value->>'$.session_id'=session_id
         )
         AND NOT (
           latest_resume_round < current_round
           AND EXISTS (
             SELECT 1 FROM task_leases hl
             WHERE hl.run_id = training_runs.id AND hl.node_id = ?1
               AND hl.role = 'learner' AND hl.status = 'completed'
               AND hl.model_round = training_runs.current_round
               AND hl.completed_at >= ?4
               AND json_extract(hl.payload_json, '$.release_session') = 1
           )
         )
         AND EXISTS (SELECT 1 FROM worker_nodes WHERE id=?1 AND current_lease_id IS ?3)`,
    ).bind(node.id, JSON.stringify(locals), previous, handoverGraceIso, JSON.stringify([...deliveringRuns])).run();

  const discardSessions: string[] = [];
  const idle = async (reason: string, retry: number) => {
    const answer = {
      lease: null,
      retry_after_sec: retry,
      reason,
      ...(discardSessions.length > 0 ? { discard_sessions: discardSessions } : {}),
    };
    const receipt = parent ? JSON.stringify({ parent, body: answer }) : null;
    const result = await env.DB.prepare(`UPDATE worker_nodes SET wait_reason=?1,dispatch_json=?2,last_seen_at=CASE WHEN last_seen_at<=?3 THEN ?4 ELSE last_seen_at END,
       idle_next_json=COALESCE(?7,idle_next_json)
       WHERE id=?5 AND current_lease_id IS ?6 AND status<>'quarantined' AND (?8 IS NULL OR idle_next_json->>'$.parent' IS NOT ?8)
         AND (wait_reason IS NOT ?1 OR dispatch_json IS NOT ?2 OR last_seen_at<=?3 OR ?7 IS NOT NULL)`)
       .bind(reason, requestInfo, seenBefore, nowIso, node.id, previous, receipt, parent).run();
    if (parent && !result.meta.changes) return replayHandoff(env, origin, node.id, parent);
    return { status: 200, body: answer };
  };
  if (activeCount >= MAX_ACTIVE_LEASES_PER_USER) {
    return idle("too_many_active_leases", 30);
  }

  // 新版评测机还要收尾已完成训练线里等抽检的分片。
  const canAudit = node.verification_mode !== "off" && body.roles.includes("evaluator") && clientVersion >= PIPELINE_MIN_CLIENT_VERSION &&
    capabilities.python_available === true && body.driver !== SMOKE_DRIVER;
  const { results: runs } = await env.DB.prepare(
    `SELECT * FROM training_runs
     WHERE status = 'active'
        OR (status = 'completed' AND EXISTS (
          SELECT 1 FROM eval_results e WHERE e.run_id = training_runs.id AND e.rejections < 3 AND e.status IN ('pending', 'awaiting_verification')
        ))
        OR (status = 'completed' AND EXISTS (
          SELECT 1 FROM eval_results e JOIN eval_slices s ON s.evaluation_id = e.id
          WHERE e.run_id = training_runs.id AND e.status = 'running' AND s.rejections < 3 AND s.status IN ('pending', 'awaiting_verification')
        ))
        OR (status = 'completed' AND ?1 AND EXISTS (
          SELECT 1 FROM selfplay_shards s WHERE s.run_id = training_runs.id AND s.audit_status = 'pending'
        ))
     ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, priority DESC, created_at ASC`,
  ).bind(Number(canAudit)).all<TrainingRunRow>();

  const wantedGames = new Set(body.games.filter(Boolean));
  const wantedRoles = new Set(body.roles);
  const excludedRuns = new Set(body.exclude_runs);
  const smoke = body.driver === SMOKE_DRIVER;
  const driver = smoke ? SMOKE_DRIVER : "pytorch";
  const engines = capabilities.external_engines;
  const internalEval = capabilities.internal_eval === true;
  const opponentPairs = internalEval && capabilities.eval_opponent_pairs === true;

  type RunCandidate = Awaited<ReturnType<typeof runSupply>> & { run: TrainingRunRow; hasLocal: boolean };
  const candidates: RunCandidate[] = [];
  for (let run of runs) {
    if (excludedRuns.has(run.id) || (body.run_id && run.id !== body.run_id) || (wantedGames.size && !wantedGames.has(run.game)) ||
        (Array.isArray(capabilities.supported_games) && capabilities.supported_games.length && !capabilities.supported_games.includes(run.game)) ||
        (smoke && run.arm !== SMOKE_ARM) || (run.worker_driver && run.worker_driver !== driver)) continue;
    const hasLocal = run.session_node === node.id && locals.some((x) => x.run_id === run.id && x.session_id === run.session_id &&
      x.epoch === run.epoch && x.round === run.current_round);
    if (!departing && !hasLocal && wantedRoles.has("learner") && run.status === "active" && run.current_round > run.latest_resume_round)
      run = await rollbackIfUnavailable(env.DB, run, nowIso) ?? run;
    candidates.push({ run, hasLocal, ...await runSupply(env.DB, run, now.getTime(), node.id) });
  }
  // Inform v12+ clients about any resident learning sessions that are no longer owned by this node
  // (e.g. after a zero-rollback handover, rollback, or completion) while preserving paused runs' sessions.
  if (supportsHandover && locals.length > 0) {
    const runsById = new Map(runs.map((r) => [r.id, r]));
    const missingRunIds = [...new Set(locals.map((l) => l.run_id).filter((id) => !runsById.has(id)))];
    const extraRunsById = new Map<
      string,
      { id: string; status: string; session_node: string | null; session_id: string | null; epoch: number; current_round: number }
    >();
    if (missingRunIds.length > 0) {
      const { results: extraRuns } = await env.DB.prepare(
        `SELECT id, status, session_node, session_id, epoch, current_round
         FROM training_runs
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
        .bind(JSON.stringify(missingRunIds))
        .all<{ id: string; status: string; session_node: string | null; session_id: string | null; epoch: number; current_round: number }>();
      for (const er of extraRuns) extraRunsById.set(er.id, er);
    }
    for (const local of locals) {
      const r = runsById.get(local.run_id) ?? extraRunsById.get(local.run_id);
      const stillOwned = Boolean(
        r &&
        (r.status === "active" || r.status === "paused") &&
        r.session_node === node.id &&
        r.session_id === local.session_id &&
        r.epoch === local.epoch &&
        (r.current_round === local.round || (deliveringRuns.has(r.id) && r.current_round + 1 === local.round)),
      );
      if (!stillOwned && !discardSessions.includes(local.run_id)) {
        discardSessions.push(local.run_id);
      }
    }
  }
  const owned = candidates.filter((c) => c.hasLocal && hasMoreRounds(c.run));
  const holding = owned.length > 0;
  if (holding || (wantedRoles.has("learner") && supportsHandover)) {
    seenBefore = new Date(now.getTime() - SESSION_SEEN_INTERVAL_SEC * 1000).toISOString();
  }
  const ownerEta = Math.min(...owned.map((c) => c.eta));
  const warmFirst=[...owned,...candidates.filter((c)=>!owned.includes(c))];
  let waitingEta = holding && ownerEta >= 0 ? ownerEta : Infinity;
  let handoverPending = awaitingCompletedRunHandover;
  const nodeVramMb =
    typeof capabilities.gpu_vram_mb === "number" && Number.isFinite(capabilities.gpu_vram_mb)
      ? capabilities.gpu_vram_mb
      : null;

  type OnlineNodeDbRow = {
    id: string;
    gpu_name: string | null;
    roles_json: string;
    dispatch_json: string | null;
    capabilities_json: string;
    status: string;
    current_role: string | null;
    current_run_id: string | null;
    last_seen_at: string;
    user_role: string;
    can_learn: number;
    can_evaluate: number;
  };
  let onlineRowsCache: OnlineNodeDbRow[] | null = null;
  let otherLearnerExistsCache: boolean | null = null;
  const hasOtherOnlineLearner = async (): Promise<boolean> => {
    if (otherLearnerExistsCache !== null) return otherLearnerExistsCache;
    if (onlineRowsCache !== null) {
      otherLearnerExistsCache = onlineRowsCache.some((r) => {
        if (r.id === node.id || !r.dispatch_json) return false;
        const d = safeJsonParse(r.dispatch_json);
        return Array.isArray(d.roles) && d.roles.includes("learner");
      });
      return otherLearnerExistsCache;
    }
    otherLearnerExistsCache = await otherLearnerOnline(env.DB, node.id, now.getTime());
    return otherLearnerExistsCache;
  };
  const hasOtherOnlineActor = async (run: TrainingRunRow): Promise<boolean> => {
    if (onlineRowsCache !== null) {
      return onlineRowsCache.some((r) => {
        if (r.id === node.id || !r.dispatch_json) return false;
        const d = safeJsonParse(r.dispatch_json);
        if (!Array.isArray(d.roles) || !d.roles.includes("actor")) return false;
        if (typeof d.driver === "string" && d.driver !== driver) return false;
        if (typeof d.run_id === "string" && d.run_id && d.run_id !== run.id) return false;
        if (Array.isArray(d.exclude_runs) && d.exclude_runs.includes(run.id)) return false;
        if (Array.isArray(d.games) && d.games.length > 0 && !d.games.includes(run.game)) return false;
        return true;
      });
    }
    const found = await env.DB.prepare(
      `SELECT 1 FROM worker_nodes
       WHERE id <> ?1 AND status <> 'quarantined' AND dispatch_json IS NOT NULL
         AND last_seen_at >= ?2
         AND dispatch_json LIKE '%"actor"%'
         AND COALESCE(dispatch_json->>'$.run_id', ?3) = ?3
         AND COALESCE(dispatch_json->>'$.driver', ?4) = ?4
         AND ?3 NOT IN (SELECT value FROM json_each(COALESCE(dispatch_json->'$.exclude_runs', '[]')))
         AND (COALESCE(json_array_length(dispatch_json, '$.games'), 0) = 0 OR ?5 IN (SELECT value FROM json_each(dispatch_json, '$.games')))
       LIMIT 1`,
    )
      .bind(node.id, onlineSince(now.getTime()), run.id, driver, run.game)
      .first();
    return Boolean(found);
  };
  const loadOnlineRows = async (): Promise<OnlineNodeDbRow[]> => {
    if (onlineRowsCache !== null) return onlineRowsCache;
    const res = await env.DB.prepare(
      `SELECT n.id, n.gpu_name, n.roles_json, n.dispatch_json, n.capabilities_json,
              n.status, n.current_role, n.current_run_id, n.last_seen_at,
              p.role AS user_role, p.can_learn, p.can_evaluate
       FROM node_presence n
       JOIN user_profiles p ON p.user_id = n.user_id
       WHERE n.status <> 'quarantined'
         AND (n.id = ?2 OR (n.last_seen_at >= ?1 AND n.dispatch_json IS NOT NULL))
         AND p.approval_status = 'approved' AND p.verification_reason IS NULL`,
    )
      .bind(onlineSince(now.getTime()), node.id)
      .all<OnlineNodeDbRow>();
    onlineRowsCache = res.results;
    return onlineRowsCache;
  };

  type RunClusterContext = {
    nodes: ClusterNode[];
    priors: GpuSpeedPriors;
    learnerPlan: LearnerPlan;
    sessionLive: boolean;
  };
  const speedRowsByRun = new Map<string, SpeedSampleRow[]>();
  const clusterByRun = new Map<string, RunClusterContext>();
  const getRunCluster = async (
    c: RunCandidate,
    hasPendingEval = false,
  ): Promise<RunClusterContext> => {
    const cached = clusterByRun.get(c.run.id);
    if (cached && !hasPendingEval) return cached;
    const loadSpeeds = async (): Promise<SpeedSampleRow[]> => {
      const existing = speedRowsByRun.get(c.run.id);
      if (existing) return existing;
      const speedsRes = await env.DB.prepare(
        `SELECT s.node_id, w.gpu_name, s.learner_seconds, s.actor_seconds, s.actor_rows
         FROM node_run_speeds s
         LEFT JOIN worker_nodes w ON w.id = s.node_id
         WHERE s.run_id = ?`,
      )
        .bind(c.run.id)
        .all<SpeedSampleRow>();
      speedRowsByRun.set(c.run.id, speedsRes.results);
      return speedsRes.results;
    };
    const [rows, speedRows] = await Promise.all([loadOnlineRows(), loadSpeeds()]);
    const priors = computeGpuSpeedPriors(speedRows);
    const speedByNode = new Map(speedRows.map((s) => [s.node_id, s]));
    const engine = smoke ? null : GAME_CATALOG.find((g) => g.game_id === c.run.game)?.external_engine ?? null;
    const v12SessionCutoff = sessionOnlineSince(now.getTime());
    const legacySessionCutoff = onlineSince(now.getTime());
    const clusterNodes: ClusterNode[] = [];

    const runMinimum = Math.max(
      node.minimum,
      requiredClientVersionForOverrides(safeJsonParse(c.run.config_overrides_json)),
    );
    for (const r of rows) {
      const isSelf = r.id === node.id;
      const caps = isSelf ? capabilities : safeJsonParse(r.capabilities_json);
      const clientVer = Number.isSafeInteger(caps.client_version) ? Number(caps.client_version) : 0;
      if (clientVer < runMinimum) continue;
      if (
        Array.isArray(caps.supported_games) &&
        caps.supported_games.length > 0 &&
        !caps.supported_games.includes(c.run.game)
      ) {
        continue;
      }

      let nodeRoles: WorkerRole[];
      if (isSelf) {
        nodeRoles = [...wantedRoles];
      } else {
        if (!r.dispatch_json) continue;
        const dispatch = safeJsonParse(r.dispatch_json);
        if (typeof dispatch.driver === "string" && dispatch.driver !== driver) continue;
        if (typeof dispatch.run_id === "string" && dispatch.run_id && dispatch.run_id !== c.run.id) continue;
        if (Array.isArray(dispatch.exclude_runs) && dispatch.exclude_runs.includes(c.run.id)) continue;
        if (Array.isArray(dispatch.games) && dispatch.games.length > 0 && !dispatch.games.includes(c.run.game)) continue;
        nodeRoles = Array.isArray(dispatch.roles)
          ? (dispatch.roles.filter((x): x is WorkerRole => x === "actor" || x === "evaluator" || x === "learner"))
          : [];
      }
      if (nodeRoles.length === 0) continue;

      const sp = speedByNode.get(r.id);
      const actorRps =
        sp && sp.actor_rows && sp.actor_seconds && sp.actor_seconds > 0
          ? sp.actor_rows / sp.actor_seconds
          : null;
      const learnSec = sp?.learner_seconds ?? null;
      const vram =
        typeof caps.gpu_vram_mb === "number" && Number.isFinite(caps.gpu_vram_mb)
          ? caps.gpu_vram_mb
          : null;
      const extEngines = caps.external_engines;
      const canPlayExt = !engine || (Array.isArray(extEngines) && extEngines.includes(engine));
      const intEval = caps.internal_eval === true;
      const oppPairs = intEval && caps.eval_opponent_pairs === true;
      const canProbe =
        caps.budget_probe === true &&
        (r.user_role === "admin" || isVerificationExempt(node.verification_mode, r.user_role));
      const nodeSupportsHandover = clientVer >= HANDOVER_MIN_CLIENT_VERSION;
      const nodeSessionCutoff = nodeSupportsHandover ? v12SessionCutoff : legacySessionCutoff;
      const canLearn =
        (r.user_role === "admin" || r.can_learn === 1) &&
        (isSelf || r.last_seen_at >= nodeSessionCutoff);
      const canEvaluate = r.user_role === "admin" || r.can_evaluate === 1;
      const activeSessionOwner = c.run.session_node === r.id && r.last_seen_at >= nodeSessionCutoff;
      if (c.run.session_node === r.id && !activeSessionOwner && !isSelf) {
        // Session holder already exceeded its version-appropriate TTL; do not count it as live learner.
        continue;
      }

      const holdsOtherSession = runs.some(
        (other) =>
          other.id !== c.run.id &&
          other.status === "active" &&
          other.session_node === r.id &&
          other.session_id !== null &&
          r.last_seen_at >= nodeSessionCutoff,
      );
      const nativeActor =
        !smoke &&
        supportsNativeCudaSelfPlay(
          typeof caps.actor_backend === "string" ? caps.actor_backend : null,
          c.run.game,
          typeof caps.worker_version === "string" ? caps.worker_version : null,
        );

      clusterNodes.push({
        id: r.id,
        gpu_name: r.gpu_name,
        gpu_vram_mb: vram,
        roles: nodeRoles,
        can_learn: canLearn,
        can_evaluate: canEvaluate,
        can_play_external: canPlayExt,
        internal_eval: intEval,
        eval_opponent_pairs: oppPairs,
        budget_probe: canProbe,
        can_handover: nodeSupportsHandover,
        busy: isSelf ? false : r.status === "online",
        holds_other_session: holdsOtherSession,
        active_role: isSelf ? null : (r.current_role as WorkerRole | null),
        active_run_id: isSelf ? null : r.current_run_id,
        actor_rows_per_sec: actorRps,
        learner_seconds: learnSec,
        native_actor: nativeActor,
      });
    }

    const sessionLive = Boolean(
      c.run.session_node && clusterNodes.some((n) => n.id === c.run.session_node),
    );
    const learnerPlan = planLearner({
      nodes: clusterNodes,
      sessionNodeId: sessionLive ? c.run.session_node : null,
      requestingNodeId: node.id,
      resumeSynced: c.run.current_round === c.run.latest_resume_round,
      rowsPerRound: Math.ceil(c.run.samples_per_round / Math.max(1, c.run.reuse)),
      priors,
      hasPendingEval,
      currentRunId: c.run.id,
    });
    const ctx = { nodes: clusterNodes, priors, learnerPlan, sessionLive };
    if (!hasPendingEval) clusterByRun.set(c.run.id, ctx);
    return ctx;
  };

  // 复核一次约一分钟，排在学习前面；棋谱充足时学习任务一个接一个，排在后面就永远轮不到。
  // 分片抽检拆成两档：积满整批或等超 15 分钟的排在评测和对弈前先清，防止长评测把跨节点分片饿死；
  // 没积满的新鲜零散分片不打断里程碑与对弈，等节点在各条线上都领不到更重任务时由末尾 audit_tail 兜底清。
  type AuditShardRow = ShardRow & { created_at: string };
  const auditRowsByRun = new Map<string, AuditShardRow[]>();
  const getAuditRows = async (runId: string) => {
    let cached = auditRowsByRun.get(runId);
    if (!cached) {
      cached = (await env.DB.prepare(auditBatchSql(`${SHARD_COLUMNS}, s.created_at`))
        .bind(runId, node.id, Number(identity.profile.role === "admin"), identity.id, nowIso, JSON.stringify(readerFormats))
        .all<AuditShardRow>()).results;
      auditRowsByRun.set(runId, cached);
    }
    return cached;
  };
  for (const phase of ["verify", "learn", "audit", "evaluate", "play", "audit_tail"] as const) for (const cand of phase==="learn"?warmFirst:candidates) {
    if (departing && (phase !== "learn" || !cand.hasLocal || cand.run.current_round <= cand.run.latest_resume_round)) {
      continue;
    }
    const { run, hasLocal, supply, ownSeconds, targetEvals, estimatedRows, fitsLag, evalsPerRow, sustainedRowsPerSec, isLearning, publishedRound } = cand;
    const overrides = safeJsonParse(run.config_overrides_json);
    const runOverrideMinVer = requiredClientVersionForOverrides(overrides);
    if (clientVersion < runOverrideMinVer) continue;

    const files = new Set<string>();
    const reference = (key: string) => {
      files.add(key);
      return key;
    };
    type MaterializedSliceInput = {
      id: string;
      slice_index: number;
      opponent_milestone: number;
      opponent_sha256: string;
      opponent_key: string;
      pairs: number;
    };
    const grant = async (payload: DispatchPayload, role: WorkerRole, modelRound: number | null,
      milestone: number | null, {
        evalId = null,
        evalSliceId: sliceId = null,
        materializeSlices = null,
        allOpponentsJson = null,
        probeId = null,
        opponentsJson = "[]",
        needsPairs = false,
        actorEstimatedRows = null,
        preemptSession = false,
        maxEvalConcurrency = null,
        offeredShards,
      }: {
        evalId?: number | null;
        evalSliceId?: string | null;
        materializeSlices?: MaterializedSliceInput[] | null;
        allOpponentsJson?: string | null;
        probeId?: number | null;
        opponentsJson?: string;
        needsPairs?: boolean;
        actorEstimatedRows?: number | null;
        preemptSession?: boolean;
        maxEvalConcurrency?: number | null;
        offeredShards?: OfferedShard[];
      } = {}) => {
      const leaseId = `lease_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
      const kind = payload.kind;
      const leaseExpiresIso = kind === "learn_round" ? learnExpiresIso : expiresIso;
      const evalState = kind === "verify_eval" ? "awaiting_verification" : kind === "eval_milestone" ? "pending" : null;
      const isMaterializing = Boolean(sliceId && materializeSlices && materializeSlices.length > 0);
      const isExistingSlice = Boolean(sliceId && !isMaterializing);
      const stored = {
        ...(parent ? { parent, reply: payload } : {}),
        ...(discardSessions.length > 0 ? { discard_sessions: discardSessions } : {}),
        ...(keptFinalizingId ? { predecessor_id: keptFinalizingId } : {}),
        kind, epoch: run.epoch, files: [...files], target_evals: payload.target_evals, estimated_rows: role === "actor" ? (actorEstimatedRows ?? estimatedRows) : undefined,
        shards: offeredShards ?? (payload.shards && storedShards(payload.shards)),
        ...(payload.delta_base ? { delta_base: payload.delta_base } : {}),
        session_id: payload.session_id, upload_resume: payload.upload_resume,
        ...(payload.release_session ? { release_session: true } : {}),
        ...(kind === "learn_round" && supportsHandover ? { heartbeat_ttl_sec: LEARN_LEASE_TTL_SEC } : {}),
        is_milestone: payload.is_milestone,
        ...(role === "actor"
          ? { config_overrides: overrides }
          : kind === "learn_round"
            ? { config_overrides: overrides, samples_per_round: run.samples_per_round, reuse: run.reuse }
            : kind === "eval_budget_probe"
              ? {
                  config_overrides: overrides,
                  probe_id: payload.probe_id,
                  from_evals: payload.from_evals,
                  to_evals: payload.to_evals,
                  pairs: payload.pairs,
                }
              : {}),
        report_download: payload.report_download && { sha256: payload.report_download.sha256, size_bytes: payload.report_download.size_bytes },
      };
      const db = env.DB;
      const stmts = [db.prepare(
        `INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, model_round, milestone,
            payload_json, leased_at, heartbeat_at, expires_at, evaluation_id, eval_slice_id, probe_id, driver,task_kind,wait_reason,versions_json)
         SELECT ?1, r.id, n.id, p.user_id, ?2, 'leased', ?3, ?4, ?5, strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?7, ?13, ?25, ?24, ?10, ?12, n.wait_reason, ?17
         FROM training_runs r, worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id
         WHERE n.current_lease_id IS ?18 AND (?19 IS NULL OR n.idle_next_json->>'$.parent' IS NOT ?19)
           AND r.id = ?8 AND r.epoch = json_extract(?5, '$.epoch') AND n.id = ?9 AND n.status <> 'quarantined' AND p.approval_status = 'approved'
           AND p.verification_reason IS NULL
           AND NOT EXISTS (SELECT 1 FROM json_each(?5, '$.files') f LEFT JOIN uploads u ON u.id=f.value
             WHERE u.id IS NULL OR u.status<>'committed' OR u.deleting=1)
           AND (p.role = 'admin' OR ?2 = 'actor' OR (?2 = 'learner' AND p.can_learn) OR (?2 = 'evaluator' AND p.can_evaluate))
           AND (SELECT COUNT(*) FROM task_leases busy WHERE busy.user_id = p.user_id AND busy.status = 'leased') < ${MAX_ACTIVE_LEASES_PER_USER}
           AND (?2 <> 'actor' OR (json(r.config_overrides_json) = json(json_extract(?5, '$.config_overrides'))
             AND EXISTS(SELECT 1 FROM uploads m WHERE m.id=r.latest_actor_model_key AND m.round=?3 AND m.status='committed' AND m.deleting=0) AND
             (${pendingSupply("r.id","?6")}) +
             (SELECT COALESCE(SUM(t.payload_json->>'$.estimated_rows'),0) FROM task_leases t WHERE t.run_id = r.id AND t.role = 'actor' AND t.status = 'leased' AND t.expires_at>?6) < ?14))
           AND (r.worker_driver IS NULL OR r.worker_driver = ?10)
           AND (r.status = 'active' OR (r.status = 'completed' AND (?11 IS NOT NULL OR ?12 = 'verify_shards')))
           AND (?12 <> 'verify_shards' OR NOT EXISTS (
             SELECT 1 FROM json_each(?5, '$.shards') j LEFT JOIN selfplay_shards s ON s.id = j.value->>'$.shard_id'
             WHERE s.id IS NULL OR s.run_id IS NOT r.id OR s.status <> 'consumed' OR s.audit_status IS NOT 'pending'
               OR s.id IN (SELECT k.value->>'$.shard_id' FROM task_leases l, json_each(l.payload_json, '$.shards') k
                 WHERE l.run_id = r.id AND l.task_kind = 'verify_shards' AND l.status = 'leased' AND l.expires_at > ?6)))
           AND (?11 IS NULL OR (
             (NOT ?26 AND EXISTS (SELECT 1 FROM eval_results e WHERE e.id = ?13 AND e.rejections < 3 AND e.status = ?11 AND e.slice_count = 0
               AND (?20 = '[]' OR json_type(n.capabilities_json,'$.internal_eval') = 'true')
               AND (NOT ?21 OR json_type(n.capabilities_json,'$.eval_opponent_pairs') = 'true')
               AND (?12 <> 'verify_eval' OR (e.opponents_json = ?20 AND EXISTS (SELECT 1 FROM uploads u WHERE u.id = e.report_key
                 AND u.sha256 = json_extract(?5, '$.report_download.sha256') AND u.status = 'committed')))))
             OR
             (?26 AND EXISTS (SELECT 1 FROM eval_slices s JOIN eval_results e ON e.id = s.evaluation_id
               WHERE s.id = ?25 AND s.evaluation_id = ?13 AND e.status = 'running' AND e.slice_count > 0
                 AND s.rejections < 3 AND s.status = ?11
                 AND json_type(n.capabilities_json,'$.internal_eval') = 'true'
                 AND json_type(n.capabilities_json,'$.eval_opponent_pairs') = 'true'
                 AND (?12 <> 'verify_eval' OR EXISTS (SELECT 1 FROM uploads u WHERE u.id = s.report_key
                   AND u.sha256 = json_extract(?5, '$.report_download.sha256') AND u.status = 'committed'))))
           ))
           AND (?12 NOT IN ('eval_milestone', 'eval_budget_probe') OR ?23 IS NULL OR (
             SELECT COUNT(*) FROM task_leases active_ev
             WHERE active_ev.run_id = r.id AND active_ev.role = 'evaluator'
               AND active_ev.task_kind IN ('eval_milestone', 'eval_budget_probe')
               AND active_ev.status = 'leased' AND active_ev.expires_at > ?6
           ) < ?23)
           AND (?24 IS NULL OR (r.auto_scale_budget = 1
             AND NOT EXISTS (SELECT 1 FROM budget_probes bp2 WHERE bp2.run_id = r.id AND bp2.status = 'running')
             AND EXISTS (SELECT 1 FROM budget_probes bp WHERE bp.id = ?24 AND bp.status = 'pending'
               AND bp.epoch = r.epoch AND bp.milestone > r.budget_changed_round
               AND bp.from_evals = COALESCE(json_extract(r.config_overrides_json, '$.n_evals_full'), 32))))
           AND (?12 <> 'learn_round' OR (r.current_round = ?3 - 1
             AND ((r.session_node IS ?15 AND r.session_id IS ?16)
               OR (?22 = 1 AND r.current_round = r.latest_resume_round))
             AND (r.target_rounds = 0 OR ?3 < r.target_rounds OR (?3 = r.target_rounds AND ?4 IS NOT NULL AND json_extract(?5, '$.upload_resume') = 1))
             AND r.samples_per_round = json_extract(?5, '$.samples_per_round') AND r.reuse = json_extract(?5, '$.reuse')
             AND json(r.config_overrides_json) = json(json_extract(?5, '$.config_overrides'))
             AND NOT EXISTS (
               SELECT 1 FROM json_each(?5,'$.shards') j LEFT JOIN selfplay_shards s ON s.id=j.value->>'$.shard_id'
               WHERE s.id IS NULL OR s.status<>'pending')
             AND NOT EXISTS (
               SELECT 1 FROM task_leases l WHERE l.run_id = r.id AND l.role = 'learner' AND l.status = 'leased'
                 AND COALESCE(l.task_kind, json_extract(l.payload_json, '$.kind')) = 'learn_round'))) RETURNING leased_at`,
      ).bind(leaseId, role, modelRound, milestone, JSON.stringify(stored), nowIso, leaseExpiresIso, run.id,
        node.id, driver, evalState, kind, evalId, supply.limit_rows, run.session_node, run.session_id, JSON.stringify(versions(capabilities)), previous, parent, opponentsJson, Number(needsPairs), Number(preemptSession), maxEvalConcurrency, probeId, sliceId, Number(isExistingSlice)), db.prepare(
        `UPDATE worker_nodes SET status = 'online', current_run_id = ?, current_role = ?, current_lease_id=?, idle_next_json=NULL, dispatch_json=?, last_seen_at = CASE WHEN last_seen_at<=? THEN ? ELSE last_seen_at END, wait_reason=NULL
         WHERE id = ? AND EXISTS (SELECT 1 FROM task_leases WHERE id = ?)`,
      ).bind(run.id, role, leaseId, requestInfo, seenBefore, nowIso, node.id, leaseId)];
      if (evalState && isMaterializing && materializeSlices) {
        stmts.push(
          db.prepare(
            `UPDATE eval_results
             SET status = 'running', slice_count = ?1, opponents_json = ?2
             WHERE id = ?3 AND status = 'pending' AND slice_count = 0
               AND EXISTS (SELECT 1 FROM task_leases WHERE id = ?4)`,
          ).bind(materializeSlices.length, allOpponentsJson ?? opponentsJson, evalId, leaseId),
          db.prepare(
            `INSERT INTO eval_slices
               (id, evaluation_id, slice_index, opponent_milestone, opponent_sha256, opponent_key, pairs, status, node_id, user_id, created_at)
             SELECT j.value->>'$.id', ?1, CAST(j.value->>'$.slice_index' AS INTEGER),
                    CAST(j.value->>'$.opponent_milestone' AS INTEGER),
                    j.value->>'$.opponent_sha256', j.value->>'$.opponent_key',
                    CAST(j.value->>'$.pairs' AS INTEGER),
                    CASE WHEN j.value->>'$.id' = ?2 THEN 'running' ELSE 'pending' END,
                    CASE WHEN j.value->>'$.id' = ?2 THEN ?3 ELSE NULL END,
                    CASE WHEN j.value->>'$.id' = ?2 THEN ?4 ELSE NULL END,
                    ?5
             FROM json_each(?6) j
             WHERE EXISTS (SELECT 1 FROM task_leases WHERE id = ?7)`,
          ).bind(evalId, sliceId, node.id, identity.id, nowIso, JSON.stringify(materializeSlices), leaseId),
        );
      } else if (evalState && isExistingSlice && sliceId) {
        stmts.push(
          db.prepare(
            `UPDATE eval_slices
             SET status = ?1,
                 node_id = CASE WHEN ?1 = 'running' THEN ?2 ELSE node_id END,
                 user_id = CASE WHEN ?1 = 'running' THEN ?3 ELSE user_id END
             WHERE id = ?4 AND status = ?5 AND EXISTS (SELECT 1 FROM task_leases WHERE id = ?6)`,
          ).bind(kind === "verify_eval" ? "verifying" : "running", node.id, identity.id, sliceId, evalState, leaseId),
        );
      } else if (evalState) {
        stmts.push(db.prepare(
          `UPDATE eval_results SET status = ?1, node_id = CASE WHEN ?1 = 'running' THEN ?2 ELSE node_id END,
             user_id = CASE WHEN ?1 = 'running' THEN ?3 ELSE user_id END,
             opponents_json = CASE WHEN ?1 = 'running' THEN ?6 ELSE opponents_json END
           WHERE id = ?4 AND EXISTS (SELECT 1 FROM task_leases WHERE id = ?5)`,
        ).bind(kind === "verify_eval" ? "verifying" : "running", node.id, identity.id, evalId, leaseId, opponentsJson));
      }
      if (probeId !== null) {
        stmts.push(db.prepare(
          `UPDATE budget_probes SET status = 'running', node_id = ?1, user_id = ?2
           WHERE id = ?3 AND status = 'pending' AND EXISTS (SELECT 1 FROM task_leases WHERE id = ?4)`,
        ).bind(node.id, identity.id, probeId, leaseId));
      }
      const [result] = await db.batch<{ leased_at: string }>(stmts);
      const granted = result.results[0];
      if (!granted) return null;
      return { status: 200, body: await leasedTask(env, origin, leaseId, run.id, leaseExpiresIso, granted.leased_at, payload, discardSessions, supportsHandover) };
    };
    const grantAudit = async (rows: AuditShardRow[]) => {
      if (!rows.length) return null;
      const { shards, verifyModels } = await learnInputs(env.DB, run.id, rows, 0, run.current_round, reference);
      const payload = { kind: "verify_shards", run: toRunSummary(run), shards, verify_models: verifyModels, config_overrides: overrides };
      const res = await grant(payload, "evaluator", null, null);
      if (!res) files.clear();
      return res;
    };

    if (phase === "verify" || phase === "evaluate") {
      const verify = phase === "verify";
      if (!wantedRoles.has(verify ? "learner" : "evaluator")) continue;
      const engine = smoke ? null : GAME_CATALOG.find(g => g.game_id === run.game)?.external_engine ?? null;
      const canPlayExternal = !engine || (Array.isArray(engines) && engines.includes(engine));
      const hasOtherVerifier = (needsInternal: boolean, needsPairs: boolean, sessionFree = false) => env.DB.prepare(
        `SELECT 1 FROM node_presence n JOIN user_profiles p ON p.user_id=n.user_id,service_settings s
         WHERE n.id<>?1 AND n.status<>'quarantined' AND n.last_seen_at>=?2 AND p.approval_status='approved' AND p.verification_reason IS NULL
         AND (NOT ?6 OR json_type(n.capabilities_json,'$.internal_eval')='true')
         AND (NOT ?7 OR json_type(n.capabilities_json,'$.eval_opponent_pairs')='true')
         AND (p.role='admin' OR p.can_learn) AND COALESCE(n.capabilities_json->>'$.client_version',0)>=MAX(s.min_client_version,?9)
         AND 'learner' IN (SELECT value FROM json_each(COALESCE(n.dispatch_json->'$.roles',n.roles_json)))
         AND (COALESCE(json_array_length(n.capabilities_json,'$.supported_games'),0)=0 OR ?3 IN (SELECT value FROM json_each(n.capabilities_json,'$.supported_games')))
         AND (?8=0 OR NOT EXISTS (SELECT 1 FROM training_runs WHERE session_node=n.id))
         AND (n.dispatch_json IS NULL OR (COALESCE(n.dispatch_json->>'$.run_id',?4)=?4 AND n.dispatch_json->>'$.driver'=?5 AND
           ?4 NOT IN (SELECT value FROM json_each(n.dispatch_json,'$.exclude_runs')) AND
           (json_array_length(n.dispatch_json,'$.games')=0 OR ?3 IN (SELECT value FROM json_each(n.dispatch_json,'$.games'))))) LIMIT 1`,
      ).bind(node.id, onlineSince(now.getTime()), run.game, run.id, driver, Number(needsInternal), Number(needsPairs), Number(sessionFree), runOverrideMinVer).first();
      const skipEvalVerify = !verify && isVerificationExempt(node.verification_mode, identity.profile.role);
      const canAssignPairs = !verify && Boolean(engine) && run.arm !== SMOKE_ARM &&
        (skipEvalVerify || (opponentPairs && wantedRoles.has("learner")) || Boolean(await hasOtherVerifier(true, true)));

      type EvalPlanContext = {
        activeEvalCount: number;
        pendingEvalCount: number;
        cluster: Awaited<ReturnType<typeof getRunCluster>>;
        evalRate: Map<string, number>;
        ladderIds: Set<string>;
      };
      let evalPlanCtx: EvalPlanContext | null = null;
      const getEvalPlanContext = async (): Promise<EvalPlanContext> => {
        if (evalPlanCtx) return evalPlanCtx;
        const [evalCounts, cluster, evalSpeeds, ladderNow] = await Promise.all([
          env.DB.prepare(
            `SELECT
               (SELECT COUNT(*) FROM task_leases
                WHERE run_id = ?1 AND role = 'evaluator'
                  AND task_kind IN ('eval_milestone', 'eval_budget_probe')
                  AND status = 'leased' AND expires_at > ?2) AS running,
               (SELECT COUNT(*) FROM eval_results
                WHERE run_id = ?1 AND status = 'pending' AND slice_count = 0 AND rejections < 3) +
               (SELECT COUNT(*) FROM eval_slices s JOIN eval_results er ON er.id = s.evaluation_id
                WHERE er.run_id = ?1 AND er.status = 'running' AND er.slice_count > 0
                  AND s.status = 'pending' AND s.rejections < 3) +
               (SELECT COUNT(*) FROM budget_probes bp JOIN training_runs r ON r.id = bp.run_id
                WHERE ?3 = 1 AND bp.run_id = ?1 AND r.auto_scale_budget = 1 AND bp.status = 'pending'
                  AND bp.epoch = r.epoch AND bp.milestone > r.budget_changed_round
                  AND bp.from_evals = COALESCE(json_extract(r.config_overrides_json, '$.n_evals_full'), 32)) AS pending`,
          ).bind(run.id, nowIso, Number(supportsBudgetProbe(run.game))).first<{ running: number | null; pending: number | null }>(),
          getRunCluster(cand, true),
          // 评测代价要用各机器实测的评测速度（同棋种近 7 天，兼容未切片父行与已完成切片）和谁在下公开天梯。
          env.DB.prepare(
            `SELECT node_id, SUM(evals) AS evals, SUM(run) AS run FROM (
               SELECT e.node_id,
                      json_extract(e.eval_telemetry,'$.timings.evals') AS evals,
                      json_extract(e.eval_telemetry,'$.timings.run') AS run
               FROM eval_results e JOIN training_runs r ON r.id = e.run_id
               WHERE r.game = ?1 AND e.slice_count = 0 AND e.completed_at >= ?2 AND e.eval_telemetry IS NOT NULL
               UNION ALL
               SELECT s.node_id,
                      json_extract(s.eval_telemetry,'$.timings.evals') AS evals,
                      json_extract(s.eval_telemetry,'$.timings.run') AS run
               FROM eval_slices s
               JOIN eval_results e ON e.id = s.evaluation_id
               JOIN training_runs r ON r.id = e.run_id
               WHERE r.game = ?1 AND s.status = 'completed' AND s.completed_at >= ?2 AND s.eval_telemetry IS NOT NULL
             ) GROUP BY node_id`,
          ).bind(run.game, new Date(now.getTime() - 7 * 86400_000).toISOString())
            .all<{ node_id: string; evals: number | null; run: number | null }>(),
          activeLadderNodes(env.DB, nowIso),
        ]);
        const evalRate = new Map(
          evalSpeeds.results
            .filter((s) => s.node_id && s.evals && s.run && s.run > 0)
            .map((s) => [s.node_id, s.evals! / s.run!]),
        );
        const ladderIds = new Set([...ladderNow.values()].filter((l) => l.dedicated_games > 0).map((l) => l.node_id));
        evalPlanCtx = {
          activeEvalCount: Number(evalCounts?.running ?? 0),
          pendingEvalCount: Number(evalCounts?.pending ?? 0),
          cluster,
          evalRate,
          ladderIds,
        };
        return evalPlanCtx;
      };
      const decideEvalPlan = async (opts: {
        createdAt: string;
        attempt: number;
        lastRejectedNode: string | null;
        originalNodeId: string | null;
        canRunInternalOnly: boolean;
        sliced: boolean;
        probe?: boolean;
        pendingOverride?: number;
      }): Promise<{ allow: boolean; maxConcurrency: number | null }> => {
        if (verify || run.status !== "active") return { allow: true, maxConcurrency: null };
        const ctx = await getEvalPlanContext();
        const evalNodes: ClusterNode[] = ctx.cluster.nodes.map((n) => {
          const canRunForTarget =
            n.can_evaluate &&
            n.roles.includes("evaluator") &&
            (opts.probe
              ? Boolean(n.budget_probe)
              : opts.sliced
                ? n.internal_eval && n.eval_opponent_pairs
                : !engine || n.can_play_external || (opts.canRunInternalOnly && n.internal_eval && n.eval_opponent_pairs)) &&
            (n.id === node.id || opts.lastRejectedNode !== n.id) &&
            (opts.attempt === 1 || opts.originalNodeId !== n.id);
          return {
            ...n,
            can_evaluate_current: canRunForTarget,
            eval_rate: ctx.evalRate.get(n.id) ?? null,
            ladder: ctx.ladderIds.has(n.id),
          };
        });
        const selfNode = evalNodes.find((n) => n.id === node.id);
        if (!selfNode) return { allow: true, maxConcurrency: null };
        const evalPlan = planEvaluation({
          ladderNodeCount: ctx.ladderIds.size,
          pendingSec: Math.max(0, (now.getTime() - Date.parse(opts.createdAt)) / 1000),
          requestingNode: selfNode,
          allNodes: evalNodes,
          runStatus: run.status,
          activeEvalCount: ctx.activeEvalCount,
          pendingEvalCount: opts.pendingOverride ?? ctx.pendingEvalCount,
          rowsPerRound: Math.ceil(run.samples_per_round / Math.max(1, run.reuse)),
          roundSeconds: run.round_seconds,
          priors: ctx.cluster.priors,
          reservedLearnerId: ctx.cluster.learnerPlan.bestNodeId,
          currentRunId: run.id,
          sliced: opts.sliced,
          probe: opts.probe,
        });
        if (ctx.activeEvalCount >= evalPlan.maxConcurrency) {
          return { allow: false, maxConcurrency: evalPlan.maxConcurrency };
        }
        if (opts.attempt === 1 && evalPlan.shouldYield) {
          return { allow: false, maxConcurrency: evalPlan.maxConcurrency };
        }
        return { allow: true, maxConcurrency: evalPlan.maxConcurrency };
      };

      const tryProbeDispatch = async (): Promise<{ lease: { status: number; body: Record<string, unknown> }; reserved?: never } | { lease?: never; reserved: boolean }> => {
        if (verify || run.status !== "active" || Number(run.auto_scale_budget ?? 0) !== 1 || !supportsBudgetProbe(run.game)) {
          return { reserved: false };
        }
        const pendingProbes = (await env.DB.prepare(
          `SELECT bp.id, bp.epoch, bp.milestone, bp.checkpoint_key, bp.checkpoint_sha256, bp.checkpoint_size,
                  bp.from_evals, bp.to_evals, bp.pairs, bp.created_at,
                  (u.id IS NOT NULL) AS checkpoint_ready,
                  EXISTS (SELECT 1 FROM budget_probes bp2 WHERE bp2.run_id = ?1 AND bp2.status = 'running') AS has_running
           FROM budget_probes bp
           LEFT JOIN uploads u ON u.id = bp.checkpoint_key AND u.status = 'committed' AND u.deleting = 0 AND u.invalidated = 0
           WHERE bp.run_id = ?1 AND bp.status = 'pending'
           ORDER BY bp.milestone DESC, bp.id DESC`,
        ).bind(run.id).all<{
          id: number;
          epoch: number;
          milestone: number;
          checkpoint_key: string;
          checkpoint_sha256: string;
          checkpoint_size: number;
          from_evals: number;
          to_evals: number;
          pairs: number;
          created_at: string;
          checkpoint_ready: number;
          has_running: number;
        }>()).results;
        if (!pendingProbes.length) return { reserved: false };
        if (pendingProbes.some((p) => !p.checkpoint_ready)) {
          // Retire any pending probe whose checkpoint was deleted/invalidated so future milestones aren't blocked.
          await env.DB.prepare(
            `UPDATE budget_probes SET status = 'failed', reason = 'checkpoint_unavailable', completed_at = ?1
             WHERE run_id = ?2 AND status = 'pending'
               AND NOT EXISTS (SELECT 1 FROM uploads u WHERE u.id = budget_probes.checkpoint_key AND u.status = 'committed' AND u.deleting = 0 AND u.invalidated = 0)`,
          ).bind(nowIso, run.id).run();
        }
        const currM = effectiveEvalsFull(run.config_overrides_json);
        const eraStart = Number(run.budget_changed_round ?? 0);
        const bp = pendingProbes.find(
          (p) => Boolean(p.checkpoint_ready) && p.epoch === run.epoch && p.from_evals === currM && p.milestone > eraStart,
        );
        if (!bp || Boolean(bp.has_running)) return { reserved: false };

        const canRunProbe = (identity.profile.role === "admin" || skipEvalVerify) && Boolean(capabilities.budget_probe);
        if (canRunProbe) {
          const plan = await decideEvalPlan({
            createdAt: bp.created_at,
            attempt: 1,
            lastRejectedNode: null,
            originalNodeId: null,
            canRunInternalOnly: true,
            sliced: false,
            probe: true,
          });
          if (plan.allow) {
            files.clear();
            const probePayload = {
              kind: "eval_budget_probe" as const,
              run: toRunSummary(run),
              probe_id: bp.id,
              milestone: bp.milestone,
              from_evals: bp.from_evals,
              to_evals: bp.to_evals,
              pairs: bp.pairs,
              checkpoint_download: {
                url: reference(bp.checkpoint_key),
                sha256: bp.checkpoint_sha256,
                size_bytes: bp.checkpoint_size,
                filename: `model_r${bp.milestone}.pt`,
              },
              config_overrides: overrides,
            };
            const probeResult = await grant(probePayload, "evaluator", null, bp.milestone, {
              probeId: bp.id,
              maxEvalConcurrency: plan.maxConcurrency,
            });
            if (probeResult) return { lease: probeResult };
            files.clear();
          }
        }
        const probeWaitSec = Math.max(0, (now.getTime() - Date.parse(bp.created_at)) / 1000);
        if (probeWaitSec >= EVAL_YIELD_MAX_WAIT_SEC) return { reserved: false };
        const cluster = evalPlanCtx ? evalPlanCtx.cluster : await getRunCluster(cand, true);
        const hasOnlineProbeEvaluator = cluster.nodes.some(
          (n) =>
            n.can_evaluate &&
            n.roles.includes("evaluator") &&
            !n.holds_other_session &&
            Boolean(n.budget_probe) &&
            n.id !== cluster.learnerPlan.bestNodeId &&
            (!n.busy || n.active_role === "actor" || !n.active_run_id || n.active_run_id === run.id),
        );
        return { reserved: hasOnlineProbeEvaluator };
      };

      const probeOutcome = await tryProbeDispatch();
      if (probeOutcome.lease) return probeOutcome.lease;
      if (probeOutcome.reserved) continue;

      const trySliceDispatch = async () => {
        if (!internalEval || !opponentPairs) return null;
        if (!verify && !canAssignPairs) return null;
        const slices = (await env.DB.prepare(
          `SELECT s.id, s.evaluation_id, s.slice_index, s.opponent_milestone, s.opponent_sha256, s.opponent_key, s.pairs,
                  s.report_key, s.created_at, s.last_rejected_node,
                  e.milestone, e.attempt, e.checkpoint_key, e.checkpoint_sha256, e.checkpoint_size, e.created_at AS eval_created_at,
                  ru.size_bytes AS report_size, ru.sha256 AS report_sha256,
                  ou.size_bytes AS opponent_size
           FROM eval_slices s
           JOIN eval_results e ON e.id = s.evaluation_id
           JOIN uploads ou ON ou.id = s.opponent_key AND ou.sha256 = s.opponent_sha256 AND ou.status = 'committed' AND ou.deleting = 0 AND ou.invalidated = 0
           LEFT JOIN uploads ru ON ru.id = s.report_key
           WHERE e.run_id = ?1 AND e.status = 'running' AND e.slice_count > 0 AND e.checkpoint_key IS NOT NULL
             AND s.status = ?2 AND s.rejections < 3
             AND (?3 OR (NOT ?7 AND s.last_rejected_node IS NOT ?4) OR NOT EXISTS (
               SELECT 1 FROM eligible_evaluators other JOIN worker_nodes peer ON peer.id = other.id
               WHERE other.id <> ?4 AND other.last_seen_at >= ?5
                 AND json_type(other.capabilities_json, '$.internal_eval') = 'true'
                 AND json_type(other.capabilities_json, '$.eval_opponent_pairs') = 'true'
                 AND (peer.dispatch_json IS NULL OR ('evaluator' IN (SELECT value FROM json_each(peer.dispatch_json, '$.roles')) AND
                   COALESCE(peer.dispatch_json->>'$.run_id', e.run_id) = e.run_id AND peer.dispatch_json->>'$.driver' = ?8 AND
                   e.run_id NOT IN (SELECT value FROM json_each(COALESCE(peer.dispatch_json->'$.exclude_runs', '[]'))) AND
                   (json_array_length(peer.dispatch_json, '$.games') = 0 OR ?6 IN (SELECT value FROM json_each(peer.dispatch_json, '$.games')))))
                 AND (COALESCE(json_array_length(other.capabilities_json, '$.supported_games'), 0) = 0 OR
                   ?6 IN (SELECT value FROM json_each(other.capabilities_json, '$.supported_games')))
             ))
           ORDER BY e.milestone ASC, s.slice_index ASC
           LIMIT 4`,
        ).bind(run.id, verify ? "awaiting_verification" : "pending", Number(verify), node.id,
          onlineSince(now.getTime()), run.game, Number(holding), driver).all<{
          id: string;
          evaluation_id: number;
          slice_index: number;
          opponent_milestone: number;
          opponent_sha256: string;
          opponent_key: string;
          pairs: number;
          report_key: string | null;
          created_at: string;
          last_rejected_node: string | null;
          milestone: number;
          attempt: number;
          checkpoint_key: string;
          checkpoint_sha256: string;
          checkpoint_size: number;
          eval_created_at: string;
          report_size: number | null;
          report_sha256: string | null;
          opponent_size: number;
        }>()).results;
        if (!slices.length) return null;
        if (verify && holding && await hasOtherVerifier(true, true, true)) return null;
        const first = slices[0];
        const plan = await decideEvalPlan({
          createdAt: first.eval_created_at,
          attempt: first.attempt,
          lastRejectedNode: first.last_rejected_node,
          originalNodeId: null,
          canRunInternalOnly: true,
          sliced: true,
        });
        if (!plan.allow) return null;
        for (const s of slices) {
          if (verify && (!s.report_key || s.report_size == null || !s.report_sha256)) continue;
          files.clear();
          const singleOppJson = JSON.stringify([
            { milestone: s.opponent_milestone, sha256: s.opponent_sha256, object_key: s.opponent_key, pairs: s.pairs },
          ]);
          const payload = {
            kind: verify ? "verify_eval" : "eval_milestone",
            run: toRunSummary(run),
            milestone: s.milestone,
            checkpoint_download: {
              url: reference(s.checkpoint_key),
              sha256: s.checkpoint_sha256,
              size_bytes: s.checkpoint_size,
              filename: `model_r${s.milestone}.pt`,
            },
            ...(verify && s.report_key
              ? {
                  report_download: {
                    url: reference(s.report_key),
                    size_bytes: s.report_size!,
                    sha256: s.report_sha256!,
                    filename: "report.json",
                  },
                }
              : {}),
            opponents: [
              {
                milestone: s.opponent_milestone,
                pairs: s.pairs,
                checkpoint_download: {
                  url: reference(s.opponent_key),
                  sha256: s.opponent_sha256,
                  size_bytes: s.opponent_size,
                  filename: `model_r${s.opponent_milestone}.pt`,
                },
              },
            ],
            config_overrides: overrides,
          };
          const res = await grant(payload, verify ? "learner" : "evaluator", null, s.milestone, {
            evalId: s.evaluation_id,
            evalSliceId: s.id,
            opponentsJson: singleOppJson,
            needsPairs: true,
            maxEvalConcurrency: verify ? null : plan.maxConcurrency,
          });
          if (res) return res;
          files.clear();
        }
        return null;
      };

      const sliceRes = await trySliceDispatch();
      if (sliceRes) return sliceRes;

      const internalOnly = `(?12 AND e.attempt=1 AND EXISTS (
        SELECT 1 FROM eval_results prior JOIN uploads u ON u.id=prior.checkpoint_key
        WHERE prior.run_id=e.run_id AND prior.milestone<e.milestone AND prior.attempt=1
          AND u.status='committed' AND u.deleting=0 AND u.invalidated=0))`;
      const e = await env.DB.prepare(
        `SELECT e.*, u.size_bytes AS report_size, u.sha256 AS report_sha256,
                CASE WHEN e.attempt > 1 THEN (
                  SELECT first.node_id FROM eval_results first
                  WHERE first.run_id = e.run_id AND first.milestone = e.milestone AND first.attempt = 1
                ) ELSE NULL END AS original_node_id
         FROM eval_results e
         LEFT JOIN uploads u ON e.report_key = u.id
         WHERE e.run_id = ?1 AND e.checkpoint_key IS NOT NULL AND e.status = ?2 AND e.slice_count = 0 AND e.rejections < 3 AND
           (NOT ?3 OR ?10 OR e.opponents_json = '[]') AND
           (NOT ?3 OR ?11 OR NOT EXISTS (SELECT 1 FROM json_each(e.opponents_json) o WHERE o.value->>'$.pairs' IS NOT NULL)) AND
           (?3 OR ?13 OR (?11 AND ${internalOnly})) AND
           (?3 OR (NOT ?8 AND e.last_rejected_node IS NOT ?4) OR NOT EXISTS (
              SELECT 1 FROM eligible_evaluators other JOIN worker_nodes peer ON peer.id=other.id
              WHERE other.id <> ?4 AND other.last_seen_at >= ?5
                AND (peer.dispatch_json IS NULL OR ('evaluator' IN (SELECT value FROM json_each(peer.dispatch_json,'$.roles')) AND
                  COALESCE(peer.dispatch_json->>'$.run_id', e.run_id)=e.run_id AND peer.dispatch_json->>'$.driver'=?9 AND
                  (json_array_length(peer.dispatch_json,'$.games')=0 OR ?7 IN (SELECT value FROM json_each(peer.dispatch_json,'$.games')))))
                AND (?6 IS NULL OR ?6 IN (SELECT value FROM json_each(other.capabilities_json,'$.external_engines'))
                  OR (${internalOnly} AND json_type(other.capabilities_json,'$.internal_eval')='true'
                    AND json_type(other.capabilities_json,'$.eval_opponent_pairs')='true'))
                AND (COALESCE(json_array_length(other.capabilities_json,'$.supported_games'),0) = 0 OR
                     ?7 IN (SELECT value FROM json_each(other.capabilities_json,'$.supported_games')))
                AND (e.attempt = 1 OR other.id <> (SELECT first.node_id FROM eval_results first WHERE first.run_id = e.run_id
                     AND first.milestone = e.milestone AND first.attempt = 1))))
           AND (?3 OR e.attempt = 1 OR NOT EXISTS (
           SELECT 1 FROM eval_results original WHERE original.run_id = e.run_id AND original.milestone = e.milestone
           AND original.attempt = 1 AND original.node_id = ?4))
         ORDER BY e.milestone, e.attempt LIMIT 1`,
      ).bind(run.id, verify ? "awaiting_verification" : "pending", Number(verify), node.id,
          onlineSince(now.getTime()), engine,
          run.game, Number(holding), driver, Number(internalEval), Number(opponentPairs),
          Number(canAssignPairs && run.game === "xiangqi"), Number(canPlayExternal)).first<{
        id: number;
        attempt: number;
        milestone: number; checkpoint_key: string; checkpoint_sha256: string; checkpoint_size: number;
        report_key: string; report_size: number; report_sha256: string;
        opponents_json: string;
        created_at: string;
        last_rejected_node: string | null;
        original_node_id: string | null;
      }>();
      if (!e) continue;
      const assigned = JSON.parse(e.opponents_json) as EvalOpponent[];
      const assignedPairs = assigned.some(o => o.pairs !== undefined);
      if (verify && holding && await hasOtherVerifier(assigned.length > 0, assignedPairs, true)) continue;

      type OpponentFile = EvalOpponent & { size_bytes: number };
      let opponents: OpponentFile[] = [];
      let hasPriorCheckpoint = false;
      if (verify && assigned.length) {
        const downloads = (await env.DB.prepare(
          `SELECT u.size_bytes
           FROM json_each(?) o JOIN uploads u ON u.id=o.value->>'$.object_key' AND u.sha256=o.value->>'$.sha256'
           ORDER BY o.key`,
        ).bind(e.opponents_json).all<{ size_bytes: number }>()).results;
        if (downloads.length !== assigned.length) continue;
        opponents = assigned.map((o, i) => ({ ...o, size_bytes: downloads[i].size_bytes }));
      } else if (!verify && internalEval && engine && run.arm !== SMOKE_ARM) {
        // Xiangqi repeats of external reports must play the same external tiers.
        const newFormat = opponentPairs && canAssignPairs && (run.game !== "xiangqi" || e.attempt === 1);
        const prior = (await env.DB.prepare(
          `SELECT DISTINCT e.milestone, u.sha256, u.id AS object_key, u.size_bytes
           FROM eval_results e JOIN uploads u ON u.id=e.checkpoint_key
           WHERE e.run_id=?1 AND e.milestone<?2 AND e.attempt=1 AND u.status='committed' AND u.deleting=0 AND u.invalidated=0
           ORDER BY e.milestone DESC LIMIT ?3`,
        ).bind(run.id, e.milestone, newFormat ? 10 : 4).all<OpponentFile>()).results;
        hasPriorCheckpoint = prior.length > 0;
        if (newFormat && prior.length) {
          const history = (await env.DB.prepare(
            `SELECT e.milestone, m.value->>'$.opponent_milestone' AS opponent,
                    m.value->>'$.games' AS games, m.value->>'$.score' AS score
             FROM eval_results e, json_each(e.matches_json) m
             WHERE e.run_id=?1 AND e.status='completed' AND e.milestone<?2 AND m.value->>'$.kind'='internal'
               AND m.value->>'$.opponent_milestone'<e.milestone AND m.value->>'$.games'>0
             ORDER BY e.milestone, e.attempt, m.key`,
          ).bind(run.id, e.milestone).all<InternalResult>()).results;
          const counts = milestonePairCounts(prior.map(o => o.milestone), history, run.game);
          opponents = prior.map((o, i) => ({ ...o, pairs: counts[i] }));
        } else {
          opponents = [prior[0], prior[3]].filter((o): o is OpponentFile => o !== undefined);
        }
      }
      const needsPairs = opponents.some(o => o.pairs !== undefined);
      if (!verify && !canPlayExternal && !needsPairs) continue;
      const useSlices = !verify && run.game === "xiangqi" && e.attempt === 1 && run.arm !== SMOKE_ARM && needsPairs && opponents.length > 1;

      let maxEvalConcurrency: number | null = null;
      if (!verify && run.status === "active") {
        let canRunInternalOnly = useSlices || (needsPairs && run.game === "xiangqi" && e.attempt === 1);
        if (
          !canRunInternalOnly &&
          engine &&
          run.game === "xiangqi" &&
          e.attempt === 1 &&
          run.arm !== SMOKE_ARM &&
          canAssignPairs
        ) {
          const ctx = await getEvalPlanContext();
          if (ctx.cluster.nodes.some((n) => n.id !== node.id && !n.can_play_external && n.internal_eval && n.eval_opponent_pairs)) {
            if (hasPriorCheckpoint) {
              canRunInternalOnly = true;
            } else {
              const hasPrior = await env.DB.prepare(
                `SELECT 1 FROM eval_results prior JOIN uploads u ON u.id = prior.checkpoint_key
                 WHERE prior.run_id = ?1 AND prior.milestone < ?2 AND prior.attempt = 1
                   AND u.status = 'committed' AND u.deleting = 0 AND u.invalidated = 0
                 LIMIT 1`,
              ).bind(run.id, e.milestone).first();
              canRunInternalOnly = Boolean(hasPrior);
            }
          }
        }
        const ctx = await getEvalPlanContext();
        const plan = await decideEvalPlan({
          createdAt: e.created_at,
          attempt: e.attempt,
          lastRejectedNode: e.last_rejected_node,
          originalNodeId: e.original_node_id,
          canRunInternalOnly,
          sliced: useSlices,
          pendingOverride: useSlices ? Math.max(ctx.pendingEvalCount, opponents.length) : undefined,
        });
        maxEvalConcurrency = plan.maxConcurrency;
        if (!plan.allow) continue;
      }

      const opponentsJson = verify ? e.opponents_json : JSON.stringify(opponents.map(({ milestone, sha256, object_key, pairs }) =>
        ({ milestone, sha256, object_key, pairs })));
      if (useSlices) {
        files.clear();
        const materializeSlices = opponents.map((o, idx) => ({
          id: evalSliceId(e.id, idx),
          slice_index: idx,
          opponent_milestone: o.milestone,
          opponent_sha256: o.sha256,
          opponent_key: o.object_key,
          pairs: o.pairs!,
        }));
        // Register every materialized opponent upload in files so grant() verifies all of them are committed & live.
        for (const o of opponents) reference(o.object_key);
        const firstOpp = opponents[0];
        const singleOpp0Json = JSON.stringify([
          { milestone: firstOpp.milestone, sha256: firstOpp.sha256, object_key: firstOpp.object_key, pairs: firstOpp.pairs },
        ]);
        const payload = {
          kind: "eval_milestone" as const,
          run: toRunSummary(run),
          milestone: e.milestone,
          checkpoint_download: {
            url: reference(e.checkpoint_key),
            sha256: e.checkpoint_sha256,
            size_bytes: e.checkpoint_size,
            filename: `model_r${e.milestone}.pt`,
          },
          opponents: [
            {
              milestone: firstOpp.milestone,
              pairs: firstOpp.pairs,
              checkpoint_download: {
                url: reference(firstOpp.object_key),
                sha256: firstOpp.sha256,
                size_bytes: firstOpp.size_bytes,
                filename: `model_r${firstOpp.milestone}.pt`,
              },
            },
          ],
          config_overrides: overrides,
        };
        const result = await grant(payload, "evaluator", null, e.milestone, {
          evalId: e.id,
          evalSliceId: materializeSlices[0].id,
          materializeSlices,
          allOpponentsJson: opponentsJson,
          opponentsJson: singleOpp0Json,
          needsPairs: true,
          maxEvalConcurrency,
        });
        if (result) return result;
        // Another evaluator may have materialized this milestone concurrently; immediately grab one of its pending slices.
        files.clear();
        evalPlanCtx = null;
        onlineRowsCache = null;
        clusterByRun.delete(run.id);
        const racedSlice = await trySliceDispatch();
        if (racedSlice) return racedSlice;
        continue;
      }

      files.clear();
      const payload = {
        kind: verify ? "verify_eval" : "eval_milestone", run: toRunSummary(run), milestone: e.milestone,
        checkpoint_download: { url: reference(e.checkpoint_key), sha256: e.checkpoint_sha256,
          size_bytes: e.checkpoint_size, filename: `model_r${e.milestone}.pt` },
        ...(verify ? { report_download: { url: reference(e.report_key),
          size_bytes: e.report_size, sha256: e.report_sha256, filename: "report.json" } }
          : {}),
        ...(opponents.length ? { opponents: opponents.map(o => ({ milestone: o.milestone, pairs: o.pairs,
          checkpoint_download: { url: reference(o.object_key), sha256: o.sha256, size_bytes: o.size_bytes,
            filename: `model_r${o.milestone}.pt` } })) } : {}),
        config_overrides: overrides,
      };
      const result = await grant(payload, verify ? "learner" : "evaluator", null, e.milestone, {
        evalId: e.id,
        opponentsJson,
        needsPairs,
        maxEvalConcurrency: verify ? null : maxEvalConcurrency,
      });
      if (result) return result;
    }

    // 2. Learner round step (strictly single active learner lease per run)
    if (phase === "learn" && wantedRoles.has("learner") && run.status === "active" && hasMoreRounds(run) &&
        (hasLocal || run.current_round === run.latest_resume_round)) {
      let awaitingHandoverCommit = false;
      if (hasLocal && run.latest_resume_round < run.current_round) {
        const currentMatches =
          node.current_status === "completed" &&
          node.current_run_id === run.id &&
          (node.current_release_session === 1 || node.current_release_session === "1" || node.current_release_session === "true") &&
          Boolean(node.current_completed_at && node.current_completed_at >= handoverGraceIso);
        if (currentMatches) {
          awaitingHandoverCommit = true;
        } else if (node.current_run_id !== run.id) {
          const recentHandover = await env.DB.prepare(
            `SELECT 1 FROM task_leases
             WHERE run_id = ?1 AND node_id = ?2 AND role = 'learner' AND status = 'completed'
               AND model_round = ?3 AND completed_at >= ?4
               AND json_extract(payload_json, '$.release_session') = 1
             LIMIT 1`,
          )
            .bind(run.id, node.id, run.current_round, handoverGraceIso)
            .first();
          awaitingHandoverCommit = Boolean(recentHandover);
        }
      }
      if (awaitingHandoverCommit) {
        handoverPending = true;
        continue;
      }

      const isBootstrap = run.current_round === 0 && !run.latest_actor_model_key;
      if (!isLearning && (isBootstrap || supply.pending_rows >= supply.needed_rows)) {
        let releaseSession = false;
        let preemptSession = false;

        if (hasLocal) {
          if (departing && run.current_round > run.latest_resume_round) {
            releaseSession = true;
          } else if (supportsHandover && (await hasOtherOnlineLearner())) {
            const cluster = await getRunCluster(cand);
            const plan = cluster.learnerPlan;
            if (plan.shouldHandover) {
              if (plan.canPreemptNow) {
                // Resume is already synced on R2 and the better learner is idle: yield immediately.
                continue;
              }
              // Run one final round with forced resume upload and session release so the better
              // learner can take over with zero rollback.
              releaseSession = true;
            }
          }
        } else {
          const cluster = await getRunCluster(cand);
          const plan = cluster.learnerPlan;
          if (run.session_node !== null) {
            if (cluster.sessionLive) {
              if (!(plan.canPreemptNow && plan.bestNodeId === node.id)) {
                continue;
              }
              preemptSession = true;
            } else {
              // Session owner is offline and resume is already synced on R2: take over with zero rollback.
              if (plan.bestNodeId !== null && plan.bestNodeId !== node.id) {
                continue;
              }
              preemptSession = true;
            }
          } else if (plan.bestNodeId !== null && plan.bestNodeId !== node.id) {
            continue;
          }
        }

        const minModelRound = Math.max(0, run.current_round - run.max_model_lag_rounds);
        if (minModelRound > 0) {
          // 隔离时间由 shard_settled 写入，供清理任务使用，见 docs/d1-triggers.md。
          await env.DB.prepare(
            `UPDATE selfplay_shards
             SET status = 'quarantined', verdict = 'rejected', reason_code = 'stale', quarantine_reason = 'stale_model_lag'
             WHERE run_id = ? AND status = 'pending' AND model_round < ?`,
          )
            .bind(run.id, minModelRound)
            .run();
        }

        const { results: pendingShards } = await pendingLearnShards(env.DB, run, minModelRound, nowIso,
          clientVersion >= PIPELINE_MIN_CLIENT_VERSION, readerFormats);

        const pendingRows = pendingShards.reduce((n, shard) => n + shard.rows_count, 0);
        if (isBootstrap || pendingRows >= supply.needed_rows) {
          const targetRound = run.current_round + 1;
          const selectedShards = isBootstrap ? [] : pendingShards;
          const isMilestone =
            targetRound === run.target_rounds ||
            (run.milestone_interval > 0 && targetRound % run.milestone_interval === 0);
          const uploadResume = isMilestone || targetRound === 1 || releaseSession || await resumeTimerDue(env.DB, run);
          // 受信生产者的分片在评测机有空时延后抽检，学习节点只做 CPU 检查和根前向；免抽检模式下直接跳过事后抽检。
          const canDeferClient = clientVersion >= PIPELINE_MIN_CLIENT_VERSION;
          const trusted = selectedShards.filter(trustedShard);
          const auditable = node.verification_mode === "all" && trusted.length
            ? await auditDeferral(env.DB, run, now.getTime(), PIPELINE_MIN_CLIENT_VERSION, trusted) : null;
          const { shards: shardInputs, offered: offeredShards, models, verifyModels } =
            await learnInputs(env.DB, run.id, selectedShards, minModelRound, run.current_round, reference, auditable, node.verification_mode, canDeferClient);
          const resumeReplayChunks = !hasLocal && run.latest_resume_key
            ? (
                await env.DB.prepare(
                  `SELECT c.seq, u.object_key, u.sha256, u.size_bytes
                   FROM resume_replay_chunks c
                   JOIN uploads u ON u.id = c.chunk_key
                   WHERE c.resume_key = ? AND u.status = 'committed' AND u.invalidated = 0 AND u.deleting = 0
                   ORDER BY c.seq ASC`,
                )
                  .bind(run.latest_resume_key)
                  .all<{ seq: number; object_key: string; sha256: string; size_bytes: number }>()
              ).results.map((ch) => ({
                url: reference(ch.object_key),
                sha256: ch.sha256,
                size_bytes: ch.size_bytes,
                filename: `chunk_${ch.seq}_${ch.sha256.slice(0, 12)}.rc`,
              }))
            : [];
          if (
            (resumeReplayChunks.length > 0 || models.some((m) => Boolean(m.base_object_key))) &&
            clientVersion < DELTA_MIN_CLIENT_VERSION
          ) {
            continue;
          }
          const canChunkResume = node.minimum >= DELTA_MIN_CLIENT_VERSION && clientVersion >= DELTA_MIN_CLIENT_VERSION;
          const deltaBase = isMilestone || uploadResume ? null : deltaBaseFor(run, targetRound, node.minimum, clientVersion);
          const payload = {
            kind: "learn_round" as const,
            run: toRunSummary(run),
            from_round: run.current_round,
            target_round: targetRound,
            shards: shardInputs,
            verify_models: verifyModels,
            ...(deltaBase ? { delta_base: deltaBase } : {}),
            session_id: hasLocal ? run.session_id : null,
            upload_resume: uploadResume,
            ...(releaseSession ? { release_session: true } : {}),
            ...(canChunkResume ? { chunked_resume: true } : {}),
            resume_download: !hasLocal && run.latest_resume_key
              ? {
                  url: reference(run.latest_resume_key),
                  sha256: run.latest_resume_sha256,
                  size_bytes: run.latest_resume_size,
                  filename: `round_${run.current_round}_resume.pt`,
                }
              : null,
            ...(resumeReplayChunks.length ? { resume_replay_chunks: resumeReplayChunks } : {}),
            is_milestone: isMilestone,
            config_overrides: overrides,
          };

          const result = await grant(payload, "learner", targetRound, isMilestone ? targetRound : null, { preemptSession, offeredShards });
          if (result) return result;
        }
      }
    }

    if (phase === "audit" || phase === "audit_tail") {
      if (!canAudit || (run.status !== "active" && run.status !== "completed")) continue;
      let rows = await getAuditRows(run.id);
      if (!rows.length) continue;
      const isUrgent = () =>
        rows.length >= AUDIT_BATCH_SHARDS ||
        now.getTime() - Date.parse(rows[0].created_at) >= AUDIT_DEFER_MS;
      if (phase === "audit" && !isUrgent()) continue;
      let result = await grantAudit(rows);
      if (!result) {
        auditRowsByRun.delete(run.id);
        rows = await getAuditRows(run.id);
        if (rows.length && (phase === "audit_tail" || isUrgent())) {
          result = await grantAudit(rows);
        }
      }
      if (result) return result;
      continue;
    }

    // 3. Actor self-play shard generation (subject to backpressure ceiling)
    if (phase === "play" && wantedRoles.has("actor") && run.status === "active" && hasMoreRounds(run) && run.latest_actor_model_key) {
      if (handoverPending && hasLocal) {
        continue;
      }
      const retainedSessions = locals.filter((l) => !discardSessions.includes(l.run_id));
      const holdsAnySession = holding || retainedSessions.length > 0;
      if (holdsAnySession && wantedRoles.has("learner")) {
        const selfNativeActor =
          !smoke &&
          retainedSessions.length <= 1 &&
          supportsNativeCudaSelfPlay(
            typeof capabilities.actor_backend === "string" ? capabilities.actor_backend : null,
            run.game,
            typeof capabilities.worker_version === "string" ? capabilities.worker_version : null,
          );
        // Protect <= 18 GiB GPUs from co-running Python self-play while holding a resident CUDAGraph
        // learner session whenever other actors exist; allow >= 15.5 GiB (e.g. 4070 Ti SUPER 16 GiB)
        // when self-play runs in the isolated native-cuda context (~0.65 GiB, released before learn_round).
        if (!canCoRunActorWithSession(nodeVramMb, true, selfNativeActor)) {
          const hasOtherActors = sustainedRowsPerSec > 0 || (await hasOtherOnlineActor(run));
          if (!canCoRunActorWithSession(nodeVramMb, hasOtherActors, selfNativeActor)) {
            if (holding) waitingEta = Math.min(waitingEta, ownerEta);
            continue;
          }
        }
      }
      if (!holding && wantedRoles.has("learner") && supply.pending_rows + supply.in_flight_rows >= supply.needed_rows) {
        // If this node is the incoming preferred learner waiting for a handover (including while
        // the current holder finishes its final learn_round) or cold takeover, and external actors
        // already cover the next round, stay free to claim learning quickly.
        const cachedCluster =
          clusterByRun.get(run.id) ??
          (isLearning && run.session_node !== null ? await getRunCluster(cand) : undefined);
        if (
          cachedCluster &&
          cachedCluster.learnerPlan.preferredNodeId === node.id &&
          (cachedCluster.learnerPlan.shouldHandover ||
            !cachedCluster.sessionLive ||
            run.session_node === null)
        ) {
          waitingEta = Math.min(waitingEta, isLearning ? 5 : cand.eta);
          continue;
        }
      }
      const playEvals = holding && wantedRoles.has("learner") && sustainedRowsPerSec > 0
        ? learnerGapEvals(
            targetEvals,
            ownSeconds,
            ownerEta,
            Math.max(0, supply.needed_rows - supply.pending_rows - supply.in_flight_rows),
            evalsPerRow,
          )
        : targetEvals;
      const estPlaySec = targetEvals > 0 ? ((ownSeconds ?? TARGET_SHARD_SEC) * playEvals) / targetEvals : ownSeconds;
      if (holding && wantedRoles.has("learner") && !learnerCanPlay(ownerEta, estPlaySec)) {
        waitingEta = Math.min(waitingEta, ownerEta);
        continue;
      }
      if (fitsLag && supply.pending_rows + supply.in_flight_rows < supply.limit_rows) {
        if (run.latest_actor_is_delta === 1 && clientVersion < DELTA_MIN_CLIENT_VERSION) {
          continue;
        }
        const playRows = playEvals === targetEvals ? estimatedRows : Math.max(1, Math.round(playEvals / evalsPerRow));
        // 对弈用已发布的权重：轮次、文件和 delta 基底都取自已发布上传记录。
        const base = run.latest_actor_is_delta === 1 ? await publishedBase(env.DB, run.latest_actor_model_key) : null;
        const deltaBase = base
          ? { url: reference(base.object_key), sha256: base.sha256, size_bytes: base.size_bytes, filename: `model_r${base.round}.pt` }
          : undefined;
        const payload = {
          kind: "self_play_batch" as const,
          run: toRunSummary(run),
          model_round: publishedRound,
          target_evals: playEvals,
          // shard_format：对弈机要写的分片格式，缺省为 3。上线开关：读取安全靠分片格式配对，这里只避免在能读格式 4 的学习节点上线前产出读不了的分片。
          ...(node.minimum >= ROOT_OUTPUTS_MIN_CLIENT_VERSION && isVerificationExempt(node.verification_mode, identity.profile.role)
            ? { shard_format: ROOT_OUTPUTS_SHARD_FORMAT } : {}),
          model_download: {
            url: reference(run.latest_actor_model_key),
            sha256: run.latest_actor_model_sha256,
            size_bytes: run.latest_actor_model_size,
            filename: `model_r${publishedRound}.pt`,
            ...(deltaBase ? { delta_base: deltaBase } : {}),
          },
          config_overrides: overrides,
        };

        const result = await grant(payload, "actor", publishedRound, null, { actorEstimatedRows: playRows });
        if (result) return result;
      }
    }
  }

  if (handoverPending) {
    return idle("handover_pending", 2);
  }
  const playable = candidates.filter((c) => c.run.status === "active" && c.run.latest_actor_model_key && hasMoreRounds(c.run));
  const enough = wantedRoles.has("actor") && playable.length > 0 && playable.every(({supply}) => supply.pending_rows + supply.in_flight_rows >= supply.limit_rows);
  const reason = enough ? "enough_workers" : runs.length ? "waiting_for_work" : "no_active_runs";
  const delay = (reason === "waiting_for_work" || reason === "enough_workers") && wantedRoles.has("learner") && (playable.length > 0 || holding)
    ? learnerRetryDelay(holding ? waitingEta : Math.min(...playable.map((c) => c.eta)))
    : retryDelay(Math.min(waitingEta, ...playable.map((c) => c.nextSlot)));
  return idle(reason, delay);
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
    `SELECT id, run_id, role, status, expires_at,
            COALESCE(task_kind, json_extract(payload_json, '$.kind')) AS kind,
            json_extract(payload_json, '$.heartbeat_ttl_sec') AS heartbeat_ttl_sec
     FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, body.node_id, identity.id)
    .first<{
      id: string;
      run_id: string;
      role: WorkerRole;
      status: string;
      expires_at: string;
      kind: string;
      heartbeat_ttl_sec: number | null;
    }>();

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
    run && ((run.status==="paused" && lease.kind==="import") || run.status === "active" || (run.status === "completed" && (lease.role === "evaluator" || lease.kind === "verify_eval")));
  if (!runStillAllows) {
    return { status: 200, body: { ok: true, cancel: true, expires_at: null } };
  }

  const ttlSec =
    typeof lease.heartbeat_ttl_sec === "number" && Number.isFinite(lease.heartbeat_ttl_sec) && lease.heartbeat_ttl_sec > 0
      ? lease.heartbeat_ttl_sec
      : CONTACT_TTL_SEC;
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + ttlSec * 1000).toISOString();
  const heartbeat = await env.DB.prepare(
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
    ).run();

  return { status: 200, body: heartbeat.meta.changes ? { ok: true, cancel: false, expires_at: expiresIso } : { ok: false, cancel: true, expires_at: null } };
}

export async function prefetchLearnInputs(
  env: Env,
  origin: string,
  identity: Identity,
  leaseId: string,
  nodeId: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (
    identity.profile.approval_status !== "approved" ||
    Boolean(identity.profile.verification_reason)
  ) {
    return { status: 403, body: { error: "forbidden" } };
  }
  const lease = await env.DB.prepare(
    `SELECT l.id, l.run_id, l.role, l.status, l.expires_at, l.model_round,
            n.status AS node_status, n.capabilities_json,
            (SELECT min_client_version FROM service_settings WHERE id = 1) AS minimum,
            (SELECT verification_mode FROM service_settings WHERE id = 1) AS verification_mode,
            COALESCE(l.task_kind, json_extract(l.payload_json, '$.kind')) AS kind,
            json_extract(l.payload_json, '$.epoch') AS lease_epoch
     FROM task_leases l
     JOIN worker_nodes n ON n.id = l.node_id AND n.user_id = l.user_id
     WHERE l.id = ? AND l.node_id = ? AND l.user_id = ?`,
  )
    .bind(leaseId, nodeId, identity.id)
    .first<{
      id: string;
      run_id: string;
      role: WorkerRole;
      status: string;
      expires_at: string;
      model_round: number | null;
      node_status: string;
      capabilities_json: string;
      minimum: number;
      verification_mode: VerificationMode;
      kind: string | null;
      lease_epoch: number | null;
    }>();

  if (!lease) {
    return { status: 404, body: { error: "lease_not_found" } };
  }
  if (!identity.allowedRoles.includes(lease.role)) {
    return { status: 403, body: { error: "forbidden" } };
  }
  if (lease.node_status === "quarantined") {
    return { status: 403, body: { error: "node_quarantined" } };
  }
  const capabilities = safeJsonParse(lease.capabilities_json);
  const clientVersion = Number.isSafeInteger(capabilities.client_version) ? Number(capabilities.client_version) : 0;
  const now = new Date();

  if (lease.role === "actor") {
    if (
      clientVersion < lease.minimum ||
      lease.status !== "leased" ||
      lease.expires_at <= now.toISOString() ||
      lease.kind !== "self_play_batch"
    ) {
      return { status: 200, body: { shards: [], verify_models: [], actor_model: null } };
    }
    const run = await env.DB.prepare(
      `SELECT r.id, r.status, r.epoch, r.current_round, r.target_rounds,
              r.latest_actor_model_key, r.latest_actor_model_sha256, r.latest_actor_model_size, r.latest_actor_is_delta,
              COALESCE(m.round, 0) AS published_round,
              b.object_key AS base_key, b.sha256 AS base_sha256, b.size_bytes AS base_size, b.round AS base_round
       FROM training_runs r LEFT JOIN uploads m ON m.id = r.latest_actor_model_key LEFT JOIN uploads b ON b.id = m.delta_base_key
       WHERE r.id = ?`,
    )
      .bind(lease.run_id)
      .first<{
        id: string;
        status: string;
        epoch: number;
        current_round: number;
        target_rounds: number;
        latest_actor_model_key: string | null;
        latest_actor_model_sha256: string | null;
        latest_actor_model_size: number | null;
        latest_actor_is_delta: number;
        published_round: number;
        base_key: string | null;
        base_sha256: string | null;
        base_size: number | null;
        base_round: number | null;
      }>();
    if (
      !run ||
      run.status !== "active" ||
      run.epoch !== lease.lease_epoch ||
      !run.latest_actor_model_key ||
      !run.latest_actor_model_sha256 ||
      !run.latest_actor_model_size ||
      run.published_round <= (lease.model_round ?? 0) ||
      (run.target_rounds > 0 && run.current_round >= run.target_rounds) ||
      (run.latest_actor_is_delta === 1 && clientVersion < DELTA_MIN_CLIENT_VERSION)
    ) {
      return { status: 200, body: { shards: [], verify_models: [], actor_model: null } };
    }
    const [modelUrl, baseUrl] = await Promise.all([
      issueBlobDownloadUrl(env, origin, run.latest_actor_model_key, now),
      run.latest_actor_is_delta === 1 && run.base_key
        ? issueBlobDownloadUrl(env, origin, run.base_key, now)
        : Promise.resolve(null),
    ]);
    return {
      status: 200,
      body: {
        shards: [],
        verify_models: [],
        actor_model: {
          round: run.published_round,
          url: modelUrl,
          sha256: run.latest_actor_model_sha256,
          size_bytes: run.latest_actor_model_size,
          filename: `model_r${run.published_round}.pt`,
          ...(baseUrl && run.base_sha256 && run.base_size
            ? {
                delta_base: {
                  url: baseUrl,
                  sha256: run.base_sha256,
                  size_bytes: run.base_size,
                  filename: `model_r${run.base_round ?? 0}.pt`,
                },
              }
            : {}),
        },
      },
    };
  }

  if (
    clientVersion < lease.minimum ||
    lease.status !== "leased" ||
    lease.expires_at <= now.toISOString() ||
    lease.role !== "learner" ||
    lease.kind !== "learn_round"
  ) {
    return { status: 200, body: { shards: [], verify_models: [] } };
  }

  const run = await env.DB.prepare(
    `SELECT id, status, epoch, current_round, target_rounds, max_model_lag_rounds
     FROM training_runs WHERE id = ?`,
  )
    .bind(lease.run_id)
    .first<{
      id: string;
      status: string;
      epoch: number;
      current_round: number;
      target_rounds: number;
      max_model_lag_rounds: number;
    }>();

  // 预领到的下一轮学习租约（model_round = current_round + 2）也能预取它之后那一轮的分片。
  const nextRound = (run?.current_round ?? 0) + 1;
  const leaseRound = lease.model_round ?? 0;
  if (
    !run ||
    run.status !== "active" ||
    run.epoch !== lease.lease_epoch ||
    (leaseRound !== nextRound && leaseRound !== nextRound + 1) ||
    (run.target_rounds > 0 && leaseRound >= run.target_rounds)
  ) {
    return { status: 200, body: { shards: [], verify_models: [] } };
  }

  const minModelRound = Math.max(0, leaseRound - run.max_model_lag_rounds);
  const withProducer = clientVersion >= PIPELINE_MIN_CLIENT_VERSION;
  const { results: pendingShards } = await pendingLearnShards(env.DB, run, minModelRound, now.toISOString(), withProducer,
    readableShardFormats(capabilities), 32);
  if (!pendingShards.length) {
    return { status: 200, body: { shards: [], verify_models: [] } };
  }

  const parsedRounds = pendingShards.map((sh) => JSON.parse(sh.model_rounds) as number[]);
  const { results: models } = await actorModels(env.DB, run.id, minModelRound, leaseRound, [...new Set(parsedRounds.flat())]);
  const url = (key: string) => issueBlobDownloadUrl(env, origin, key, now);
  const [shards, verifyModels] = await Promise.all([
    // verification 和学习租约同一规则，校验模式不变时两者一致；audit 只给免检分片标 deferred，不判断旁路抽检，所以可能和租约不同。
    // 客户端据此在预取时对免检分片做后台检查，领到租约后核对一致才沿用。
    Promise.all(pendingShards.map(async (sh) => {
      const exempt = isVerificationExempt(lease.verification_mode, sh.producer_role);
      return { ...shardInput(sh, await url(sh.object_key), exempt && withProducer, exempt), node_id: sh.node_id ?? "unknown_actor" };
    })),
    Promise.all(models.map(async (m) => modelInput(m, await url(m.object_key), m.base_object_key ? await url(m.base_object_key) : null))),
  ]);

  return { status: 200, body: { shards, verify_models: verifyModels } };
}

/** 这台机器上除了即将转入后台的上一轮之外，还有别的在途租约。 */
const BACKGROUND_BUSY_SQL = `SELECT 1 FROM task_leases WHERE node_id = ?1 AND status = 'leased' AND task_kind IS NOT 'import'
  AND id <> ?2 AND expires_at > ?3 LIMIT 1`;

/**
 * 学习预领下一轮（v14）。热会话上的 learn_round 训练快结束时预领下一轮：上一轮在后台上传、交单，
 * GPU 接着训下一轮。只在上下两轮都能传 delta 权重时预领；条件不满足就返回 lease: null，客户端照常走 /tasks/lease。
 * 同一份上一轮租约重复请求时，返回已经领到的那份。
 */
export async function leaseLookaheadLearn(
  env: Env, origin: string, identity: Identity, parentId: string,
  body: { node_id: string; accepted_rows?: unknown; planned_samples?: unknown },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const access = await eligibleNode(env, identity, body.node_id, ["learner"]);
  if ("denied" in access) return access.denied;
  const { node, capabilities } = access;
  const accepted = body.accepted_rows, planned = body.planned_samples;
  if (typeof accepted !== "number" || !Number.isSafeInteger(accepted) || accepted < 0 ||
      typeof planned !== "number" || !Number.isSafeInteger(planned) || planned < 0) {
    return { status: 400, body: { error: "invalid_lookahead_request" } };
  }
  const none = (reason: string) => ({ status: 200, body: { lease: null, retry_after_sec: 5, reason } });
  const clientVersion = Number.isSafeInteger(capabilities.client_version) ? Number(capabilities.client_version) : 0;
  const adminRoles = node.admin_roles_json ? safeJsonParse(node.admin_roles_json) : null;
  if (clientVersion < PIPELINE_MIN_CLIENT_VERSION || (Array.isArray(adminRoles) && !adminRoles.includes("learner"))) {
    return none("lookahead_unsupported");
  }
  const db = env.DB;
  const now = new Date();
  const nowIso = now.toISOString();
  const replay = async () => {
    const child = await db.prepare(
      `SELECT id, run_id, expires_at, leased_at, payload_json->'$.reply' AS reply FROM task_leases
       WHERE user_id = ?1 AND status = 'leased' AND expires_at > ?2 AND node_id = ?3 AND task_kind = 'learn_round'
         AND payload_json->>'$.predecessor_id' = ?4`,
    ).bind(identity.id, nowIso, node.id, parentId)
      .first<{ id: string; run_id: string; expires_at: string; leased_at: string; reply: string | null }>();
    return child?.reply
      ? { status: 200, body: await leasedTask(env, origin, child.id, child.run_id, child.expires_at, child.leased_at, JSON.parse(child.reply)) }
      : null;
  };
  const replayed = await replay();
  if (replayed) return replayed;

  const parent = await db.prepare(
    "SELECT id, run_id, status, expires_at, model_round, task_kind, payload_json FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?",
  ).bind(parentId, node.id, identity.id)
    .first<{ id: string; run_id: string; status: string; expires_at: string; model_round: number | null; task_kind: string | null; payload_json: string }>();
  if (!parent) return { status: 404, body: { error: "lease_not_found" } };
  if (parent.status !== "leased" || parent.expires_at <= nowIso || parent.task_kind !== "learn_round") return none("predecessor_not_active");
  const run = await db.prepare("SELECT * FROM training_runs WHERE id = ?").bind(parent.run_id).first<TrainingRunRow>();
  const cur = safeJsonParse(parent.payload_json) as {
    epoch?: number; session_id?: string | null; release_session?: boolean; delta_base?: unknown; predecessor_id?: string;
    samples_per_round?: number; shards?: { rows_count: number }[];
  };
  if (!run || run.status !== "active") return none("run_not_active");
  if (parent.model_round !== run.current_round + 1 || cur.epoch !== run.epoch || !cur.session_id ||
      cur.session_id !== run.session_id || run.session_node !== node.id) {
    return none("session_not_hot");
  }
  if (cur.release_session) return none("handover_round");
  // 整台机器（不分角色）最多一份前台、一份后台租约：上一轮进入后台交付后，这台机器上不能还有别的在途租约（比如收尾中的对弈）。
  // 写入时在 INSERT 里再原子复核一次。
  if (await db.prepare(BACKGROUND_BUSY_SQL).bind(node.id, parent.id, nowIso).first()) return none("background_busy");
  const targetRound = run.current_round + 2;
  if (run.target_rounds > 0 && targetRound >= run.target_rounds) return none("final_round");
  // 上一轮传完整权重会换锚点，下一轮手里的 delta 锚点就过期了；里程碑、存档轮和锚点轮本身也要传完整权重。
  const deltaBase = deltaBaseFor(run, targetRound, node.minimum, clientVersion);
  if (!cur.delta_base || !deltaBase || (run.milestone_interval > 0 && targetRound % run.milestone_interval === 0) ||
      await resumeTimerDue(db, run)) {
    return none("full_model_round");
  }
  // 训练额度按上一轮交单后的值算；上一轮和下一轮交单时，Hub 都按已提交的额度复核。
  const balance = run.sample_credit + accepted * run.reuse;
  const offeredRows = (cur.shards ?? []).reduce((n, s) => n + s.rows_count, 0);
  if (accepted > offeredRows || planned > Math.min(cur.samples_per_round ?? run.samples_per_round, balance)) {
    return { status: 400, body: { error: "invalid_lookahead_request" } };
  }
  const creditAfter = Math.min(run.samples_per_round, balance - planned);
  // 预领期间学习节点不再普通轮询：有待复核的评测（含切片评测）就让它回去领；有别的学习节点在线时，隔一轮回去重新规划交接。
  if (await db.prepare(
    `SELECT 1 FROM eval_results WHERE status = 'awaiting_verification' AND rejections < 3
     UNION ALL
     SELECT 1 FROM eval_slices s JOIN eval_results e ON e.id = s.evaluation_id
     WHERE e.status = 'running' AND s.status = 'awaiting_verification' AND s.rejections < 3
     LIMIT 1`,
  ).first()) {
    return none("verification_pending");
  }
  const chained = cur.predecessor_id ? await db.prepare("SELECT 1 FROM task_leases WHERE id = ? AND task_kind = 'learn_round'")
    .bind(cur.predecessor_id).first() : null;
  if (chained && await otherLearnerOnline(db, node.id, now.getTime())) return none("handover_check");

  // 下一轮开训时模型是 current_round + 1，太旧的分片先不选；不在这里隔离，那要等这一轮真的提交。
  const minModelRound = Math.max(0, run.current_round + 1 - run.max_model_lag_rounds);
  const { results: rows } = await pendingLearnShards(db, run, minModelRound, nowIso, true, readableShardFormats(capabilities));
  if (rows.reduce((n, s) => n + s.rows_count, 0) < neededRows(run.samples_per_round, run.reuse, creditAfter)) {
    return none("waiting_for_shards");
  }
  const files = new Set<string>();
  const reference = (key: string) => (files.add(key), key);
  const trusted = rows.filter(trustedShard);
  const auditable = node.verification_mode === "all" && trusted.length
    ? await auditDeferral(db, run, now.getTime(), PIPELINE_MIN_CLIENT_VERSION, trusted) : null;
  const { shards, offered, verifyModels } = await learnInputs(db, run.id, rows, minModelRound, run.current_round, reference, auditable, node.verification_mode, true);
  const overrides = safeJsonParse(run.config_overrides_json);
  const payload = {
    kind: "learn_round" as const,
    // 摘要按上一轮交单后的状态预估；训练额度以会话里上一轮实际剩下的为准（sample_credit_from_session）。
    run: { ...toRunSummary(run), current_round: run.current_round + 1, sample_credit: creditAfter, total_rows: run.total_rows + accepted },
    from_round: run.current_round + 1,
    target_round: targetRound,
    shards,
    verify_models: verifyModels,
    delta_base: deltaBase,
    session_id: run.session_id,
    upload_resume: false,
    ...(node.minimum >= DELTA_MIN_CLIENT_VERSION ? { chunked_resume: true } : {}),
    resume_download: null,
    is_milestone: false,
    config_overrides: overrides,
    sample_credit_from_session: true,
  };
  const leaseId = `lease_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const expiresIso = new Date(now.getTime() + LEARN_LEASE_TTL_SEC * 1000).toISOString();
  const stored = {
    kind: payload.kind, epoch: run.epoch, files: [...files], shards: offered, session_id: run.session_id,
    upload_resume: false, heartbeat_ttl_sec: LEARN_LEASE_TTL_SEC, is_milestone: false, config_overrides: overrides,
    samples_per_round: run.samples_per_round, reuse: run.reuse, delta_base: deltaBase, predecessor_id: parent.id, reply: payload,
  };
  // 写入当刻复核：上一轮仍是这台机器热会话上唯一在途的学习租约、锚点和训练参数没变、分片仍待吸收且不和上一轮重叠。
  const [inserted] = await db.batch<{ leased_at: string }>([
    db.prepare(
      `INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, model_round, milestone,
          payload_json, leased_at, heartbeat_at, expires_at, driver, task_kind, wait_reason, versions_json)
       SELECT ?1, r.id, n.id, p.user_id, 'learner', 'leased', ?4, NULL, ?5, strftime('%Y-%m-%dT%H:%M:%fZ','now'),
         strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?6, cur.driver, 'learn_round', n.wait_reason, ?7
       FROM training_runs r JOIN task_leases cur ON cur.run_id = r.id, worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id
       WHERE cur.id = ?2 AND r.id = ?3 AND n.id = ?8 AND cur.node_id = n.id AND n.current_lease_id IS cur.id
         AND cur.status = 'leased' AND cur.expires_at > ?9 AND cur.task_kind = 'learn_round'
         AND cur.model_round = r.current_round + 1 AND ?4 = r.current_round + 2
         AND r.epoch = json_extract(?5, '$.epoch') AND cur.payload_json->>'$.epoch' = r.epoch
         AND cur.payload_json->>'$.session_id' = r.session_id AND r.session_node = n.id
         AND COALESCE(cur.payload_json->>'$.release_session', 0) = 0 AND cur.payload_json->'$.delta_base' IS NOT NULL
         AND r.status = 'active' AND r.verification_pause_reason IS NULL
         AND (r.target_rounds = 0 OR ?4 < r.target_rounds) AND (r.milestone_interval = 0 OR ?4 % r.milestone_interval <> 0)
         AND r.latest_actor_anchor_sha256 IS json_extract(?5, '$.delta_base.sha256')
         AND r.samples_per_round = json_extract(?5, '$.samples_per_round') AND r.reuse = json_extract(?5, '$.reuse')
         AND json(r.config_overrides_json) = json(json_extract(?5, '$.config_overrides'))
         AND NOT EXISTS (SELECT 1 FROM task_leases l WHERE l.run_id = r.id AND l.role = 'learner' AND l.status = 'leased'
           AND l.task_kind = 'learn_round' AND l.id <> cur.id)
         AND NOT EXISTS (SELECT 1 FROM task_leases l WHERE l.node_id = n.id AND l.status = 'leased' AND l.task_kind IS NOT 'import'
           AND l.id <> cur.id AND l.expires_at > ?9)
         AND NOT EXISTS (SELECT 1 FROM json_each(?5, '$.shards') j LEFT JOIN selfplay_shards s ON s.id = j.value->>'$.shard_id'
           WHERE s.id IS NULL OR s.status <> 'pending' OR s.epoch <> r.epoch
             OR s.id IN (SELECT k.value->>'$.shard_id' FROM json_each(cur.payload_json, '$.shards') k))
         AND NOT EXISTS (SELECT 1 FROM json_each(?5, '$.files') f LEFT JOIN uploads u ON u.id = f.value
           WHERE u.id IS NULL OR u.status <> 'committed' OR u.deleting = 1)
         AND n.status <> 'quarantined' AND p.approval_status = 'approved' AND p.verification_reason IS NULL
         AND (p.role = 'admin' OR p.can_learn)
         AND (SELECT COUNT(*) FROM task_leases busy WHERE busy.user_id = p.user_id AND busy.status = 'leased') < ${MAX_ACTIVE_LEASES_PER_USER}
       RETURNING leased_at`,
    ).bind(leaseId, parent.id, run.id, targetRound, JSON.stringify(stored), expiresIso, JSON.stringify(versions(capabilities)), node.id, nowIso),
    db.prepare(
      `UPDATE worker_nodes SET current_lease_id = ?1, last_seen_at = CASE WHEN last_seen_at < ?2 THEN ?2 ELSE last_seen_at END
       WHERE id = ?3 AND EXISTS (SELECT 1 FROM task_leases WHERE id = ?1)`,
    ).bind(leaseId, nowIso, node.id),
  ]);
  const granted = inserted.results[0];
  if (!granted) return (await replay()) ?? none("lookahead_unavailable");
  return { status: 200, body: await leasedTask(env, origin, leaseId, run.id, expiresIso, granted.leased_at, payload) };
}

async function unavailableArtifact(db: D1Database, leaseId: string, error: Record<string, unknown>) {
  const status = await db.prepare("SELECT status FROM task_leases WHERE id = ?").bind(leaseId).first<string>("status");
  return status === "leased" ? { status: 400, body: error } : { status: 409, body: { error: `lease_not_active_${status}` } };
}

async function finishLease(db: D1Database, leaseId: string, now: string, effects: D1PreparedStatement[],
  response: Record<string, unknown>, timings: string | null, selfCheck: number | null, next?: LeaseRequest | null, error?: string,
  extraReceipt: Record<string, unknown> = {}) {
  // A retry may arrive after completion commits but before its requested next task is dispatched.
  const receipt = {
    ...extraReceipt,
    ...(next ? { next_request: { node_id: next.node_id, roles: next.roles, games: next.games,
      driver: next.driver, run_id: next.run_id, exclude_runs: next.exclude_runs, live_sessions: next.live_sessions,
      finalizing_lease_id: next.finalizing_lease_id, ...(next.departing === true ? { departing: true } : {}) } } : {}),
  };
  try {
    // 数据库在交单时检查租约，并在提交成功时登记对弈或评测的提交单位，见 docs/d1-triggers.md。
    await db.batch([
      db.prepare("UPDATE task_leases SET status = ?, payload_json=?, completed_at = ?, error_text = ?, timings_json=?,self_check_sec=? WHERE id = ?")
        .bind(error === undefined ? "completed" : "failed", JSON.stringify(receipt), now, error ?? null,timings,selfCheck, leaseId),
      // Older workers could leave multiple live leases. The task actually completed owns this handoff.
      ...(next ? [db.prepare("UPDATE worker_nodes SET current_lease_id=?1 WHERE id=?2 AND current_lease_id IS NOT ?1")
        .bind(leaseId, next.node_id)] : []),
      ...effects,
    ]);
  } catch (err) {
    const message = String(err);
    if (message.includes("lease_not_active")) {
      const state = await db.prepare("SELECT status FROM task_leases WHERE id = ?").bind(leaseId).first<string>("status");
      return { status: 409, body: { error: state === "leased" ? "lease_not_active" : `lease_not_active_${state}` } };
    }
    for (const conflict of ["shard_no_longer_pending", "artifact_registration_changed","import_not_available"]) {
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
  body: { node_id: string; report: Record<string, unknown>; timings?: unknown; next?: LeaseRequest | null },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const lease = await env.DB.prepare(
    `SELECT * FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, body.node_id, identity.id)
    .first<LeaseRef & { node_id: string; user_id: string; status: string; payload_json: string; expires_at: string; evaluation_id: number | null; eval_slice_id: string | null; probe_id: number | null; driver: string; leased_at: string; versions_json:string|null; wait_reason:string|null }>();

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
  const timings=cleanTimings(body.timings);
  const timingsJson=timings?JSON.stringify(timings):null;
  const telemetry:TaskTelemetry={node_id:lease.node_id,versions:JSON.parse(lease.versions_json??"{}"),wait_reason:lease.wait_reason,timings};
  const taskJson=JSON.stringify(telemetry);
  const selfCheck=typeof selfCheckSec==="number"?selfCheckSec:null;
  if (lease.expires_at <= nowIso) return { status: 409, body: { error: "lease_not_active" } };

  if(kind==="import_done" && payload.kind==="import") {
    if(!identity.keyId || identity.id!==run.created_by || !identity.allowedRoles.includes("learner")) return {status:403,body:{error:"import_owner_required"}};
    const expected={round:lease.model_round,arm:run.arm,seed:run.seed,samples_per_round:run.samples_per_round,
      config_overrides:safeJsonParse(run.config_overrides_json)};
    for(const [field,value] of Object.entries(expected)) if(!isDeepStrictEqual(rep[field],value)) {
      return {status:400,body:{error:"import_mismatch",field}};
    }
    const up=await checkUploads(env,lease,["actor_model","resume"]);
    if("error" in up)return unavailableArtifact(db,lease.id,up.error);
    const actor=up.files.get("actor_model")!,resume=up.files.get("resume")!;
    // finish_import_lease checks ownership and the paused destination in the publication transaction (docs/d1-triggers.md).
    return finishLease(db,lease.id,nowIso,[up.commit,db.prepare(`UPDATE training_runs SET latest_actor_model_key=?,latest_actor_model_sha256=?,
      latest_actor_model_size=?,latest_actor_is_delta=0,latest_actor_anchor_key=?,latest_actor_anchor_sha256=?,
      latest_actor_anchor_size=?,latest_actor_anchor_round=?,latest_resume_key=?,latest_resume_sha256=?,latest_resume_size=?,latest_resume_round=?,
      resume_requested_at=(SELECT created_at FROM round_metrics WHERE run_id=training_runs.id AND round=?),
      session_id=NULL,session_node=NULL,sample_credit=0,worker_driver='pytorch',updated_at=? WHERE id=?`).bind(
        actor.object_key,actor.sha256,actor.size_bytes,actor.object_key,actor.sha256,actor.size_bytes,lease.model_round,
        resume.object_key,resume.sha256,resume.size_bytes,lease.model_round,lease.model_round,nowIso,run.id),
      auditStatement(db,identity,"run.import.complete","training_run",run.id,{round:lease.model_round})],{ok:true},timingsJson,selfCheck,body.next);
  }

  if (kind === "self_play_done" && lease.role === "actor") {
    if (!Number.isSafeInteger(rep.epoch) || Number(rep.epoch) < 0) return { status: 400, body: { error: "invalid_shard_epoch" } };
    const rounds = rep.model_rounds;
    if (!Array.isArray(rounds) || !rounds.every((r, i) => Number.isSafeInteger(r) && r >= 0 && (i === 0 || rounds[i - 1] < r))) {
      return { status: 400, body: { error: "invalid_model_rounds" } };
    }
    const up = await checkUploads(env, lease, ["shard"]);
    if ("error" in up) return unavailableArtifact(db, lease.id, up.error);
    const shard = up.files.get("shard")!;
    const modelRound = lease.model_round ?? 0;
    const evalsSpent = Math.max(0, Math.floor(Number(rep.evals_spent ?? 0)));
    const gamesCount = Math.max(0, Math.floor(Number(rep.games_count ?? 0)));
    const rowsCount = rep.rows_count;
    if (typeof rowsCount !== "number" || !Number.isSafeInteger(rowsCount) || rowsCount < 0) {
      return { status: 400, body: { error: "invalid_rows_count" } };
    }
    // 分片格式（meta_json.schema_version）由对弈机上报，旧客户端不报即旧格式；学习和抽检只派给声明能读它的节点。
    const shardFormat = rep.shard_format ?? LEGACY_SHARD_FORMAT;
    if (typeof shardFormat !== "number" || !Number.isSafeInteger(shardFormat) || shardFormat <= 0) {
      return { status: 400, body: { error: "invalid_shard_format" } };
    }
    const wallSec = Math.max(0, Number(rep.wall_sec ?? 0));
    const isStale = rep.epoch !== payload.epoch || rep.epoch !== run.epoch || modelRound < run.current_round - run.max_model_lag_rounds;
    const shardId = lease.id;
    const rawLeaseOv = payload.config_overrides ?? payload.reply?.config_overrides;
    const leaseOverrides = rawLeaseOv !== undefined ? JSON.stringify(rawLeaseOv) : null;

    // old_epoch_shard 在分片入库时再核对批次，覆盖与回退并发的交单，见 docs/d1-triggers.md。
    const completion = await finishLease(db, lease.id, nowIso, [
      env.DB.prepare(
        `INSERT INTO selfplay_shards (
           id, run_id, node_id, user_id, target_evals, model_round, object_key,
           sha256, size_bytes, evals_spent, games_count, rows_count, signature_json,
           status, quarantine_reason, created_at, model_rounds, epoch, producer_epoch, settled_at, verdict, reason_code, telemetry_json, config_overrides_json,
           shard_format
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        shardId,
        run.id,
        lease.node_id,
        identity.id,
        payload.target_evals,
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
        nowIso, JSON.stringify(rounds), Number(rep.epoch), payload.epoch, isStale ? nowIso : null, isStale ? "rejected" : null, isStale ? "stale" : null, taskJson, leaseOverrides,
        shardFormat,
      ),
      up.commit,

      db.prepare("UPDATE user_profiles SET gpu_seconds = gpu_seconds + ?, updated_at = ? WHERE user_id = ?")
        .bind(wallSec, nowIso, identity.id),
    ], { ok: true },timingsJson,selfCheck,body.next);
    if (completion.status !== 200) return completion;
    const state = await db.prepare("SELECT status FROM selfplay_shards WHERE id = ?").bind(shardId).first<string>("status");
    return { status: 200, body: { ok: true, quarantined_shards: state === "quarantined" ? [shardId] : [] } };
  }

  if ((kind === "eval_done" && payload.kind === "eval_milestone") ||
      (kind === "verify_eval_done" && payload.kind === "verify_eval")) {
    const verify = kind === "verify_eval_done";
    const milestone = lease.milestone!;
    if (rep.milestone !== milestone || typeof rep.wall_sec !== "number" || !Number.isFinite(rep.wall_sec) || rep.wall_sec < 0 ||
        (verify && (!["accepted", "rejected"].includes(String(rep.outcome)) || !validReason(rep.reason) ||
          !validEvidence(rep.outcome, rep.reason_code, rep.log_e, true)))) {
      return { status: 400, body: { error: "invalid_evaluation_result" } };
    }
    const engine = GAME_CATALOG.find((g) => g.game_id === run.game)?.external_engine;
    const external = run.arm !== SMOKE_ARM && Boolean(engine);
    const evalId = lease.evaluation_id!;
    if (lease.eval_slice_id) {
      const sliceId = lease.eval_slice_id;
      const submission = await db.prepare(
        `SELECT u.id, u.kind, u.object_key, u.sha256, u.size_bytes,
                s.id AS slice_id, s.slice_index, s.opponent_milestone, s.opponent_sha256, s.opponent_key, s.pairs,
                s.node_id, s.user_id, e.attempt, e.checkpoint_key, e.checkpoint_sha256, e.checkpoint_size,
                p.role AS evaluator_role,
                (SELECT verification_mode FROM service_settings WHERE id = 1) AS verification_mode
         FROM eval_slices s
         JOIN eval_results e ON e.id = s.evaluation_id
         JOIN uploads u ON u.run_id = e.run_id AND u.kind = 'report' AND
           ((?1 AND s.status = 'verifying' AND s.report_key = u.id AND u.status = 'committed') OR
            (NOT ?1 AND s.status = 'running' AND u.lease_id = ?2 AND u.status = 'issued'))
         LEFT JOIN user_profiles p ON p.user_id = s.user_id
         WHERE s.id = ?3 AND e.id = ?4 AND e.status = 'running'`,
      ).bind(Number(verify), lease.id, sliceId, evalId).first<UploadRow & {
        slice_id: string;
        slice_index: number;
        opponent_milestone: number;
        opponent_sha256: string;
        opponent_key: string;
        pairs: number;
        node_id: string;
        user_id: string;
        attempt: number;
        checkpoint_key: string | null;
        checkpoint_sha256: string | null;
        checkpoint_size: number | null;
        evaluator_role: string | null;
        verification_mode: VerificationMode;
      }>();
      if (!submission) return unavailableArtifact(db, lease.id, { error: "missing_artifact", kind: "report" });
      let invalid: string | null = null;
      let code = "corrupt";
      let measured: number | null = null;
      let sliceCompleted = false;
      const stmts = [db.prepare(
        "UPDATE user_profiles SET gpu_seconds = gpu_seconds + ?, updated_at = ? WHERE user_id = ?",
      ).bind(rep.wall_sec, nowIso, identity.id)];
      const reportHead = !verify ? await env.ARTIFACT_BUCKET.head(submission.object_key) : null;
      if (!verify) {
        stmts.push(
          db.prepare("UPDATE uploads SET status='committed', stored_bytes=?, observed_at=? WHERE id=?")
            .bind(reportHead?.size ?? null, nowIso, submission.id),
          db.prepare("UPDATE eval_slices SET report_key = ?, wall_sec = ?, eval_telemetry = ?, verify_telemetry = NULL WHERE id = ?")
            .bind(submission.object_key, rep.wall_sec, taskJson, sliceId),
        );
      }
      const skipEvalVerify = !verify && isVerificationExempt(submission.verification_mode, identity.profile.role);
      if (!verify && (!reportHead || reportHead.size !== submission.size_bytes)) {
        invalid = "评测报告缺失或大小不符";
      } else if (external && !verify && !skipEvalVerify) {
        stmts.push(db.prepare("UPDATE eval_slices SET status = 'awaiting_verification' WHERE id = ?").bind(sliceId));
      } else if (verify && (payload.report_download.sha256 !== submission.sha256 || payload.report_download.size_bytes !== submission.size_bytes)) {
        invalid = "评测报告与校验任务的指纹不符";
      } else if (verify && rep.outcome === "rejected") {
        code = String(rep.reason_code);
        measured = rep.log_e as number | null;
        invalid = (rep.reason as string | null) || "评测校验未通过";
      } else {
        const singleOpponent: EvalOpponent = {
          milestone: submission.opponent_milestone,
          sha256: submission.opponent_sha256,
          object_key: submission.opponent_key,
          pairs: submission.pairs,
        };
        const result = await readEvalReport(env, submission, run.game, milestone, external, [singleOpponent]);
        if (result.error) {
          invalid = result.error;
        } else if (
          result.played !== 0 ||
          result.matches.length !== 1 ||
          !Array.isArray(result.summary.internal_rows) ||
          result.summary.internal_rows.length !== 1
        ) {
          invalid = "切片评测报告应为纯内战单对手";
        } else {
          sliceCompleted = true;
          if (verify) {
            stmts.push(...assessEvidence(db, submission.node_id, run.id, `第 ${milestone} 轮评测`, null, rep.log_e as number | null));
          }
          const cache: SliceResultCache = {
            internal_row: result.summary.internal_rows[0] as Record<string, unknown>,
            match: result.matches[0],
            samples: result.samples as Record<string, unknown>[],
            total_games: result.totalGames,
          };
          stmts.push(
            db.prepare(
              `UPDATE eval_slices
               SET rejections = 0, rejection_reason = NULL, last_rejected_node = NULL,
                   status = 'completed', result_json = ?, completed_at = ?,
                   verify_telemetry = CASE WHEN ? THEN ? ELSE verify_telemetry END
               WHERE id = ?`,
            ).bind(JSON.stringify(cache), nowIso, Number(verify), taskJson, sliceId),
            db.prepare(
              "UPDATE user_profiles SET eval_matches_contributed = eval_matches_contributed + ? WHERE user_id = ?",
            ).bind(result.totalGames, submission.user_id),
          );
        }
      }
      if (invalid) {
        stmts.push(
          ...assessEvidence(db, submission.node_id, run.id, `第 ${milestone} 轮评测：${invalid}`, code, measured),
          db.prepare("UPDATE uploads SET status = 'issued' WHERE id = ?").bind(submission.id),
          db.prepare(
            `UPDATE eval_slices
             SET status = 'pending', report_key = NULL, node_id = NULL, user_id = NULL,
                 wall_sec = 0, result_json = NULL, rejections = rejections + 1,
                 last_rejected_node = ?, rejection_reason = ?,
                 verify_telemetry = CASE WHEN ? THEN ? ELSE verify_telemetry END
             WHERE id = ?`,
          ).bind(submission.node_id, invalid, Number(verify), taskJson, sliceId),
        );
      }
      const finished = await finishLease(
        db,
        lease.id,
        nowIso,
        stmts,
        { ok: true, quarantined_shards: [] },
        timingsJson,
        selfCheck,
        body.next,
      );
      if (finished.status === 200 && sliceCompleted) {
        await tryFinalizeSlicedEvaluation(db, evalId, run, nowIso);
      }
      return finished;
    }

    const submission = await db.prepare(
      `SELECT u.id, u.kind, u.object_key, u.sha256, u.size_bytes, e.node_id, e.user_id, e.attempt, e.opponents_json,
              e.checkpoint_key, e.checkpoint_sha256, e.checkpoint_size,
              p.role AS evaluator_role,
              (SELECT verification_mode FROM service_settings WHERE id = 1) AS verification_mode
       FROM eval_results e JOIN uploads u
       ON u.run_id = e.run_id AND u.kind = 'report' AND
        ((?1 AND e.status = 'verifying' AND e.report_key = u.id AND u.status = 'committed') OR
         (NOT ?1 AND e.status = 'running' AND u.lease_id = ?2 AND u.status = 'issued'))
       LEFT JOIN user_profiles p ON p.user_id = e.user_id
       WHERE e.id = ?3`,
    ).bind(Number(verify), lease.id, evalId).first<UploadRow & { node_id: string; user_id: string; attempt: number; opponents_json: string; checkpoint_key: string | null; checkpoint_sha256: string | null; checkpoint_size: number | null; evaluator_role: string | null; verification_mode: VerificationMode }>();
    if (!submission) return unavailableArtifact(db, lease.id, { error: "missing_artifact", kind: "report" });
    let invalid: string | null = null;
    let code = "corrupt";
    let measured: number | null = null;
    const stmts = [db.prepare(
      "UPDATE user_profiles SET gpu_seconds = gpu_seconds + ?, updated_at = ? WHERE user_id = ?",
    ).bind(rep.wall_sec, nowIso, identity.id)];
    const reportHead = !verify ? await env.ARTIFACT_BUCKET.head(submission.object_key) : null;
    if (!verify) {
      // 评测报告也受 commit_current_upload 的版本检查保护，见 docs/d1-triggers.md。
      stmts.push(db.prepare("UPDATE uploads SET status='committed', stored_bytes=?, observed_at=? WHERE id=?").bind(reportHead?.size??null,nowIso,submission.id),
        db.prepare("UPDATE eval_results SET report_key = ?, wall_sec = ?,eval_telemetry=?,verify_telemetry=NULL WHERE id = ?")
          .bind(submission.object_key, rep.wall_sec,taskJson, evalId));
    }
    const skipEvalVerify = !verify && isVerificationExempt(submission.verification_mode, identity.profile.role);
    if (!verify && (!reportHead || reportHead.size !== submission.size_bytes)) {
      invalid = "评测报告缺失或大小不符";
    } else if (external && !verify && !skipEvalVerify) {
      stmts.push(db.prepare("UPDATE eval_results SET status = 'awaiting_verification' WHERE id = ?")
        .bind(evalId));
    } else if (verify && (payload.report_download.sha256 !== submission.sha256 || payload.report_download.size_bytes !== submission.size_bytes)) {
      invalid = "评测报告与校验任务的指纹不符";
    } else if (verify && rep.outcome === "rejected") {
      code = String(rep.reason_code);
      measured = rep.log_e as number | null;
      invalid = (rep.reason as string | null) || "评测校验未通过";
    } else {
      const result = await readEvalReport(env, submission, run.game, milestone, external, JSON.parse(submission.opponents_json));
      if (result.error) invalid = result.error;
      else {
        const score = fixedScore(result.matches);
        if (verify) stmts.push(...assessEvidence(db, submission.node_id, run.id, `第 ${milestone} 轮评测`, null, rep.log_e as number | null));
        stmts.push(db.prepare(
          `UPDATE eval_results SET rejections = 0, rejection_reason = NULL, last_rejected_node = NULL, status = ?, fixed_score=?, elo_estimate = ?, win_rate = ?, games_played = ?,
             summary_json = ?, sample_games_json = ?, matches_json = ?, completed_at = ?,verify_telemetry=CASE WHEN ? THEN ? ELSE verify_telemetry END
           WHERE id = ?`,
        ).bind(submission.attempt === 1 ? "completed" : "reviewed", score, result.elo, result.rate, result.played, JSON.stringify(result.summary), JSON.stringify(result.samples),
          JSON.stringify(result.matches), nowIso,Number(verify),taskJson,evalId), db.prepare(
          "UPDATE user_profiles SET eval_matches_contributed = eval_matches_contributed + ? WHERE user_id = ?",
        ).bind(result.totalGames, submission.user_id));
        if (submission.attempt === 2) {
          const original = await db.prepare(
            "SELECT id, matches_json FROM eval_results WHERE run_id = ? AND milestone = ? AND attempt = 1",
          ).bind(run.id, milestone).first<{ id: number; matches_json: string }>();
          const test = compareEvaluations(JSON.parse(original!.matches_json), result.matches);
          stmts.push(db.prepare("UPDATE eval_results SET status = ?, repeat_p = ? WHERE id = ?")
            .bind(test && test.p < 0.001 ? "disputed" : "completed", test?.p ?? null, original!.id));
        } else if (verify && engine && result.played > 0 && score !== null && !isVerificationExempt(submission.verification_mode, submission.evaluator_role)) {
          const prob = await db.prepare("SELECT spot_check_prob FROM service_settings WHERE id = 1").first<number>("spot_check_prob");
          if (Math.random() < prob!) stmts.push(scheduleRepeat(db, evalId, engine, run.game, nowIso));
        }
        // idea-0044 Gate 1 (longitudinal saturation): shared helper with sliced evaluation finalization.
        if (submission.attempt === 1) {
          const probeStmt = await maybeBudgetProbeStatement(
            db,
            run,
            milestone,
            submission.checkpoint_key,
            submission.checkpoint_sha256,
            submission.checkpoint_size,
            result.matches,
            nowIso,
          );
          if (probeStmt) stmts.push(probeStmt);
        }
      }
    }
    if (invalid) {
      stmts.push(...assessEvidence(db, submission.node_id, run.id, `第 ${milestone} 轮评测：${invalid}`, code, measured),
        db.prepare("UPDATE uploads SET status = 'issued' WHERE id = ?").bind(submission.id),
        db.prepare(
          `UPDATE eval_results SET status = 'pending', report_key = NULL, node_id = NULL, user_id = NULL,
             wall_sec = 0, rejections = rejections + 1, last_rejected_node = ?, rejection_reason = ?,verify_telemetry=CASE WHEN ? THEN ? ELSE verify_telemetry END WHERE id = ?`,
        ).bind(submission.node_id, invalid,Number(verify),taskJson,evalId));
    }
    return finishLease(db, lease.id, nowIso, stmts, { ok: true, quarantined_shards: [] },timingsJson,selfCheck,body.next);
  }

  if (kind === "budget_probe_done" && payload.kind === "eval_budget_probe") {
    const probeId = lease.probe_id;
    const fromEvals = Number(payload.from_evals);
    const toEvals = Number(payload.to_evals);
    const expectedPairs = Number(payload.pairs);
    const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    if (
      probeId == null ||
      !isNum(rep.games) || !isNum(rep.pairs) || !isNum(rep.wins) || !isNum(rep.draws) || !isNum(rep.losses) ||
      !isNum(rep.score) || !isNum(rep.wilson_lcb95) || !isNum(rep.wall_sec) ||
      (rep.paired_se !== null && rep.paired_se !== undefined && !isNum(rep.paired_se)) ||
      (rep.paired_lcb95 !== null && rep.paired_lcb95 !== undefined && !isNum(rep.paired_lcb95))
    ) {
      return { status: 400, body: { error: "invalid_budget_probe_result" } };
    }
    const { games, pairs, wins, draws, losses, wilson_lcb95: wilsonLcb95, wall_sec: wallSec } = rep;
    const pairedSe = rep.paired_se == null ? null : rep.paired_se;
    const pairedLcb95 = rep.paired_lcb95 == null ? null : rep.paired_lcb95;
    const expectedScore = games > 0 ? (wins + 0.5 * draws) / games : NaN;
    const expectedWilson = wilsonOneSidedLcb95(expectedScore * games, games);
    const expectedPairedLcb = pairedSe !== null ? expectedScore - Z95_ONE_SIDED * pairedSe : null;
    if (
      !Number.isSafeInteger(pairs) || pairs < 1 || pairs !== expectedPairs ||
      !Number.isSafeInteger(games) || games !== 2 * pairs ||
      !Number.isSafeInteger(wins) || !Number.isSafeInteger(draws) || !Number.isSafeInteger(losses) ||
      wins < 0 || draws < 0 || losses < 0 || wins + draws + losses !== games ||
      Math.abs(rep.score - expectedScore) > 1e-4 ||
      (pairs >= 2 && (pairedSe === null || pairedLcb95 === null)) ||
      (pairedSe !== null && (pairedSe < 0 || pairedSe > 0.5 + 1e-6)) ||
      (pairedLcb95 !== null && (
        pairedLcb95 < -1 ||
        pairedLcb95 > expectedScore + 1e-4 ||
        (expectedPairedLcb !== null && Math.abs(pairedLcb95 - expectedPairedLcb) > 2e-3)
      )) ||
      Math.abs(wilsonLcb95 - expectedWilson) > 5e-3 ||
      wallSec < 0
    ) {
      return { status: 400, body: { error: "invalid_budget_probe_result" } };
    }
    const score = expectedScore;
    const authoritativePairedLcb = expectedPairedLcb ?? pairedLcb95;
    const epochMatches = Number(payload.epoch) === run.epoch;
    const currM = effectiveEvalsFull(run.config_overrides_json);
    const maxEvals = run.auto_budget_max_evals ?? DEFAULT_MAX_EVALS;
    const probeMilestone = Number(lease.milestone ?? payload.milestone ?? 0);
    const eraFresh = probeMilestone > Number(run.budget_changed_round ?? 0);
    const wantsPromote =
      epochMatches &&
      eraFresh &&
      run.status === "active" &&
      Number(run.auto_scale_budget ?? 0) === 1 &&
      currM === fromEvals &&
      toEvals <= maxEvals &&
      shouldPromoteHorizontal(pairs, authoritativePairedLcb);

    const nonPromoteReason = !epochMatches
      ? "rolled_back"
      : !eraFresh || currM !== fromEvals || toEvals > maxEvals
        ? "budget_already_changed"
        : "no_elasticity_gain";

    // Run lease completion, probe update, budget escalation, audit log, and public
    // notice inside finishLease's single atomic D1 batch so duplicate completions
    // abort cleanly on lease_not_active and never leave orphan budget changes.
    // Note: budget_probes is updated to 'completed' BEFORE training_runs so the
    // rescale_actor_rows_on_budget_change trigger only retires OTHER pending/running probes.
    const stmts: D1PreparedStatement[] = [
      db.prepare("UPDATE user_profiles SET gpu_seconds = gpu_seconds + ?, eval_matches_contributed = eval_matches_contributed + ?, updated_at = ? WHERE user_id = ?")
        .bind(wallSec, games, nowIso, identity.id),
      db.prepare(
        `UPDATE budget_probes
         SET status = 'completed', games = ?1, wins = ?2, draws = ?3, losses = ?4,
             score = ?5, paired_se = ?6, paired_lcb95 = ?7, wilson_lcb95 = ?8,
             promoted = 0, wall_sec = ?9, reason = ?10, completed_at = ?11
         WHERE id = ?12 AND status = 'running'`,
      ).bind(games, wins, draws, losses, score, pairedSe, authoritativePairedLcb, wilsonLcb95, wallSec, nonPromoteReason, nowIso, probeId),
    ];
    if (wantsPromote) {
      const patchJson = JSON.stringify({ n_evals_full: toEvals });
      const currFast = effectiveEvalsFast(run.config_overrides_json);
      const scale = budgetRowsScaleFactor(fromEvals, toEvals, DEFAULT_FULL_SEARCH_PROB, currFast, currFast);
      const pct = (score * 100).toFixed(1);
      const lcbPct = ((authoritativePairedLcb ?? 0) * 100).toFixed(1);
      stmts.push(
        db.prepare(
          `UPDATE training_runs
           SET config_overrides_json = json_patch(config_overrides_json, ?1),
               budget_changed_round = current_round,
               resume_requested_at = '1970-01-01T00:00:00.000Z',
               config_patched_at = ?2,
               updated_at = ?2
           WHERE id = ?3 AND status = 'active' AND auto_scale_budget = 1 AND epoch = ?4
             AND COALESCE(json_extract(config_overrides_json, '$.n_evals_full'), 32) = ?5
             AND COALESCE(auto_budget_max_evals, 257) >= ?6
             AND budget_changed_round < ?7`,
        ).bind(patchJson, nowIso, run.id, run.epoch, fromEvals, toEvals, probeMilestone),
        auditStatement(
          db,
          identity,
          "system.budget.escalate",
          "training_run",
          run.id,
          {
            probe_id: probeId, milestone: probeMilestone, from_evals: fromEvals, to_evals: toEvals,
            games, wins, draws, losses, score, paired_lcb95: authoritativePairedLcb, scale,
          },
          true,
        ),
        db.prepare(
          `UPDATE budget_probes
           SET promoted = 1, reason = 'elasticity_confirmed'
           WHERE id = ?1 AND EXISTS (
             SELECT 1 FROM training_runs
             WHERE id = ?2 AND epoch = ?3
               AND COALESCE(json_extract(config_overrides_json, '$.n_evals_full'), 32) = ?4
           )`,
        ).bind(probeId, run.id, run.epoch, toEvals),
        db.prepare(
          `INSERT INTO run_notices (run_id, kind, round, body, author_user_id, occurred_at, created_at)
           SELECT ?1, 'hyperparam', current_round, ?2, NULL, ?3, ?3
           FROM training_runs
           WHERE id = ?1 AND epoch = ?4
             AND COALESCE(json_extract(config_overrides_json, '$.n_evals_full'), 32) = ?5`,
        ).bind(
          run.id,
          `自动涨搜门禁触发：第 ${probeMilestone} 轮同权重横向探针 M=${toEvals} 对 M=${fromEvals} 取得 ${wins}胜${draws}和${losses}负（得分率 ${pct}%，95% 配对置信下界 ${lcbPct}% > 50%），自对弈每步评估预算已自动由 ${fromEvals} 升档至 ${toEvals}。`,
          nowIso,
          run.epoch,
          toEvals,
        ),
      );
    }
    const res = await finishLease(db, lease.id, nowIso, stmts, { ok: true, promoted: false, to_evals: fromEvals }, timingsJson, selfCheck, body.next);
    if (res.status === 200 && wantsPromote) {
      const doneProbe = await db.prepare("SELECT promoted FROM budget_probes WHERE id = ?").bind(probeId).first<{ promoted: number }>();
      const didPromote = Number(doneProbe?.promoted ?? 0) === 1;
      res.body = { ok: true, promoted: didPromote, to_evals: didPromote ? toEvals : fromEvals };
    }
    return res;
  }

  if (kind === "verify_shards_done" && payload.kind === "verify_shards") {
    const offered: OfferedShard[] = payload.shards;
    const rules = GAME_CATALOG.find((g) => g.game_id === run.game)!.rule_variants;
    const verdicts = shardVerdicts(rep.shard_verdicts, offered, rules.length > 1 ? rules : ["standard"]);
    if (rep.epoch !== payload.epoch || typeof rep.wall_sec !== "number" || !Number.isFinite(rep.wall_sec) || rep.wall_sec < 0 ||
        !verdicts || verdicts.some((v) => v.outcome === "deferred")) {
      return { status: 400, body: { error: "invalid_shard_verdicts" } };
    }
    const pending = await db.prepare(
      `SELECT id FROM selfplay_shards WHERE id IN (SELECT value FROM json_each(?)) AND status = 'consumed' AND audit_status = 'pending'`,
    ).bind(JSON.stringify(offered.map((s) => s.shard_id))).all<{ id: string }>();
    const stillPending = new Set(pending.results.map((r) => r.id));
    return finishLease(db, lease.id, nowIso, [
      db.prepare("UPDATE user_profiles SET gpu_seconds = gpu_seconds + ?, updated_at = ? WHERE user_id = ?").bind(rep.wall_sec, nowIso, identity.id),
      ...settleAudit(db, run.id, verdicts, offered, stillPending),
    ], { ok: true, quarantined_shards: verdicts.filter((v) => v.outcome === "rejected" && stillPending.has(v.shard_id)).map((v) => v.shard_id) },
    timingsJson, selfCheck, body.next);
  }

  if (kind === "learn_done" && payload.kind === "learn_round") {
    const newRound = lease.model_round!;
    // 预领的下一轮要等上一轮先交单成功。前驱是后台收尾的对弈租约时只用于计时去重，不必等。
    if (payload.predecessor_id && await db.prepare(
      "SELECT 1 FROM task_leases WHERE id = ? AND task_kind = 'learn_round' AND status <> 'completed'",
    ).bind(payload.predecessor_id).first()) {
      return { status: 409, body: { error: "predecessor_not_completed" } };
    }
    if (run.current_round !== newRound - 1) {
      return { status: 409, body: { error: "round_already_advanced", current_round: run.current_round } };
    }
    // 每条训练线最多一轮“已提交、未发布”：上一轮的权重必须已发布（docs/learner-pipeline.md）。
    if (await publishedRound(db, run.latest_actor_model_key) !== run.current_round) {
      return { status: 409, body: { error: "previous_round_unpublished" } };
    }
    // 延后发布：本轮先提交，权重在后台上传后由 /publish 发布。只在本会话还会继续训练时延后，
    // 会话就此结束的轮次（最后一轮、交接轮）照常同步交付。
    const deferred = rep.actor_model === "deferred";
    if (deferred && (run.status !== "active" || payload.release_session || (run.target_rounds > 0 && newRound >= run.target_rounds))) {
      return { status: 400, body: { error: "deferral_not_allowed" } };
    }
    // checkUploads checks every 'issued' upload for this lease: sync clients have both actor_model and resume,
    // while async clients only have actor_model here and upload/commit resume after completion.
    // 延后发布时只认已登记的 actor_model 记录，不查 R2、不提交。
    const declared = deferred ? await db.prepare(
      "SELECT id, kind, object_key, sha256, size_bytes, delta_base_key FROM uploads WHERE lease_id = ? AND kind = 'actor_model' AND status = 'issued'",
    ).bind(lease.id).first<UploadRow>() : null;
    const up = deferred
      ? declared ? { files: new Map([["actor_model", declared]]), commit: null } : { error: { error: "missing_artifact", kind: "actor_model" } }
      : await checkUploads(env, lease, ["actor_model"]);
    if ("error" in up) return unavailableArtifact(db, lease.id, up.error);
    const actorArt = up.files.get("actor_model")!;
    const isDeltaModel = Boolean(actorArt.delta_base_key);
    if (isDeltaModel && actorArt.delta_base_key !== run.latest_actor_anchor_key) {
      return { status: 409, body: { error: "delta_base_unavailable" } };
    }
    const nextAnchorKey = isDeltaModel ? run.latest_actor_anchor_key : actorArt.object_key;
    const nextAnchorSha = isDeltaModel ? run.latest_actor_anchor_sha256 : actorArt.sha256;
    const nextAnchorSize = isDeltaModel ? run.latest_actor_anchor_size : actorArt.size_bytes;
    const nextAnchorRound = isDeltaModel ? run.latest_actor_anchor_round : newRound;
    const resumeArt = payload.upload_resume ? up.files.get("resume") : undefined;
    const syncChunks = resumeArt && rep.replay_chunks !== undefined
      ? await resolveReplayChunks(env, lease, rep.replay_chunks)
      : { keys: [] as string[], newlyIssuedIds: [] as string[] };
    if ("error" in syncChunks) return unavailableArtifact(db, lease.id, syncChunks.error);
    const sessionId = rep.session_id;
    if (typeof sessionId !== "string" || !sessionId.length || (payload.session_id !== null && payload.session_id !== sessionId)) {
      return { status: 400, body: { error: "invalid_session_id" } };
    }

    const evalsAdded = Math.max(0, Math.floor(Number(rep.evals_added ?? 0)));
    const gamesAdded = Math.max(0, Math.floor(Number(rep.games_added ?? 0)));
    const rowsAdded = rep.rows_added;
    const samplesTrained = rep.samples_trained;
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

    const offeredRows = offered.reduce((sum, shard, i) => sum + (verdicts[i].outcome === "ingested" ? shard.rows_count : 0), 0);
    if (typeof rowsAdded !== "number" || !Number.isSafeInteger(rowsAdded) || rowsAdded < 0 || rowsAdded > offeredRows ||
        typeof samplesTrained !== "number" || !Number.isSafeInteger(samplesTrained) || samplesTrained < 0) {
      return { status: 400, body: { error: "invalid_training_counts" } };
    }
    const leasedSamples = payload.samples_per_round ?? payload.run?.samples_per_round ?? payload.reply?.run?.samples_per_round ?? run.samples_per_round;
    const leasedReuse = payload.reuse ?? payload.run?.reuse ?? payload.reply?.run?.reuse ?? run.reuse;
    const leasedBalance = run.sample_credit + rowsAdded * leasedReuse;
    if (samplesTrained > Math.min(leasedSamples, leasedBalance)) return { status: 400, body: { error: "training_credit_exceeded" } };
    // 已经预领的下一轮按它领取时的每轮样本数训练（sample_credit_from_session），结转额度不能低于这份承诺；
    // 没有预领时按当前配置截断，在线调低的上限从下一次正常领取起生效。
    const successor = await db.prepare(
      `SELECT COUNT(*) AS n, MAX(payload_json->>'$.samples_per_round') AS samples FROM task_leases
       WHERE run_id = ?1 AND status = 'leased' AND task_kind = 'learn_round' AND payload_json->>'$.predecessor_id' = ?2`,
    ).bind(run.id, lease.id).first<{ n: number; samples: number | null }>();
    const credit = Math.min(Math.max(run.samples_per_round, successor?.samples ?? 0), leasedBalance - samplesTrained);

    const newTotalEvals = run.total_evals + evalsAdded;
    const newTotalGames = run.total_games + gamesAdded;
    const newTotalRows = run.total_rows + rowsAdded;
    const newTotalFlops = run.total_flops + flopsAdded;
    const nextRunStatus = run.target_rounds > 0 && newRound >= run.target_rounds ? "completed" : run.status;

    const observations = await db.prepare(`SELECT id,credited,audit_status,node_id,rows_count,model_round,telemetry_json FROM selfplay_shards
      WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(offered.map(s=>s.shard_id)))
      .all<{id:string;credited:number;audit_status:string|null;node_id:string;rows_count:number;model_round:number;telemetry_json:string|null}>();
    const byId = new Map(observations.results.map(s=>[s.id,s]));
    const actors = summarizeActors(ingested.map(v=>({...byId.get(v.shard_id)!,evals_verified:v.evals_verified,games_verified:v.games_verified})),run.current_round);
    const roundTelemetry=JSON.stringify({
      learner:telemetry,
      actors,
      before_learning:run.learned_at
        ? Math.max(0,(Date.parse(lease.leased_at)-Date.parse(run.learned_at))/1000) : null,
      ...(successor?.n ? { background_delivery: true } : {}),
    });
    const retryOverhead = timings?.deliver_retries?.seconds ?? 0;
    // 预领的租约在上一轮交单前就领到了，用时从上一轮交单算起。
    const learnStart = Math.max(Date.parse(lease.leased_at), run.learned_at ? Date.parse(run.learned_at) : 0);
    const cleanElapsed = Math.max(0.001, (Date.parse(nowIso) - learnStart) / 1000 - retryOverhead);
    const isColdStartRound = payload.session_id === null && newRound > 1;
    const coldOverhead =
      (timings?.download ?? 0) +
      (timings?.decompress ?? 0) +
      (timings?.load_model ?? 0) +
      (timings?.compile ?? 0);
    const learnerSpeedSample = isColdStartRound
      ? coldOverhead > 0 && cleanElapsed > coldOverhead + 1
        ? cleanElapsed - coldOverhead
        : null
      : cleanElapsed;
    const roundSpeedSample = learnerSpeedSample ?? cleanElapsed;
    const curVerificationMode = offered.some((s) => s.audit === "deferred")
      ? ((await db.prepare("SELECT verification_mode FROM service_settings WHERE id = 1").first<VerificationMode>("verification_mode")) ?? "all")
      : "all";
    const settledOffered = curVerificationMode === "all" ? offered : offered.map(({ audit: _a, ...rest }) => rest);
    // 计功（credited）和计证据（audit_status 已定）分开记：回退前还在等抽检的分片计过功，但证据从未记过。
    const stmts = [
      ...(up.commit ? [up.commit] : []),
      ...recordVerdicts(db, verdicts, settledOffered, newRound, run.id, {
        credited: new Set(observations.results.filter(s=>s.credited).map(s=>s.id)),
        audited: new Set(observations.results.filter(s=>s.audit_status==="passed"||s.audit_status==="rejected").map(s=>s.id)),
      }),
      ...(learnerSpeedSample !== null ? [recordLearnerSpeed(db, run.id, lease.node_id, learnerSpeedSample)] : []),
    ];
    const releaseOnSyncResume = Boolean(resumeArt && payload.release_session);
    stmts.push(
      env.DB.prepare(
        `UPDATE training_runs
         SET current_round = ?, status = CASE WHEN verification_pause_reason IS NOT NULL THEN 'paused' ELSE ? END, worker_driver = COALESCE(worker_driver, ?),
             total_evals = ?, total_games = ?, total_rows = ?, total_flops = ?, total_samples_trained = total_samples_trained + ?, sample_credit = ?,
             latest_actor_model_key = COALESCE(?, latest_actor_model_key), latest_actor_model_sha256 = COALESCE(?, latest_actor_model_sha256),
             latest_actor_model_size = COALESCE(?, latest_actor_model_size),
             latest_actor_is_delta = COALESCE(?, latest_actor_is_delta), latest_actor_anchor_key = ?, latest_actor_anchor_sha256 = ?,
             latest_actor_anchor_size = ?, latest_actor_anchor_round = ?,
             session_id=?, session_node=?, learned_at=?,
             round_seconds=CASE WHEN ?=1 THEN round_seconds ELSE COALESCE(round_seconds * 0.75 + MIN(?, round_seconds * 2.0) * 0.25, ?) END,
             rows_per_round=CASE WHEN ?=1 THEN rows_per_round ELSE COALESCE(rows_per_round * 0.75 + ? * 0.25, ?) END,
             latest_resume_key = COALESCE(?, latest_resume_key),
             latest_resume_sha256 = COALESCE(?, latest_resume_sha256), latest_resume_size = COALESCE(?, latest_resume_size),
             latest_resume_round = COALESCE(?, latest_resume_round),
             resume_requested_at = CASE WHEN ? IS NOT NULL AND (config_patched_at IS NULL OR config_patched_at <= ?) THEN ? ELSE resume_requested_at END,
             updated_at = ?
         WHERE id = ?`,
      ).bind(
        newRound,
        nextRunStatus,
        lease.driver,
        newTotalEvals,
        newTotalGames,
        newTotalRows,
        newTotalFlops, samplesTrained, credit,
        // 已发布指针只在同步交付时推进；延后发布由 /publish 推进。
        deferred ? null : actorArt.object_key,
        deferred ? null : actorArt.sha256,
        deferred ? null : actorArt.size_bytes,
        deferred ? null : isDeltaModel ? 1 : 0,
        nextAnchorKey,
        nextAnchorSha,
        nextAnchorSize,
        nextAnchorRound,
        releaseOnSyncResume ? null : sessionId, releaseOnSyncResume ? null : lease.node_id, nowIso, newRound, roundSpeedSample, roundSpeedSample, newRound, rowsAdded, rowsAdded, resumeArt?.object_key ?? null, resumeArt?.sha256 ?? null, resumeArt?.size_bytes ?? null,
        resumeArt ? newRound : null,
        payload.upload_resume ? nowIso : null,
        lease.leased_at,
        nowIso,
        nowIso,
        run.id,
      ),
      env.DB.prepare(
        `INSERT OR REPLACE INTO round_metrics (
           run_id, round, evals_added, total_evals, games_added, rows_added,
           flops_added, total_flops, loss_total, loss_policy, loss_value,
           wall_sec, shards_ingested, samples_trained, sample_credit, telemetry_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        ingested.length, samplesTrained, credit,roundTelemetry,
        nowIso,
      ),
      env.DB.prepare(
        `UPDATE user_profiles SET gpu_seconds = gpu_seconds + ?, updated_at = ? WHERE user_id = ?`,
      ).bind(wallSec, nowIso, identity.id),
    );

    if (payload.is_milestone) {
      stmts.push(db.prepare(
        `INSERT INTO eval_results (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, status, created_at,milestone_ordinal)
         VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6,1+COALESCE((SELECT milestone_ordinal FROM eval_results WHERE run_id=?1
           AND attempt=1 ORDER BY milestone DESC LIMIT 1),0))`,
      ).bind(run.id, newRound, actorArt.object_key, actorArt.sha256, actorArt.size_bytes, nowIso));
    }
    const retireCut = newRound - run.max_model_lag_rounds - 2;
    if (retireCut >= 1) {
      stmts.push(
        db.prepare(
          `UPDATE uploads SET retired_at = ?1
           WHERE run_id = ?2 AND status = 'committed' AND kind = 'actor_model'
             AND round <= ?3 AND retired_at IS NULL
             AND id <> COALESCE(?4, '')
             AND NOT EXISTS (
               SELECT 1 FROM uploads d
               WHERE d.delta_base_key = uploads.id AND d.status = 'committed' AND d.retired_at IS NULL
             )`,
        ).bind(nowIso, run.id, retireCut, nextAnchorKey ?? ""),
        db.prepare(
          `UPDATE uploads SET retired_at = ?1
           WHERE id IN (
             SELECT delta_base_key FROM uploads
             WHERE run_id = ?2 AND status = 'committed' AND kind = 'actor_model' AND round = ?3
               AND invalidated = 0 AND delta_base_key IS NOT NULL
           )
             AND retired_at IS NULL
             AND round <= ?3
             AND id <> COALESCE(?4, '')
             AND NOT EXISTS (
               SELECT 1 FROM uploads d
               WHERE d.delta_base_key = uploads.id AND d.status = 'committed' AND d.retired_at IS NULL
             )`,
        ).bind(nowIso, run.id, retireCut, nextAnchorKey ?? ""),
      );
    }
    if (resumeArt) {
      if (syncChunks.newlyIssuedIds.length > 0) {
        stmts.push(
          db.prepare(
            `UPDATE uploads SET status = 'committed', stored_bytes = size_bytes, observed_at = ?1
             WHERE id IN (SELECT value FROM json_each(?2))`,
          ).bind(nowIso, JSON.stringify(syncChunks.newlyIssuedIds)),
        );
      }
      if (syncChunks.keys.length > 0) {
        stmts.push(
          db.prepare(
            `UPDATE uploads SET retired_at = NULL
             WHERE id IN (SELECT value FROM json_each(?1)) AND deleting = 0 AND retired_at IS NOT NULL`,
          ).bind(JSON.stringify(syncChunks.keys)),
          db.prepare(
            `INSERT OR REPLACE INTO resume_replay_chunks (resume_key, seq, chunk_key)
             SELECT ?1, CAST(j.key AS INTEGER), j.value FROM json_each(?2) j`,
          ).bind(resumeArt.object_key, JSON.stringify(syncChunks.keys)),
        );
      }
      stmts.push(
        db.prepare(`UPDATE uploads SET retired_at=?1 WHERE id=(SELECT id FROM uploads WHERE run_id=?2
          AND kind='resume' AND status='committed' ORDER BY round DESC LIMIT 1 OFFSET 3) AND retired_at IS NULL`).bind(nowIso, run.id),
      );
      if (syncChunks.keys.length > 0) {
        stmts.push(
          db.prepare(
            `UPDATE uploads SET retired_at = ?1
             WHERE run_id = ?2 AND kind = 'replay_chunk' AND status = 'committed' AND retired_at IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM resume_replay_chunks c
                 JOIN uploads r ON r.id = c.resume_key
                 WHERE c.chunk_key = uploads.id AND r.status = 'committed' AND r.retired_at IS NULL
               )`,
          ).bind(nowIso, run.id),
        );
      }
    }
    const extraReceipt = payload.upload_resume
      ? {
          upload_resume: true,
          epoch: run.epoch,
          ...(payload.release_session && !resumeArt ? { release_session: true } : {}),
        }
      : {};
    // 发布回执：之后重领链接和 /publish 都只认这一 epoch 下的这一条记录。
    if (deferred) Object.assign(extraReceipt, { publish: { epoch: run.epoch, upload_id: actorArt.id } });
    return finishLease(db, lease.id, nowIso, stmts, { ok: true, quarantined_shards: quarantined.map((v) => v.shard_id) }, timingsJson, selfCheck, body.next, undefined, extraReceipt);
  }

  return { status: 400, body: { error: `Mismatched completion kind=${kind} for role=${lease.role}` } };
}

export async function commitResume(
  env: Env,
  identity: Identity,
  leaseId: string,
  nodeId: string,
  rawReplayChunks?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const lease = await env.DB.prepare(
    `SELECT id, run_id, role, model_round, milestone, status, task_kind, payload_json
     FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?`,
  )
    .bind(leaseId, nodeId, identity.id)
    .first<LeaseRef & { status: string; task_kind: string | null; payload_json: string }>();
  if (!lease) return { status: 404, body: { error: "lease_not_found" } };
  const payload = safeJsonParse(lease.payload_json);
  const taskKind = lease.task_kind ?? (typeof payload.kind === "string" ? payload.kind : null);
  if (lease.role !== "learner" || taskKind !== "learn_round" || !payload.upload_resume) {
    return { status: 400, body: { error: "resume_not_expected" } };
  }
  if (lease.status !== "completed") {
    return { status: 409, body: { error: `lease_not_completed_${lease.status}` } };
  }
  const modelRound = lease.model_round ?? 0;
  const leaseEpoch = typeof payload.epoch === "number" ? payload.epoch : null;

  const [committed, runRes] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT 1 AS ok FROM uploads WHERE lease_id = ? AND kind = 'resume' AND kind <> 'replay_chunk' AND status IN ('issued', 'committed') AND status = 'committed' LIMIT 1`,
    ).bind(lease.id),
    env.DB.prepare(
      `SELECT r.id, r.epoch, r.session_node, r.status, r.verification_pause_reason, r.latest_resume_round,
         EXISTS (
           SELECT 1 FROM uploads m
           WHERE m.run_id = r.id AND m.kind = 'actor_model' AND m.round = ?3
             AND m.status = 'committed' AND m.invalidated = 0 AND m.deleting = 0
         ) AS actor_model_live,
         EXISTS (
           SELECT 1 FROM worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id
           WHERE n.id = ?2 AND n.status <> 'quarantined' AND p.approval_status = 'approved'
             AND (p.role = 'admin' OR p.can_learn) AND p.verification_reason IS NULL
         ) AS node_eligible
       FROM training_runs r WHERE r.id = ?1`,
    ).bind(lease.run_id, nodeId, modelRound),
  ]);
  const run = runRes.results[0] as
    | {
        id: string;
        epoch: number;
        session_node: string | null;
        status: string;
        verification_pause_reason: string | null;
        latest_resume_round: number;
        actor_model_live: number;
        node_eligible: number;
      }
    | undefined;
  if (!run) return { status: 404, body: { error: "run_not_found" } };
  if (committed.results.length > 0) {
    return { status: 200, body: { ok: true, latest_resume_round: run.latest_resume_round } };
  }
  if (
    leaseEpoch === null ||
    run.epoch !== leaseEpoch ||
    (run.session_node !== null && run.session_node !== nodeId) ||
    run.status === "archived" ||
    run.verification_pause_reason !== null ||
    run.latest_resume_round >= modelRound ||
    !run.actor_model_live ||
    !run.node_eligible
  ) {
    return { status: 409, body: { error: "stale_resume_round" } };
  }

  const checkAlreadyCommitted = async () => {
    const [again, latest] = await env.DB.batch<Record<string, unknown>>([
      env.DB.prepare(
        `SELECT 1 AS ok FROM uploads WHERE lease_id = ? AND kind = 'resume' AND kind <> 'replay_chunk' AND status IN ('issued', 'committed') AND status = 'committed' LIMIT 1`,
      ).bind(lease.id),
      env.DB.prepare(`SELECT latest_resume_round FROM training_runs WHERE id = ?`).bind(run.id),
    ]);
    return again.results.length > 0
      ? {
          status: 200,
          body: { ok: true, latest_resume_round: Number(latest.results[0]?.latest_resume_round ?? modelRound) },
        }
      : null;
  };

  const up = await checkUploads(env, lease, ["resume"]);
  if ("error" in up) {
    const raced = await checkAlreadyCommitted();
    if (raced) return raced;
    return { status: 400, body: up.error };
  }
  const chunkCheck = await resolveReplayChunks(env, lease, rawReplayChunks);
  if ("error" in chunkCheck) {
    const raced = await checkAlreadyCommitted();
    if (raced) return raced;
    return { status: 400, body: chunkCheck.error };
  }
  const releaseSession = Boolean(payload.release_session);
  const resumeArt = up.files.get("resume")!;
  const nowIso = new Date().toISOString();
  let updatedRunChanges = 0;
  try {
    const batch: D1PreparedStatement[] = [
      env.DB.prepare(
        `UPDATE uploads SET status = 'committed', stored_bytes = size_bytes, observed_at = ?1
         WHERE id = ?2 AND EXISTS (
           SELECT 1 FROM training_runs r, worker_nodes n JOIN user_profiles p ON p.user_id = n.user_id
           WHERE r.id = ?3 AND r.epoch = ?4
             AND (r.session_node IS NULL OR r.session_node = ?5)
             AND r.status <> 'archived'
             AND r.verification_pause_reason IS NULL
             AND r.latest_resume_round < ?6
             AND EXISTS (
               SELECT 1 FROM uploads m
               WHERE m.run_id = r.id AND m.kind = 'actor_model' AND m.round = ?6
                 AND m.status = 'committed' AND m.invalidated = 0 AND m.deleting = 0
             )
             AND n.id = ?5 AND n.status <> 'quarantined'
             AND p.approval_status = 'approved'
             AND (p.role = 'admin' OR p.can_learn)
             AND p.verification_reason IS NULL
         )`,
      ).bind(nowIso, resumeArt.id, run.id, leaseEpoch, nodeId, modelRound),
      env.DB.prepare(
        `UPDATE training_runs
         SET latest_resume_key = ?1, latest_resume_sha256 = ?2, latest_resume_size = ?3, latest_resume_round = ?4,
             session_node = CASE WHEN ?9 = 1 AND current_round = ?4 THEN NULL ELSE session_node END,
             session_id = CASE WHEN ?9 = 1 AND current_round = ?4 THEN NULL ELSE session_id END,
             updated_at = ?5
         WHERE id = ?6 AND epoch = ?7
           AND (session_node IS NULL OR session_node = ?8)
           AND status <> 'archived'
           AND verification_pause_reason IS NULL
           AND latest_resume_round < ?4
           AND EXISTS (
             SELECT 1 FROM uploads m
             WHERE m.run_id = training_runs.id AND m.kind = 'actor_model' AND m.round = ?4
               AND m.status = 'committed' AND m.invalidated = 0 AND m.deleting = 0
           )
           AND changes() > 0`,
      ).bind(
        resumeArt.object_key,
        resumeArt.sha256,
        resumeArt.size_bytes,
        modelRound,
        nowIso,
        run.id,
        leaseEpoch,
        nodeId,
        Number(releaseSession),
      ),
    ];
    if (chunkCheck.newlyIssuedIds.length > 0) {
      batch.push(
        env.DB.prepare(
          `UPDATE uploads SET status = 'committed', stored_bytes = size_bytes, observed_at = ?1
           WHERE id IN (SELECT value FROM json_each(?2))
             AND EXISTS (SELECT 1 FROM training_runs WHERE id = ?3 AND latest_resume_key = ?4)`,
        ).bind(nowIso, JSON.stringify(chunkCheck.newlyIssuedIds), run.id, resumeArt.object_key),
      );
    }
    if (chunkCheck.keys.length > 0) {
      batch.push(
        env.DB.prepare(
          `UPDATE uploads SET retired_at = NULL
           WHERE id IN (SELECT value FROM json_each(?1)) AND deleting = 0 AND retired_at IS NOT NULL
             AND EXISTS (SELECT 1 FROM training_runs WHERE id = ?2 AND latest_resume_key = ?3)`,
        ).bind(JSON.stringify(chunkCheck.keys), run.id, resumeArt.object_key),
        env.DB.prepare(
          `INSERT OR REPLACE INTO resume_replay_chunks (resume_key, seq, chunk_key)
           SELECT ?1, CAST(j.key AS INTEGER), j.value FROM json_each(?2) j
           WHERE EXISTS (SELECT 1 FROM training_runs WHERE id = ?3 AND latest_resume_key = ?1)`,
        ).bind(resumeArt.object_key, JSON.stringify(chunkCheck.keys), run.id),
      );
    }
    batch.push(
      env.DB.prepare(
        `UPDATE uploads SET retired_at = ?1
         WHERE id IN (SELECT id FROM uploads WHERE run_id = ?2 AND kind = 'resume' AND status = 'committed' ORDER BY round DESC LIMIT -1 OFFSET 3)
           AND retired_at IS NULL
           AND EXISTS (SELECT 1 FROM training_runs WHERE id = ?2 AND latest_resume_key = ?3)`,
      ).bind(nowIso, run.id, resumeArt.object_key),
      env.DB.prepare(
        `UPDATE uploads SET retired_at = ?1
         WHERE run_id = ?2 AND kind = 'replay_chunk' AND status = 'committed' AND retired_at IS NULL
           AND EXISTS (SELECT 1 FROM training_runs WHERE id = ?2 AND latest_resume_key = ?3)
           AND NOT EXISTS (
             SELECT 1 FROM resume_replay_chunks c
             JOIN uploads r ON r.id = c.resume_key
             WHERE c.chunk_key = uploads.id AND r.status = 'committed' AND r.retired_at IS NULL
           )`,
      ).bind(nowIso, run.id, resumeArt.object_key),
    );
    const [, updatedRun] = await env.DB.batch(batch);
    updatedRunChanges = updatedRun.meta.changes;
  } catch (err) {
    if (String(err).includes("artifact_registration_changed")) {
      return { status: 409, body: { error: "artifact_registration_changed" } };
    }
    throw err;
  }

  if (!updatedRunChanges) {
    const raced = await checkAlreadyCommitted();
    if (raced) return raced;
    return { status: 409, body: { error: "stale_resume_round" } };
  }
  return { status: 200, body: { ok: true, latest_resume_round: modelRound } };
}

/**
 * 发布延后上传的权重（docs/learner-pipeline.md）：只认 /complete 写下的发布回执（epoch + 上传记录）。
 * 同一 epoch、同一记录重复发布返回成功且不再写入；回执 epoch 落后时返回 stale_round。
 */
export async function publishActorModel(
  env: Env,
  identity: Identity,
  leaseId: string,
  nodeId: string,
  rawTimings: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const db = env.DB;
  const lease = await db.prepare(
    "SELECT id, run_id, model_round, status, task_kind, payload_json FROM task_leases WHERE id = ? AND node_id = ? AND user_id = ?",
  ).bind(leaseId, nodeId, identity.id)
    .first<{ id: string; run_id: string; model_round: number; status: string; task_kind: string | null; payload_json: string }>();
  if (!lease) return { status: 404, body: { error: "lease_not_found" } };
  const receipt = safeJsonParse(lease.payload_json).publish as { epoch: number; upload_id: string } | undefined;
  if (lease.status !== "completed" || lease.task_kind !== "learn_round" || !receipt) {
    return { status: 400, body: { error: "publish_not_expected" } };
  }
  const row = await db.prepare(
    `SELECT r.epoch, COALESCE(m.round, 0) AS published_round, u.status, u.object_key, u.size_bytes, u.sha256, u.delta_base_key,
       (u.delta_base_key IS NULL OR (b.status = 'committed' AND b.invalidated = 0 AND b.deleting = 0)) AS base_ok
     FROM training_runs r LEFT JOIN uploads m ON m.id = r.latest_actor_model_key
       JOIN uploads u ON u.id = ?2 LEFT JOIN uploads b ON b.id = u.delta_base_key
     WHERE r.id = ?1`,
  ).bind(lease.run_id, receipt.upload_id).first<{
    epoch: number; published_round: number; status: string; object_key: string; size_bytes: number; sha256: string;
    delta_base_key: string | null; base_ok: number;
  }>();
  if (!row || row.epoch !== receipt.epoch) return { status: 409, body: { error: "stale_round" } };
  if (row.status === "committed") return { status: 200, body: { ok: true } };
  if (!await learnerFollowUpAllowed(db, lease.run_id, receipt.epoch, nodeId)) return { status: 409, body: { error: "publish_not_allowed" } };
  if (row.published_round !== lease.model_round - 1) return { status: 409, body: { error: "previous_round_unpublished" } };
  const head = await env.ARTIFACT_BUCKET.head(row.object_key);
  if (!head) return { status: 400, body: { error: "missing_artifact", kind: "actor_model" } };
  if (head.size !== row.size_bytes) {
    await env.ARTIFACT_BUCKET.delete(row.object_key);
    return { status: 400, body: { error: "artifact_size_mismatch", kind: "actor_model" } };
  }
  if (!row.base_ok) return { status: 409, body: { error: "delta_base_unavailable" } };
  const timings = cleanPublishTimings(rawTimings);
  const nowIso = new Date().toISOString();
  // 只有回执记录在本事务里由 issued 变为 committed（epoch 未变、上一轮已发布），指针才前移、计时才写入。
  const [committed] = await db.batch([
    db.prepare(
      `UPDATE uploads SET status = 'committed', stored_bytes = size_bytes, observed_at = ?3
       WHERE id = ?2 AND status = 'issued' AND EXISTS (SELECT 1 FROM training_runs r WHERE r.id = ?1 AND r.epoch = ?4
         AND COALESCE((SELECT round FROM uploads WHERE id = r.latest_actor_model_key), 0) = ?5)`,
    ).bind(lease.run_id, receipt.upload_id, nowIso, receipt.epoch, lease.model_round - 1),
    db.prepare(
      `UPDATE training_runs SET latest_actor_model_key = ?2, latest_actor_model_sha256 = ?3, latest_actor_model_size = ?4,
         latest_actor_is_delta = ?5, updated_at = ?6
       WHERE id = ?1 AND changes() > 0`,
    ).bind(lease.run_id, receipt.upload_id, row.sha256, row.size_bytes, row.delta_base_key ? 1 : 0, nowIso),
    db.prepare(
      `UPDATE round_metrics SET telemetry_json = json_set(telemetry_json, '$.published', json(?3))
       WHERE run_id = ?1 AND round = ?2 AND changes() > 0`,
    ).bind(lease.run_id, lease.model_round, JSON.stringify(timings ?? {})),
  ]);
  if (committed.meta.changes) return { status: 200, body: { ok: true } };
  // 并发：另一次发布刚成功（幂等），或训练线刚回退。
  const now = await db.prepare("SELECT r.epoch, u.status FROM training_runs r, uploads u WHERE r.id = ? AND u.id = ?")
    .bind(lease.run_id, receipt.upload_id).first<{ epoch: number; status: string }>();
  return now?.epoch === receipt.epoch && now.status === "committed"
    ? { status: 200, body: { ok: true } }
    : { status: 409, body: { error: "stale_round" } };
}

export async function failLease(
  env: Env,
  identity: Identity,
  leaseId: string,
  body: { node_id: string; error: string;timings?:unknown },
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
  const timings=cleanTimings(body.timings);
  return finishLease(env.DB, lease.id, nowIso, [], { ok: true },timings?JSON.stringify(timings):null,null,null, diagnostic(String(body.error ?? "")));
}

/**
 * Gracefully release resident learning session ownership on shutdown (e.g. Colab 24h preemption
 * or Ctrl+C after flushing pending resume uploads) so another online learner can take over immediately
 * without waiting for SESSION_TTL_SEC.
 */
export async function releaseSessions(
  env: Env,
  identity: Identity,
  body: { node_id: string; run_ids?: string[]; sessions?: LiveSession[] },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const owned = await env.DB.prepare(
    `SELECT id FROM worker_nodes WHERE id = ? AND user_id = ?`,
  )
    .bind(body.node_id, identity.id)
    .first<{ id: string }>();
  if (!owned) {
    return { status: 404, body: { error: "unknown_node" } };
  }
  const hasSessionsField = Array.isArray(body.sessions);
  const validSessions = hasSessionsField
    ? body.sessions!
        .filter(
          (x): x is LiveSession =>
            Boolean(x) &&
            typeof x.run_id === "string" &&
            x.run_id.length > 0 &&
            typeof x.session_id === "string" &&
            x.session_id.length > 0 &&
            Number.isSafeInteger(x.epoch) &&
            Number.isSafeInteger(x.round),
        )
        .slice(0, 32)
    : [];
  const runIds = Array.isArray(body.run_ids)
    ? body.run_ids.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 32)
    : [];
  if (hasSessionsField && validSessions.length === 0) {
    return { status: 200, body: { ok: true, released: 0 } };
  }
  const nowIso = new Date().toISOString();
  // Only clear dispatch_json if at least one matching synced session was actually released,
  // preventing stale shutdown replays from wiping a restarted worker's dispatch state.
  const clearDispatch = env.DB.prepare(
    `UPDATE worker_nodes SET dispatch_json = NULL, wait_reason = 'session_released'
     WHERE id = ? AND changes() > 0`,
  ).bind(body.node_id);
  const releaseStmt = hasSessionsField
    ? env.DB.prepare(
        `UPDATE training_runs
         SET session_node = NULL, session_id = NULL, updated_at = ?1
         WHERE session_node = ?2
           AND current_round = latest_resume_round
           AND EXISTS (
             SELECT 1 FROM json_each(?3) j
             WHERE j.value->>'$.run_id' = training_runs.id
               AND j.value->>'$.session_id' = training_runs.session_id
               AND j.value->>'$.epoch' = training_runs.epoch
               AND j.value->>'$.round' = training_runs.current_round
           )
           AND NOT EXISTS (
             SELECT 1 FROM task_leases l
             WHERE l.run_id = training_runs.id AND l.role = 'learner' AND l.status = 'leased'
               AND COALESCE(l.task_kind, json_extract(l.payload_json, '$.kind')) = 'learn_round'
               AND l.expires_at > ?1
           )`,
      ).bind(nowIso, body.node_id, JSON.stringify(validSessions))
    : runIds.length > 0
      ? env.DB.prepare(
          `UPDATE training_runs
           SET session_node = NULL, session_id = NULL, updated_at = ?1
           WHERE session_node = ?2
             AND current_round = latest_resume_round
             AND id IN (SELECT value FROM json_each(?3))
             AND NOT EXISTS (
               SELECT 1 FROM task_leases l
               WHERE l.run_id = training_runs.id AND l.role = 'learner' AND l.status = 'leased'
                 AND COALESCE(l.task_kind, json_extract(l.payload_json, '$.kind')) = 'learn_round'
                 AND l.expires_at > ?1
             )`,
        ).bind(nowIso, body.node_id, JSON.stringify(runIds))
      : env.DB.prepare(
          `UPDATE training_runs
           SET session_node = NULL, session_id = NULL, updated_at = ?1
           WHERE session_node = ?2
             AND current_round = latest_resume_round
             AND NOT EXISTS (
               SELECT 1 FROM task_leases l
               WHERE l.run_id = training_runs.id AND l.role = 'learner' AND l.status = 'leased'
                 AND COALESCE(l.task_kind, json_extract(l.payload_json, '$.kind')) = 'learn_round'
                 AND l.expires_at > ?1
             )`,
        ).bind(nowIso, body.node_id);
  const [res] = await env.DB.batch([releaseStmt, clearDispatch]);
  return { status: 200, body: { ok: true, released: res.meta.changes ?? 0 } };
}
