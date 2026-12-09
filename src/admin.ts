import { importHistory } from "./import-history";
import { onlineSince } from "./timing";
import { actorBackend } from "./telemetry";
import { runSupply } from "./supply";
import type { TrainingRunRow } from "./domain";
import { auditStatement, writeAudit } from "./audit";
import { validateGpuRates } from "./cost";
import { DEFAULT_MIN_HORIZONTAL_PAIRS, maxProbePairs, supportsBudgetProbe } from "./auto-budget";
import type { Identity } from "./auth";
import { GAME_CATALOG } from "./games";
import { getServiceSettings, updateServiceSettings } from "./settings";
import { activeLadderNodes, applyLadderPresence, compareNodePresence } from "./public-ladder";
import { NOTICE_KINDS } from "./types";
import type { ApprovalStatus, CostCurrency, Env, NoticeKind, RegistrationMode, VerificationMode } from "./types";

export async function getAdminState(env: Env) {
  const settings = await getServiceSettings(env.DB);
  const [{ results: users }, { results: invites }, { results: runs }, { results: nodes }, ladderNodes, { results: comparisons }, { results: disputes }, gate, { results: blockedEvals }, { results: budgetProbes }] =
    await Promise.all([
      env.DB.prepare(
        `SELECT u.id, u.email, u.name, p.display_name, p.role, p.approval_status,
                p.evidence, p.verification_reason, p.verification_review, p.verification_node, p.can_learn, (p.role = 'admin' OR p.can_evaluate) AS can_evaluate, p.invite_code_used, p.evals_contributed, p.games_contributed,
                p.eval_matches_contributed, p.created_at
         FROM "user" u
         JOIN user_profiles p ON p.user_id = u.id
         ORDER BY p.created_at DESC`,
      ).all(),
      env.DB.prepare(
        `SELECT * FROM invite_codes ORDER BY created_at DESC LIMIT 50`,
      ).all(),
      env.DB.prepare(
        `SELECT r.*,(r.latest_resume_round=0 AND EXISTS(SELECT 1 FROM run_imports i WHERE i.run_id=r.id)) AS import_pending FROM training_runs r ORDER BY priority DESC, created_at DESC`,
      ).all<TrainingRunRow>(),
      env.DB.prepare(
        `SELECT n.*, n.capabilities_json->>'$.actor_backend' AS actor_backend, (SELECT w.admin_roles_json FROM worker_nodes w WHERE w.id = n.id) AS admin_roles_json, CASE WHEN n.last_seen_at<? AND n.status<>'quarantined' THEN 'offline' ELSE n.status END AS effective_status, p.display_name AS owner_name
         FROM node_presence n
         JOIN user_profiles p ON p.user_id = n.user_id
         ORDER BY n.last_seen_at DESC`,
      ).bind(onlineSince()).all<Record<string, unknown> & { id: string; user_id: string; effective_status: string; current_role: string | null; current_run_id: string | null; wait_reason: string | null; last_seen_at: string }>(),
      activeLadderNodes(env.DB),
      env.DB.prepare("SELECT f.*, r.title FROM node_comparison_flags f JOIN training_runs r ON r.id = f.run_id").all(),
      env.DB.prepare(
        `SELECT a.id, r.title, a.milestone, a.repeat_p, a.matches_json AS first_matches, b.matches_json AS second_matches,
            a.report_key AS first_report, b.report_key AS second_report, a.node_id AS first_node, b.node_id AS second_node
         FROM eval_results a JOIN eval_results b ON b.run_id = a.run_id AND b.milestone = a.milestone AND b.attempt = 2
         JOIN training_runs r ON r.id = a.run_id WHERE a.status = 'disputed'`,
      ).all(),
      env.DB.prepare("SELECT opened_at, reason FROM verification_gate WHERE id = 1").first(),
      env.DB.prepare(
        `SELECT e.id, r.title, e.milestone, e.attempt, e.rejections, e.rejection_reason
         FROM eval_results e
         JOIN training_runs r ON r.id = e.run_id
         WHERE e.status = 'pending' AND e.rejections >= 3
         UNION ALL
         SELECT e.id, r.title, e.milestone, e.attempt,
                MAX(s.rejections) AS rejections,
                MAX(s.rejection_reason) AS rejection_reason
         FROM eval_results e
         JOIN training_runs r ON r.id = e.run_id
         JOIN eval_slices s ON s.evaluation_id = e.id
         WHERE e.status = 'running' AND e.slice_count > 0 AND s.status = 'pending' AND s.rejections >= 3
         GROUP BY e.id, r.title, e.milestone, e.attempt`,
      ).all(),
      env.DB.prepare(
        `SELECT id, run_id, epoch, milestone, from_evals, to_evals, status, node_id, pairs,
                games, wins, draws, losses, score, paired_se, paired_lcb95, wilson_lcb95,
                promoted, wall_sec, reason, created_at, completed_at
         FROM budget_probes
         ORDER BY id DESC LIMIT 50`,
      ).all(),
    ]);

  return {
    settings,
    users,
    invites,
    runs: await Promise.all(runs.map(async (r) => ({ ...r, supply: (await runSupply(env.DB, r, Date.now())).supply }))),
    nodes: nodes
      .map(({ effective_status, ...n }) =>
        applyLadderPresence({ ...n, actor_backend: actorBackend(n.actor_backend), status: effective_status }, ladderNodes),
      )
      .sort(compareNodePresence),
    comparisons, disputes, gate, blocked_evaluations: blockedEvals, budget_probes: budgetProbes,
  };
}

/** 最近的操作记录，新的在前；翻页时把上一页最后一条的 id 传给 before。 */
export async function handleAdminAudit(env: Env, query: { limit?: string; before?: string }) {
  const limit = Number(query.limit ?? 50);
  const before = query.before === undefined ? null : Number(query.before);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (before !== null && !Number.isInteger(before))) {
    return Response.json({ error: "limit must be 1..200 and before must be an entry id" }, { status: 400 });
  }
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.actor_user_id, p.display_name AS actor_name, a.actor_key_id, a.actor_key_name,
            a.action, a.target_type, a.target_id, a.detail_json, a.created_at
     FROM audit_log a
     LEFT JOIN user_profiles p ON p.user_id = a.actor_user_id
     WHERE ?1 IS NULL OR a.id < ?1
     ORDER BY a.id DESC
     LIMIT ?2`,
  )
    .bind(before, limit)
    .all();
  return Response.json({ entries: results });
}

export async function handleAdminSettingsPatch(
  env: Env,
  admin: Identity,
  body: {
    registration_mode?: unknown;
    verification_mode?: unknown;
    spot_check_prob?: unknown;
    min_client_version?: number;
    gpu_hour_rate?: unknown;
    gpu_rates?: unknown;
    cost_currency?: unknown;
    cost_basis?: unknown;
  },
) {
  const mode = body.registration_mode;
  if (mode !== undefined && mode !== "approval" && mode !== "invite" && mode !== "open") {
    return Response.json({ error: "Invalid registration_mode" }, { status: 400 });
  }
  const verificationMode = body.verification_mode;
  if (verificationMode !== undefined && verificationMode !== "all" && verificationMode !== "external" && verificationMode !== "off") {
    return Response.json({ error: "Invalid verification_mode" }, { status: 400 });
  }
  if (body.min_client_version !== undefined && (!Number.isSafeInteger(body.min_client_version) || body.min_client_version < 0)) {
    return Response.json({ error: "min_client_version must be a non-negative integer" }, { status: 400 });
  }
  if (body.min_client_version !== undefined) {
    const nowIso = new Date().toISOString();
    const req = await env.DB.prepare(
      `SELECT COALESCE(MAX(${overrideRequiredVersionSql("ov")}), 0) AS req
       FROM (
         SELECT config_overrides_json AS ov FROM training_runs WHERE status IN ('active', 'paused')
         UNION ALL
         SELECT config_overrides_json AS ov FROM selfplay_shards
         WHERE (status = 'pending' OR audit_status = 'pending') AND config_overrides_json IS NOT NULL
         UNION ALL
         SELECT json_extract(payload_json, '$.config_overrides') AS ov FROM task_leases
         WHERE status = 'leased' AND expires_at > ?1 AND json_extract(payload_json, '$.config_overrides') IS NOT NULL
       )`,
    ).bind(nowIso).first<{ req: number }>();
    if ((req?.req ?? 0) > body.min_client_version) {
      return Response.json({ error: "client_upgrade_required" }, { status: 409 });
    }
  }
  if (body.spot_check_prob !== undefined && (typeof body.spot_check_prob !== "number" || !Number.isFinite(body.spot_check_prob) ||
      body.spot_check_prob < 0 || body.spot_check_prob > 1)) return Response.json({ error: "spot_check_prob must be in 0..1" }, { status: 400 });
  const rate = body.gpu_hour_rate;
  if (
    rate !== undefined &&
    rate !== null &&
    (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 10_000)
  ) {
    return Response.json({ error: "gpu_hour_rate must be null or a number in 0..10000" }, { status: 400 });
  }
  let gpuRates: Record<string, number> | undefined;
  if (body.gpu_rates !== undefined) {
    const validated = validateGpuRates(body.gpu_rates);
    if (!validated.ok) return Response.json({ error: validated.error }, { status: 400 });
    gpuRates = validated.value;
  }
  const currency = body.cost_currency;
  if (currency !== undefined && currency !== "CNY" && currency !== "USD") {
    return Response.json({ error: "cost_currency must be CNY or USD" }, { status: 400 });
  }
  await updateServiceSettings(env.DB, {
    min_client_version: body.min_client_version,
    registration_mode: mode as RegistrationMode | undefined,
    verification_mode: verificationMode as VerificationMode | undefined,
    spot_check_prob:
      body.spot_check_prob !== undefined ? Number(body.spot_check_prob) : undefined,
    gpu_hour_rate: rate as number | null | undefined,
    gpu_rates: gpuRates,
    cost_currency: currency as CostCurrency | undefined,
    cost_basis:
      body.cost_basis !== undefined ? String(body.cost_basis).trim().slice(0, 200) : undefined,
  });
  await writeAudit(env.DB, admin, "admin.settings.update", "service_settings", "1", body);
  return Response.json(await getServiceSettings(env.DB));
}

export async function handleAdminUserApprove(
  env: Env,
  admin: Identity,
  userId: string,
  body: { approval_status?: ApprovalStatus; can_learn?: boolean; can_evaluate?: boolean },
) {
  const status: ApprovalStatus = body.approval_status ?? "approved";
  if (!["pending", "approved", "rejected", "suspended"].includes(status)) {
    return Response.json({ error: "Invalid approval_status" }, { status: 400 });
  }
  if (body.can_evaluate !== undefined && typeof body.can_evaluate !== "boolean") {
    return Response.json({ error: "can_evaluate must be boolean" }, { status: 400 });
  }
  const canEvaluate = body.can_evaluate === undefined ? null : Number(body.can_evaluate);
  const canLearn = body.can_learn === undefined ? null : body.can_learn ? 1 : 0;
  const { meta } = await env.DB.prepare(
    `UPDATE user_profiles
     SET approval_status = ?,
         can_learn = COALESCE(?, can_learn), can_evaluate = COALESCE(?, can_evaluate),
         updated_at = ?
     WHERE user_id = ?`,
  )
    .bind(status, canLearn, canEvaluate, new Date().toISOString(), userId)
    .run();
  if (!meta.changes) return Response.json({ error: "User not found" }, { status: 404 });
  await writeAudit(env.DB, admin, "admin.user.update", "user", userId, {
    approval_status: status,
    can_learn: canLearn,
    can_evaluate: canEvaluate,
  });
  return Response.json({ ok: true });
}

export async function handleAdminCreateInvite(
  env: Env,
  admin: Identity,
  body: { note?: string; max_uses?: number; grants_learn?: boolean; code?: string },
) {
  const rawCode =
    body.code?.trim() ||
    `TG-${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
  const maxUses = Math.max(1, Math.min(1000, Math.floor(Number(body.max_uses ?? 5))));
  const grantsLearn = body.grants_learn ? 1 : 0;
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO invite_codes (code, created_by, note, grants_learn, max_uses, used_count, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)`,
  )
    .bind(rawCode, admin.id, String(body.note ?? ""), grantsLearn, maxUses, nowIso)
    .run();
  await writeAudit(env.DB, admin, "admin.invite.create", "invite_code", rawCode, {
    max_uses: maxUses,
    grants_learn: grantsLearn,
  });
  return Response.json(
    { code: rawCode, max_uses: maxUses, grants_learn: grantsLearn === 1 },
    { status: 201 },
  );
}

const RUN_NUMBER_FIELDS = [
  "seed",
  "priority",
  "target_rounds",
  "milestone_interval",
  "max_model_lag_rounds",
];

export async function handleAdminCreateRun(
  env: Env,
  admin: Identity,
  body: Record<string, unknown>,
) {
  const fields = ["game","arm","title","config_overrides","samples_per_round","reuse","import",...RUN_NUMBER_FIELDS];
  const unknown = Object.keys(body).find(k => !fields.includes(k));
  if (unknown) return Response.json({error: `Unknown run parameter: ${unknown}`}, {status:400});
  const game = String(body.game ?? "").trim();
  const arm = String(body.arm ?? "").trim();
  const title = String(body.title ?? `${game} ${arm}`).trim();
  if (!game || !arm) {
    return Response.json({ error: "game and arm are required" }, { status: 400 });
  }
  if (!GAME_CATALOG.some((g) => g.game_id === game)) {
    return Response.json(
      { error: `Unknown game; expected one of ${GAME_CATALOG.map((g) => g.game_id).join(", ")}` },
      { status: 400 },
    );
  }
  for (const k of RUN_NUMBER_FIELDS) {
    if (body[k] !== undefined && !Number.isFinite(Number(body[k]))) {
      return Response.json({ error: `${k} must be a number` }, { status: 400 });
    }
  }
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const nowIso = new Date().toISOString();
  const seed = Math.floor(Number(body.seed ?? 17));
  const priority = Math.floor(Number(body.priority ?? 10));
  const targetRounds = Math.max(0, Math.floor(Number(body.target_rounds ?? 0)));
  const samples = body.samples_per_round === undefined ? 65536 : body.samples_per_round;
  const reuse = body.reuse === undefined ? 4 : body.reuse;
  if (typeof samples !== "number" || !Number.isSafeInteger(samples) || samples < 512 ||
      typeof reuse !== "number" || !Number.isSafeInteger(reuse) || reuse < 1) {
    return Response.json({ error: "samples_per_round (>= 512) and reuse must be integers" }, { status: 400 });
  }
  const milestoneInterval = body.milestone_interval == null
    ? Math.max(1, Math.round(2 ** 20 / samples))
    : Math.max(1, Math.floor(Number(body.milestone_interval)));
  const maxLag = Math.max(0, Math.floor(Number(body.max_model_lag_rounds ?? 32)));
  const history = body.import === undefined ? null : importHistory(body.import);
  if (typeof history === "string") return Response.json({error:"invalid_import",field:history},{status:400});
  if (history && body.config_overrides !== undefined && (!body.config_overrides || typeof body.config_overrides!=="object" || Array.isArray(body.config_overrides))) {
    return Response.json({error:"invalid_import",field:"config_overrides"},{status:400});
  }
  let overrides = "{}";
  if (history) {
    if (body.config_overrides && typeof body.config_overrides === "object") {
      const reqVer = requiredClientVersionForOverrides(body.config_overrides as Record<string, unknown>);
      if (reqVer > 0) {
        const minVer =
          (await env.DB.prepare("SELECT min_client_version FROM service_settings WHERE id = 1").first<number>("min_client_version")) ?? 0;
        if (minVer < reqVer) {
          return Response.json({ error: "client_upgrade_required" }, { status: 409 });
        }
      }
      overrides = JSON.stringify(body.config_overrides);
    }
  } else if (body.config_overrides !== undefined) {
    const parsed = overridePatch(body.config_overrides);
    if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });
    const cleaned = Object.fromEntries(
      Object.entries(body.config_overrides as Record<string, unknown>).filter(([, v]) => v !== null),
    );
    if (
      cleaned.publish_swa_actor === "on" &&
      !(typeof cleaned.swa_scale === "number" && Number.isSafeInteger(cleaned.swa_scale) && cleaned.swa_scale >= 1)
    ) {
      return Response.json({ error: "config_overrides.publish_swa_actor requires swa_scale >= 1" }, { status: 400 });
    }
    const reqVer = requiredClientVersionForOverrides(cleaned);
    if (reqVer > 0) {
      const minVer =
        (await env.DB.prepare("SELECT min_client_version FROM service_settings WHERE id = 1").first<number>("min_client_version")) ?? 0;
      if (minVer < reqVer) {
        return Response.json({ error: "client_upgrade_required" }, { status: 409 });
      }
    }
    overrides = JSON.stringify(cleaned);
  }
  const db=env.DB;
  const create = db.prepare(`INSERT INTO training_runs (
     id,title,game,arm,seed,status,priority,current_round,target_rounds,samples_per_round,reuse,milestone_interval,max_model_lag_rounds,
     config_overrides_json,created_by,created_at,updated_at,total_evals,total_games,total_rows,total_flops,total_samples_trained)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(runId,title,game,arm,seed,history?"paused":"active",priority,
       history?.round??0,targetRounds,samples,reuse,milestoneInterval,maxLag,overrides,admin.id,nowIso,nowIso,
       history?.total_evals??0,history?.total_games??0,history?.total_rows??0,history?.total_flops??0,history?.samples_trained??0);
  const stmts=[create];
  if(history) {
    stmts.push(db.prepare("INSERT INTO run_imports(run_id,round,total_evals,total_games,total_rows,total_flops,samples_trained) VALUES(?,?,?,?,?,?,?)")
      .bind(runId,history.round,history.total_evals,history.total_games,history.total_rows,history.total_flops,history.samples_trained));
    if(history.metrics.length) stmts.push(db.prepare(`INSERT INTO round_metrics(run_id,round,evals_added,total_evals,games_added,rows_added,
      flops_added,total_flops,loss_total,loss_policy,loss_value,wall_sec,created_at)
      SELECT ?1,value->>'$.round',0,value->>'$.total_evals',0,0,0,0,value->>'$.loss_total',value->>'$.loss_policy',value->>'$.loss_value',
        COALESCE(value->>'$.wall_sec',0),value->>'$.created_at' FROM json_each(?2)`).bind(runId,JSON.stringify(history.metrics)));
  }
  stmts.push(auditStatement(db,admin,"admin.run.create","training_run",runId,{game,arm,target_rounds:targetRounds,...(history?{import_round:history.round}:{})}));
  await db.batch(stmts);
  const created = await db.prepare("SELECT * FROM training_runs WHERE id=?").bind(runId).first();
  return Response.json({ run: created }, { status: 201 });
}

/** 训练线运行中可改的配置，和客户端认得的覆盖项一致；写错一个字，所有机器都会拒绝这条线。 */
const OVERRIDE_NUMBERS = [
  "n_parallel_sp",
  "n_evals_full",
  "n_evals_fast",
  "max_considered_actions",
  "root_buf_cap",
  "lr_decay_rounds",
  "eval_mcts_evals",
  "eval_pairs",
  "swa_scale",
];
const OVERRIDE_WORDS = ["compile_eval", "compile_train", "grad_checkpoint", "publish_swa_actor"];
const V15_OVERRIDES = ["swa_scale", "publish_swa_actor"];
const V22_OVERRIDES = ["max_considered_actions", "n_evals_fast"];

export function requiredClientVersionForOverrides(overrides: Record<string, unknown>): number {
  let req = 0;
  for (const [key, v] of Object.entries(overrides)) {
    if (v === null || v === undefined) continue;
    if (V22_OVERRIDES.includes(key)) req = Math.max(req, 22);
    else if (V15_OVERRIDES.includes(key)) req = Math.max(req, 15);
  }
  return req;
}

function overrideRequiredVersionSql(expr: string): string {
  return `(CASE
    WHEN json_type(${expr}, '$.max_considered_actions') IS NOT NULL
      OR json_type(${expr}, '$.n_evals_fast') IS NOT NULL THEN 22
    WHEN json_type(${expr}, '$.swa_scale') IS NOT NULL
      OR json_type(${expr}, '$.publish_swa_actor') IS NOT NULL THEN 15
    ELSE 0
  END)`;
}
const PATCH_FIELDS = [
  "status",
  "priority",
  "milestone_interval",
  "target_rounds",
  "max_model_lag_rounds",
  "samples_per_round",
  "reuse",
  "config_overrides",
  "auto_scale_budget",
  "auto_budget_consecutive_k",
  "auto_budget_max_evals",
  "auto_budget_probe_pairs",
];

/** 合并进现有覆盖项的 JSON（null 表示删掉该项），不合法时返回错误说明。 */
function overridePatch(value: unknown): { json: string; requiredClientVersion: number } | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "config_overrides must be an object" };
  let requiredClientVersion = 0;
  for (const [key, v] of Object.entries(value)) {
    if (v === null) continue;
    const validNum =
      key === "root_buf_cap" ? (v === 0 || Number(v) >= 16)
      : key === "swa_scale" ? Number(v) >= 0
      : key === "max_considered_actions" ? Number(v) >= 2
      : Number(v) >= 1;
    const validWord =
      key === "publish_swa_actor" ? (v === "on" || v === "off")
      : typeof v === "string" && v.length > 0;
    if (OVERRIDE_NUMBERS.includes(key) ? !(typeof v === "number" && Number.isSafeInteger(v) && validNum)
      : !OVERRIDE_WORDS.includes(key) || !validWord) {
      return { error: OVERRIDE_NUMBERS.includes(key) || OVERRIDE_WORDS.includes(key) ? `config_overrides.${key} is invalid` : `Unknown config override: ${key}` };
    }
    if (V22_OVERRIDES.includes(key)) requiredClientVersion = Math.max(requiredClientVersion, 22);
    else if (V15_OVERRIDES.includes(key)) requiredClientVersion = Math.max(requiredClientVersion, 15);
  }
  return { json: JSON.stringify(value), requiredClientVersion };
}

export async function handleAdminPatchRun(
  env: Env,
  admin: Identity,
  runId: string,
  body: Record<string, unknown>,
) {
  const unknown = Object.keys(body).find((k) => !PATCH_FIELDS.includes(k));
  if (unknown) {
    return Response.json({ error: `Unknown run parameter: ${unknown}` }, { status: 400 });
  }
  const status =
    body.status === undefined
      ? null
      : ["active", "paused", "completed", "archived"].includes(String(body.status))
        ? String(body.status)
        : "INVALID";
  if (status === "INVALID") {
    return Response.json({ error: "Invalid run status" }, { status: 400 });
  }
  const priority =
    body.priority === undefined ? null : Math.floor(Number(body.priority));
  if (priority !== null && !Number.isFinite(priority)) {
    return Response.json({ error: "priority must be a number" }, { status: 400 });
  }
  const interval = body.milestone_interval;
  if (interval !== undefined && (typeof interval !== "number" || !Number.isSafeInteger(interval) || interval < 1)) {
    return Response.json({ error: "milestone_interval must be a positive integer" }, { status: 400 });
  }
  const targetRounds = body.target_rounds;
  if (targetRounds !== undefined && (typeof targetRounds !== "number" || !Number.isSafeInteger(targetRounds) || targetRounds < 0)) {
    return Response.json({ error: "target_rounds must be a non-negative integer" }, { status: 400 });
  }
  const maxLag = body.max_model_lag_rounds;
  if (maxLag !== undefined && (typeof maxLag !== "number" || !Number.isSafeInteger(maxLag) || maxLag < 0)) {
    return Response.json({ error: "max_model_lag_rounds must be a non-negative integer" }, { status: 400 });
  }
  const samples = body.samples_per_round;
  if (samples !== undefined && (typeof samples !== "number" || !Number.isSafeInteger(samples) || samples < 512)) {
    return Response.json({ error: "samples_per_round must be an integer >= 512" }, { status: 400 });
  }
  const reuse = body.reuse;
  if (reuse !== undefined && (typeof reuse !== "number" || !Number.isSafeInteger(reuse) || reuse < 1)) {
    return Response.json({ error: "reuse must be a positive integer" }, { status: 400 });
  }
  const autoScaleBudget = body.auto_scale_budget;
  if (autoScaleBudget !== undefined && typeof autoScaleBudget !== "boolean") {
    return Response.json({ error: "auto_scale_budget must be a boolean" }, { status: 400 });
  }
  const consecutiveK = body.auto_budget_consecutive_k;
  if (
    consecutiveK !== undefined &&
    consecutiveK !== null &&
    (typeof consecutiveK !== "number" || !Number.isSafeInteger(consecutiveK) || consecutiveK < 1 || consecutiveK > 10)
  ) {
    return Response.json({ error: "auto_budget_consecutive_k must be null or an integer in 1..10" }, { status: 400 });
  }
  const maxEvals = body.auto_budget_max_evals;
  if (
    maxEvals !== undefined &&
    maxEvals !== null &&
    (typeof maxEvals !== "number" || !Number.isSafeInteger(maxEvals) || maxEvals < 17 || maxEvals > 1025)
  ) {
    return Response.json({ error: "auto_budget_max_evals must be null or an integer in 17..1025" }, { status: 400 });
  }
  const probePairs = body.auto_budget_probe_pairs;
  if (probePairs !== undefined && probePairs !== null) {
    if (typeof probePairs !== "number" || !Number.isSafeInteger(probePairs) || probePairs < DEFAULT_MIN_HORIZONTAL_PAIRS) {
      return Response.json(
        { error: `auto_budget_probe_pairs must be null or an integer >= ${DEFAULT_MIN_HORIZONTAL_PAIRS}` },
        { status: 400 },
      );
    }
  }
  if (autoScaleBudget === true || typeof probePairs === "number") {
    const runGame = await env.DB.prepare("SELECT game FROM training_runs WHERE id = ?").bind(runId).first<{ game: string }>();
    if (!runGame) return Response.json({ error: "Run not found" }, { status: 404 });
    if (autoScaleBudget === true && !supportsBudgetProbe(runGame.game)) {
      return Response.json({ error: `auto_scale_budget is not supported for ${runGame.game}` }, { status: 400 });
    }
    if (typeof probePairs === "number") {
      const limit = maxProbePairs(runGame.game);
      if (probePairs > limit) {
        return Response.json(
          { error: `auto_budget_probe_pairs must be <= ${limit} for ${runGame.game}` },
          { status: 400 },
        );
      }
    }
  }
  const overrides = body.config_overrides === undefined ? null : overridePatch(body.config_overrides);
  if (overrides && "error" in overrides) return Response.json({ error: overrides.error }, { status: 400 });
  const postOverridesExpr = "CASE WHEN ?6 IS NULL THEN config_overrides_json ELSE json_patch(config_overrides_json, ?6) END";
  const postReqVerExpr = overrideRequiredVersionSql(postOverridesExpr);
  const diagPostOverridesExpr = "CASE WHEN ?3 IS NULL THEN config_overrides_json ELSE json_patch(config_overrides_json, ?3) END";
  const diagReqVerExpr = overrideRequiredVersionSql(diagPostOverridesExpr);
  const nowIso = new Date().toISOString();
  const [edit] = await env.DB.batch([env.DB.prepare(
    `UPDATE training_runs SET status = CASE WHEN ?1 = 'active' AND verification_pause_reason IS NOT NULL
        AND COALESCE(?7, target_rounds) > 0 AND current_round >= COALESCE(?7, target_rounds) THEN 'completed' ELSE COALESCE(?1,status) END,
       verification_pause_reason = CASE WHEN ?1 IN ('active','completed') THEN NULL ELSE verification_pause_reason END,
       priority = COALESCE(?2, priority), milestone_interval = COALESCE(?5, milestone_interval), updated_at = ?3,
       config_overrides_json = ${postOverridesExpr},
       target_rounds = COALESCE(?7, target_rounds),
       max_model_lag_rounds = COALESCE(?8, max_model_lag_rounds),
       samples_per_round = COALESCE(?9, samples_per_round),
       reuse = COALESCE(?10, reuse),
       auto_scale_budget = COALESCE(?11, auto_scale_budget),
       auto_budget_consecutive_k = CASE WHEN ?12 = 1 THEN ?13 ELSE auto_budget_consecutive_k END,
       auto_budget_max_evals = CASE WHEN ?14 = 1 THEN ?15 ELSE auto_budget_max_evals END,
       auto_budget_probe_pairs = CASE WHEN ?16 = 1 THEN ?17 ELSE auto_budget_probe_pairs END,
       budget_changed_round = CASE WHEN ?6 IS NOT NULL
         AND COALESCE(json_extract(json_patch(config_overrides_json, ?6), '$.n_evals_full'), 32)
             IS NOT COALESCE(json_extract(config_overrides_json, '$.n_evals_full'), 32)
         THEN current_round ELSE budget_changed_round END,
       resume_requested_at = CASE WHEN
         (?6 IS NOT NULL AND json(json_patch(config_overrides_json, ?6)) IS NOT json(config_overrides_json))
         OR (?8 IS NOT NULL AND ?8 <> max_model_lag_rounds)
         OR (?9 IS NOT NULL AND ?9 <> samples_per_round)
         OR (?10 IS NOT NULL AND ?10 <> reuse)
         THEN '1970-01-01T00:00:00.000Z' ELSE resume_requested_at END,
       config_patched_at = CASE WHEN
         (?6 IS NOT NULL AND json(json_patch(config_overrides_json, ?6)) IS NOT json(config_overrides_json))
         OR (?8 IS NOT NULL AND ?8 <> max_model_lag_rounds)
         OR (?9 IS NOT NULL AND ?9 <> samples_per_round)
         OR (?10 IS NOT NULL AND ?10 <> reuse)
         THEN ?3 ELSE config_patched_at END
     WHERE id = ?4 AND (?1 IS NULL OR ?1 IN ('paused','archived') OR latest_resume_round>0 OR
       NOT EXISTS(SELECT 1 FROM run_imports WHERE run_id=?4)) AND (?1 IS NULL OR ?1='archived' OR status<>'archived' OR (restore_blocked=0 AND NOT EXISTS
       (SELECT 1 FROM uploads WHERE run_id=?4 AND deleting=1))) AND (?1 IS NULL OR ?1 NOT IN ('active','completed') OR verification_pause_reason IS NULL OR
       (SELECT opened_at FROM verification_gate WHERE id=1) IS NULL)
       AND (?7 IS NULL OR ?7 = 0 OR ?7 > MAX(current_round, COALESCE((SELECT MAX(l.model_round) FROM task_leases l WHERE l.run_id = training_runs.id AND l.role = 'learner' AND COALESCE(l.task_kind, json_extract(l.payload_json, '$.kind')) = 'learn_round' AND l.status = 'leased' AND l.expires_at > ?3), 0)))
       AND (?6 IS NULL
         OR COALESCE(json_extract(json_patch(config_overrides_json, ?6), '$.publish_swa_actor'), '') <> 'on'
         OR (COALESCE(json_type(json_patch(config_overrides_json, ?6), '$.swa_scale'), '') = 'integer'
             AND COALESCE(json_extract(json_patch(config_overrides_json, ?6), '$.swa_scale'), 0) >= 1))
       AND ((?6 IS NULL AND (?1 IS NULL OR ?1 <> 'active'))
         OR ${postReqVerExpr} = 0
         OR (SELECT min_client_version FROM service_settings WHERE id = 1) >= ${postReqVerExpr})
       AND ((?6 IS NULL AND ?8 IS NULL AND ?9 IS NULL AND ?10 IS NULL)
         OR ((session_id IS NULL OR COALESCE((SELECT json_extract(capabilities_json, '$.client_version') FROM worker_nodes WHERE id = training_runs.session_node), 0) >= MAX(10, ${postReqVerExpr}))
           AND NOT EXISTS (
             SELECT 1 FROM task_leases l JOIN worker_nodes wn ON wn.id = l.node_id
             WHERE l.run_id = training_runs.id AND l.role = 'learner' AND COALESCE(l.task_kind, json_extract(l.payload_json, '$.kind')) = 'learn_round'
               AND l.status = 'leased' AND l.expires_at > ?3 AND COALESCE(json_extract(wn.capabilities_json, '$.client_version'), 0) < MAX(10, ${postReqVerExpr})
           )))`,
  ).bind(
    status, priority, nowIso, runId, interval ?? null, overrides?.json ?? null, targetRounds ?? null,
    maxLag ?? null, samples ?? null, reuse ?? null,
    autoScaleBudget === undefined ? null : Number(autoScaleBudget),
    consecutiveK === undefined ? 0 : 1, consecutiveK ?? null,
    maxEvals === undefined ? 0 : 1, maxEvals ?? null,
    probePairs === undefined ? 0 : 1, probePairs ?? null,
  ),
    auditStatement(env.DB, admin, "admin.run.patch", "training_run", runId, body, true)]);
  if (!edit.meta.changes) {
    const exists = await env.DB.prepare(
      `SELECT id, status, restore_blocked, current_round,
         (latest_resume_round = 0 AND EXISTS(SELECT 1 FROM run_imports WHERE run_id = training_runs.id)) AS import_pending,
         MAX(current_round, COALESCE((SELECT MAX(l.model_round) FROM task_leases l WHERE l.run_id = training_runs.id AND l.role = 'learner' AND COALESCE(l.task_kind, json_extract(l.payload_json, '$.kind')) = 'learn_round' AND l.status = 'leased' AND l.expires_at > ?1), 0)) AS leased_round,
         (?3 IS NOT NULL AND COALESCE(json_extract(json_patch(config_overrides_json, ?3), '$.publish_swa_actor'), '') = 'on'
           AND NOT (COALESCE(json_type(json_patch(config_overrides_json, ?3), '$.swa_scale'), '') = 'integer'
             AND COALESCE(json_extract(json_patch(config_overrides_json, ?3), '$.swa_scale'), 0) >= 1)) AS swa_invalid,
         (SELECT min_client_version FROM service_settings WHERE id = 1) AS min_client_version,
         ${diagReqVerExpr} AS required_client_version,
         ((session_id IS NOT NULL AND COALESCE((SELECT json_extract(capabilities_json, '$.client_version') FROM worker_nodes WHERE id = training_runs.session_node), 0) < MAX(10, ${diagReqVerExpr}))
           OR EXISTS(SELECT 1 FROM task_leases l JOIN worker_nodes wn ON wn.id = l.node_id WHERE l.run_id = training_runs.id AND l.role = 'learner' AND COALESCE(l.task_kind, json_extract(l.payload_json, '$.kind')) = 'learn_round' AND l.status = 'leased' AND l.expires_at > ?1 AND COALESCE(json_extract(wn.capabilities_json, '$.client_version'), 0) < MAX(10, ${diagReqVerExpr}))) AS legacy_session_learner
       FROM training_runs WHERE id = ?2`,
    ).bind(nowIso, runId, overrides?.json ?? null)
      .first<{id:string;status:string;restore_blocked:number;current_round:number;import_pending:number;leased_round:number;swa_invalid:number;min_client_version:number;required_client_version:number;legacy_session_learner:number}>();
    if (!exists) return Response.json({ error: "Run not found" }, { status: 404 });
    if (exists.swa_invalid) {
      return Response.json({ error: "config_overrides.publish_swa_actor requires swa_scale >= 1" }, { status: 400 });
    }
    if (exists.import_pending && (status==="active"||status==="completed")) return Response.json({error:"import_pending"},{status:409});
    if (exists.status === "archived" && status && status !== "archived") {
      return Response.json({ error: exists.restore_blocked ? "archived_run_unrecoverable" : "storage_cleanup_in_progress" }, {status:409});
    }
    // 学习预领时可能有两轮在途，目标轮数必须大于在途的最高一轮。
    if (targetRounds !== undefined && targetRounds > 0 && targetRounds <= exists.leased_round) {
      return Response.json({ error: "target_rounds_already_reached" }, { status: 409 });
    }
    if ((overrides !== null || status === "active") && exists.required_client_version > 0 && exists.min_client_version < exists.required_client_version) {
      return Response.json({ error: "client_upgrade_required" }, { status: 409 });
    }
    if ((overrides !== null || maxLag !== undefined || samples !== undefined || reuse !== undefined) && exists.legacy_session_learner) {
      return Response.json({ error: "learner_client_upgrade_required" }, { status: 409 });
    }
    return Response.json({ error: "verification_gate_open" }, { status: 409 });
  }
  return Response.json({ ok: true });
}

export async function handleAdminNodeQuarantine(
  env: Env,
  admin: Identity,
  nodeId: string,
  quarantine: boolean,
) {
  const db = env.DB;
  const stmts: D1PreparedStatement[] = [];
  // 解除账号限制与确认节点停用会分别触发名下节点恢复或隔离级联，见 docs/d1-triggers.md。
  if (!quarantine) stmts.push(db.prepare(
    `UPDATE user_profiles SET verification_reason=NULL, verification_review=NULL, verification_node=NULL, evidence=0
     WHERE role <> 'admin' AND (verification_reason IS NOT NULL OR verification_review IS NOT NULL)
     AND user_id=(SELECT user_id FROM worker_nodes WHERE id=?)`,
  ).bind(nodeId));
  stmts.push(db.prepare(
    `UPDATE worker_nodes SET status=?1, current_run_id=NULL, current_role=NULL, verification_review=NULL,
       verification_reason=CASE WHEN ?1='idle' THEN NULL ELSE COALESCE(verification_reason, verification_review) END,
       evidence=CASE WHEN ?1='idle' THEN 0 ELSE evidence END WHERE id=?2`,
  ).bind(quarantine ? "quarantined" : "idle", nodeId), auditStatement(db, admin, "admin.node.quarantine", "worker_node", nodeId, { quarantined: quarantine }, true));
  const rows = await db.batch(stmts);
  if (!rows.at(-2)!.meta.changes) return Response.json({ error: "Node not found" }, { status: 404 });
  return Response.json({ ok: true });
}

/** 公告只增不改：没有编辑和删除接口，写错了就再发一条更正。 */
export async function handleAdminCreateNotice(
  env: Env,
  admin: Identity,
  runId: string,
  body: { kind?: unknown; body?: unknown; round?: unknown; occurred_at?: unknown },
) {
  const text = typeof body.body === "string" ? body.body.trim() : "";
  if (!text || text.length > 2000) {
    return Response.json({ error: "body must be 1..2000 characters" }, { status: 400 });
  }
  const kind = (body.kind ?? "note") as NoticeKind;
  if (!NOTICE_KINDS.includes(kind)) {
    return Response.json({ error: `kind must be one of ${NOTICE_KINDS.join(", ")}` }, { status: 400 });
  }
  const round = body.round === undefined || body.round === null ? null : Number(body.round);
  if (round !== null && (!Number.isInteger(round) || round < 0)) {
    return Response.json({ error: "round must be a non-negative integer" }, { status: 400 });
  }
  const nowIso = new Date().toISOString();
  let occurredAt = nowIso;
  if (body.occurred_at !== undefined && body.occurred_at !== null) {
    const t = new Date(String(body.occurred_at)).getTime();
    if (!Number.isFinite(t) || t > Date.now() + 60_000) {
      return Response.json({ error: "occurred_at must be a past ISO timestamp" }, { status: 400 });
    }
    occurredAt = new Date(t).toISOString();
  }
  const run = await env.DB.prepare(`SELECT id FROM training_runs WHERE id = ?`).bind(runId).first();
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });

  const notice = await env.DB.prepare(
    `INSERT INTO run_notices (run_id, kind, round, body, author_user_id, occurred_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     RETURNING id, run_id, kind, round, body, occurred_at, created_at`,
  )
    .bind(runId, kind, round, text, admin.id, occurredAt, nowIso)
    .first();
  await writeAudit(env.DB, admin, "admin.notice.create", "training_run", runId, { kind, round });
  return Response.json({ notice }, { status: 201 });
}


export async function releaseVerificationGate(env: Env, admin: Identity) {
  const db = env.DB;
  const [edit, , held] = await db.batch([
    db.prepare("UPDATE verification_gate SET observed_since=?, opened_at=NULL, reason=NULL WHERE id=1 AND opened_at IS NOT NULL")
      .bind(new Date().toISOString()),
    auditStatement(db, admin, "admin.verification.release", "verification_gate", "1", null, true),
    db.prepare(`SELECT verification_node AS node_id, user_id, verification_review AS reason FROM user_profiles
                WHERE role <> 'admin' AND verification_review IS NOT NULL UNION ALL
                SELECT n.id AS node_id, n.user_id, n.verification_review AS reason FROM worker_nodes n JOIN user_profiles p ON p.user_id=n.user_id
                WHERE p.role='admin' AND n.verification_review IS NOT NULL`),
  ]);
  return edit.meta.changes ? Response.json({ pending_review: held.results }) : Response.json({ error: "gate_not_open" }, { status: 409 });
}

export async function retryEvaluation(env: Env, admin: Identity, id: number) {
  const [parentEdit, , sliceEdit] = await env.DB.batch([
    env.DB.prepare("UPDATE eval_results SET rejections=0 WHERE id=? AND status='pending' AND rejections>=3").bind(id),
    auditStatement(env.DB, admin, "admin.eval.retry", "evaluation", String(id), null, true),
    env.DB.prepare("UPDATE eval_slices SET rejections=0 WHERE evaluation_id=? AND status='pending' AND rejections>=3").bind(id),
    auditStatement(env.DB, admin, "admin.eval.retry", "evaluation", String(id), null, true),
  ]);
  return (parentEdit.meta.changes || sliceEdit.meta.changes)
    ? Response.json({ ok: true })
    : Response.json({ error: "evaluation_not_blocked" }, { status: 409 });
}

export async function releaseVerifiedAccount(env: Env, admin: Identity, id: string) {
  const db = env.DB;
  // release_account_verification 同步清零名下所有节点的证据，见 docs/d1-triggers.md。
  const [edit] = await db.batch([
    db.prepare(`UPDATE user_profiles SET verification_reason=NULL, verification_review=NULL, verification_node=NULL, evidence=0
      WHERE user_id=? AND role <> 'admin' AND (verification_reason IS NOT NULL OR verification_review IS NOT NULL)`).bind(id),
    auditStatement(db, admin, "admin.account.verification.release", "user", id, null, true),
  ]);
  return edit.meta.changes ? Response.json({ ok: true }) : Response.json({ error: "account_not_held" }, { status: 409 });
}

const NODE_ROLES = ["actor", "evaluator", "learner"];

/** 限制一台机器能做哪些活（roles 为允许的角色，null 取消限制）。不改机器自己申报的角色，只在派任务时取交集。 */
export async function handleAdminNodeRoles(env: Env, admin: Identity, nodeId: string, body: unknown) {
  const roles = (body as { roles?: unknown } | null)?.roles;
  if (roles !== null && (!Array.isArray(roles) || !roles.every((r) => NODE_ROLES.includes(r as string)) || new Set(roles).size !== roles.length)) {
    return Response.json({ error: `roles must be null or distinct values from ${NODE_ROLES.join(", ")}` }, { status: 400 });
  }
  const value = roles === null ? null : JSON.stringify(roles);
  const [res] = await env.DB.batch([
    env.DB.prepare("UPDATE worker_nodes SET admin_roles_json=?1 WHERE id=?2").bind(value, nodeId),
    auditStatement(env.DB, admin, "admin.node.roles", "worker_node", nodeId, { roles }, true),
  ]);
  if (!res.meta.changes) return Response.json({ error: "Node not found" }, { status: 404 });
  return Response.json({ ok: true, node_id: nodeId, roles });
}
