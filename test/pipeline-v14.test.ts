import { describe, expect, it } from "vitest";
import { cleanTimings, overviewTelemetry, timingFields } from "../src/telemetry";
import { checkUploads, type LeaseRef } from "../src/uploads";
import { putBlob, requestUpload, upload, type TestNode } from "./helpers";
import { complete, lease, learnReport, learnRound, playShard, prepareRound, setup, verdict, type Ctx, type Lease } from "./training";

const V14 = { client_version: 14 };
const AUDITOR = { client_version: 14, python_available: true };

async function pipelineSetup(run: Record<string, unknown> = {}) {
  const s = await setup({ milestone_interval: 100, ...run });
  const reg = (name: string, roles: string[], caps: Record<string, unknown>) => s.node(name, roles, [], undefined, undefined, undefined, caps);
  return { ...s, reg, learner: await reg("learner", ["learner"], V14), actor: await reg("actor", ["actor", "evaluator"], V14) };
}
const row = (ctx: Ctx, table: "selfplay_shards" | "task_leases" | "training_runs", id: string) =>
  ctx.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<any>();
const protection = (ctx: Ctx, id: string) => ctx.env.DB.prepare("SELECT protection FROM storage_files WHERE id = ?").bind(id).first<string | null>("protection");
const node = (ctx: Ctx, id: string) => ctx.env.DB.prepare("SELECT * FROM worker_nodes WHERE id = ?").bind(id).first<any>();
const poll = (ctx: Ctx, n: TestNode, body: Record<string, unknown>) =>
  ctx.request("/api/v1/tasks/lease", { key: n.key, body: { node_id: n.nodeId, games: [], live_sessions: n.sessions ?? [], ...body } });

/** 对弈机交一份分片，学习节点吸收它。 */
async function learnShard(ctx: Ctx, learner: TestNode, actor: TestNode) {
  await playShard(ctx, actor);
  const l = (await lease(ctx, learner, "learner"))!;
  await prepareRound(ctx, learner, l);
  expect((await complete(ctx, learner, l.lease_id, learnReport(l))).status).toBe(200);
  return l;
}

describe("verification timing", () => {
  it("accepts the root forward pass as its own verification phase", () => {
    const t = cleanTimings({ total: 10, train: 4, self_check: 0.5, verify: { replay: 1, forward: 2, recompute: 1.5, research: 0.5, bogus: 9 } })!;
    expect(t.verify).toEqual({ replay: 1, forward: 2, recompute: 1.5, research: 0.5 });
    expect(timingFields(t)).toMatchObject({ verify: { replay: 1, forward: 2, recompute: 1.5, research: 0.5 }, other: 0.5 });
    const overview = overviewTelemetry(JSON.stringify({ learner: { node_id: "n", versions: {}, wait_reason: null, timings: t }, actors: [], before_learning: 0 }));
    expect(overview!.phases).toMatchObject({ verify: 5.5, train: 4, other: 0.5 });
    // 旧客户端把根前向算进 recompute，合计不变。
    expect(timingFields(cleanTimings({ total: 10, verify: { replay: 1, recompute: 3.5 } }))).toMatchObject({ verify: { forward: null }, other: 5.5 });
  });

  it("excludes overlapped outgoing transfer from phases.transfer on background-delivered rounds", () => {
    const withDownload = cleanTimings({
      total: 25,
      verify: { replay: 1 },
      train: 19,
      download: 0.4,
      decompress: 0.6,
      compress: 1.2,
      upload_grant: 0.8,
      upload: 1.0,
    })!;
    expect(overviewTelemetry(JSON.stringify({
      learner: { node_id: "n", versions: {}, wait_reason: null, timings: withDownload },
      actors: [],
      before_learning: 0,
      background_delivery: true,
    }))!.phases).toEqual({
      wait: 0,
      verify: 1,
      train: 19,
      transfer: 1,
      other: 1,
      background_transfer: 3,
    });

    const cachedInput = cleanTimings({
      total: 24,
      verify: { replay: 0.5 },
      train: 20,
      compress: 1.5,
      upload: 1.5,
    })!;
    expect(overviewTelemetry(JSON.stringify({
      learner: { node_id: "n", versions: {}, wait_reason: null, timings: cachedInput },
      actors: [],
      before_learning: 0,
      background_delivery: true,
    }))!.phases).toEqual({
      wait: 0,
      verify: 0.5,
      train: 20,
      transfer: 0,
      other: 0.5,
      background_transfer: 3,
    });
  });
});

describe("artifact checks", () => {
  it("heads every registered file in parallel, deletes every size mismatch and reports problems in a stable order", async () => {
    const { ctx, run, learner } = await pipelineSetup();
    const l = (await lease(ctx, learner, "learner"))!;
    for (const kind of ["actor_model", "resume"]) expect((await requestUpload(ctx, learner, l.lease_id, kind, `${kind}-content`)).status).toBe(201);
    const keys = (await ctx.env.DB.prepare("SELECT object_key FROM uploads WHERE lease_id = ?").bind(l.lease_id).all<{ object_key: string }>()).results;
    for (const { object_key } of keys) await ctx.env.ARTIFACT_BUCKET.put(object_key, "a different size from the declared one");
    const ref: LeaseRef = { id: l.lease_id, run_id: run.id, role: "learner", model_round: 1, milestone: null };
    const first = await checkUploads(ctx.env, ref, ["actor_model"]) as { error: { error: string; kind: string } };
    expect(first.error.error).toBe("artifact_size_mismatch");
    for (const { object_key } of keys) expect(await ctx.env.ARTIFACT_BUCKET.head(object_key)).toBeNull();
    expect(await checkUploads(ctx.env, ref, ["actor_model"])).toEqual({ error: { error: "missing_artifact", kind: first.error.kind } });
  });
});

describe("actor background finalizer", () => {
  it("keeps the finalizing actor lease alive while granting the next one", async () => {
    const { ctx, admin, learner, actor } = await pipelineSetup({ samples_per_round: 65536 });
    await learnRound(ctx, learner);
    const first = (await lease(ctx, actor, "actor"))!;
    const next = (await (await poll(ctx, actor, { roles: ["actor"], finalizing_lease_id: first.lease_id })).json() as any).lease;
    expect(next.payload.kind).toBe("self_play_batch");
    expect(await row(ctx, "task_leases", first.lease_id)).toMatchObject({ status: "leased" });
    expect((await node(ctx, actor.nodeId)).current_lease_id).toBe(next.lease_id);
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM task_leases WHERE user_id = ? AND status = 'leased'").bind(admin.user.id).first("n")).toBe(2);
    // 后台收尾在新任务开始后才交上一份分片。
    await upload(ctx, actor, first.lease_id, "shard", "finalized in the background");
    expect((await complete(ctx, actor, first.lease_id, { kind: "self_play_done", epoch: 0, model_rounds: [1], evals_spent: 1, rows_count: 512 })).status).toBe(200);
    // 不带收尾编号的普通轮询照旧回收本节点手上的租约。
    await poll(ctx, actor, { roles: ["actor"] });
    expect(await row(ctx, "task_leases", next.lease_id)).toMatchObject({ status: "expired" });
  });

  it("never shields a learner lease and rejects a malformed id", async () => {
    const { ctx, learner } = await pipelineSetup();
    const l = (await lease(ctx, learner, "learner"))!;
    await poll(ctx, learner, { roles: ["learner"], finalizing_lease_id: l.lease_id });
    expect(await row(ctx, "task_leases", l.lease_id)).toMatchObject({ status: "expired" });
    const bad = await poll(ctx, learner, { roles: ["learner"], finalizing_lease_id: 5 });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_finalizing_lease_id" });
    const piggyback = await ctx.request(`/api/v1/tasks/${l.lease_id}/complete`, { key: learner.key, body: { node_id: learner.nodeId,
      report: { kind: "learn_done" }, next: { node_id: learner.nodeId, roles: ["learner"], games: [], finalizing_lease_id: { id: 1 } } } });
    expect(piggyback.status).toBe(400);
  });
});

describe("sidecar shard audit", () => {
  it("defers trusted shards to an evaluator and settles a passed audit without crediting twice", async () => {
    const { ctx, reg, learner, actor } = await pipelineSetup();
    const auditor = await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    const l = await learnShard(ctx, learner, actor);
    const [shard] = l.payload.shards;
    expect(shard.audit).toBe("deferred");
    const before = await row(ctx, "selfplay_shards", shard.shard_id);
    expect(before).toMatchObject({ status: "consumed", consumed_in_round: 2, audit_status: "pending", credited: 1, log_e: null });
    expect(await protection(ctx, before.object_key)).toBe("pending_audit");
    const credit = await ctx.env.DB.prepare("SELECT evals_contributed, games_contributed FROM worker_nodes WHERE id = ?").bind(actor.nodeId).first();

    const audit = (await lease(ctx, auditor, "evaluator"))!;
    expect(audit.payload).toMatchObject({ kind: "verify_shards", run: { id: l.payload.run.id },
      shards: [{ shard_id: shard.shard_id, model_rounds: [1], check_level: "normal", sha256: shard.sha256 }], verify_models: [{ round: 1 }] });
    expect(await lease(ctx, await reg("auditor-2", ["evaluator"], AUDITOR), "evaluator")).toBeNull();
    const denied = await requestUpload(ctx, auditor, audit.lease_id, "report", "an audit has no artifacts");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "upload_not_allowed_for_task" });
    expect((await complete(ctx, auditor, audit.lease_id, { kind: "verify_shards_done", epoch: 0, wall_sec: 3,
      shard_verdicts: [verdict(shard.shard_id, { outcome: "deferred" })] })).status).toBe(400);

    const done = await complete(ctx, auditor, audit.lease_id, { kind: "verify_shards_done", epoch: 0, wall_sec: 3, self_check_sec: 0.1,
      shard_verdicts: [verdict(shard.shard_id, { log_e: -0.5, max_numeric_ratio: 0.12 })] });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ ok: true, quarantined_shards: [] });
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "consumed", audit_status: "passed", log_e: -0.5, credited: 1 });
    expect(await ctx.env.DB.prepare("SELECT evals_contributed, games_contributed FROM worker_nodes WHERE id = ?").bind(actor.nodeId).first()).toEqual(credit);
    expect((await node(ctx, actor.nodeId)).evidence).toBe(-0.5);
    expect(await protection(ctx, before.object_key)).not.toBe("pending_audit");
    // 抽检只是核对别人的数据，评测机不算作提交了数据。
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM node_run_speeds WHERE node_id = ?").bind(auditor.nodeId).first("n")).toBe(0);
    expect(await lease(ctx, auditor, "evaluator")).toBeNull();
  });

  it("quarantines a shard that fails the audit, charges its producer and keeps it out of rollback", async () => {
    const { ctx, run, reg, learner, actor } = await pipelineSetup();
    const auditor = await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    const [shard] = (await learnShard(ctx, learner, actor)).payload.shards;
    const audit = (await lease(ctx, auditor, "evaluator"))!;
    const done = await complete(ctx, auditor, audit.lease_id, { kind: "verify_shards_done", epoch: 0, wall_sec: 3,
      shard_verdicts: [verdict(shard.shard_id, { outcome: "rejected", reason_code: "numeric", reason: "审计树数值不符", log_e: 20 })] });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ quarantined_shards: [shard.shard_id] });
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "quarantined", audit_status: "rejected", verdict: "rejected",
      reason_code: "numeric", quarantine_reason: "审计树数值不符", log_e: 20, credited: 1 });
    expect((await node(ctx, actor.nodeId)).evidence).toBe(20);
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM verification_stop_events WHERE node_id = ?").bind(actor.nodeId).first("n")).toBe(1);
    await ctx.env.DB.prepare("UPDATE training_runs SET epoch = epoch + 1, current_round = latest_resume_round, updated_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), run.id).run();
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "quarantined", audit_status: "rejected" });
  });

  it("audits on the learner unless another eligible auditor is online, the backlog is bounded and the learner is new", async () => {
    const { ctx, run, admin, reg, learner, actor } = await pipelineSetup();
    await learnRound(ctx, learner);
    const audits = async () => (await learnShard(ctx, learner, actor)).payload.shards.map((s: any) => s.audit ?? null);
    expect(await audits()).toEqual([null]);
    await reg("learner", ["learner", "evaluator"], AUDITOR); // 占着学习会话的节点轮不到抽检
    expect(await audits()).toEqual([null]);
    await reg("learner", ["learner"], V14);
    await reg("actor", ["actor", "evaluator"], AUDITOR); // 只有生产者自己能审
    expect(await audits()).toEqual([null]);
    const auditor = await reg("auditor", ["evaluator"], AUDITOR);
    const seen = (at: number) => ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at = ? WHERE id = ?").bind(new Date(at).toISOString(), auditor.nodeId).run();
    await seen(Date.now() - 11 * 60_000);
    expect(await audits()).toEqual([null]);
    await seen(Date.now());
    await ctx.env.DB.prepare("UPDATE worker_nodes SET admin_roles_json = '[\"actor\"]' WHERE id = ?").bind(auditor.nodeId).run();
    expect(await audits()).toEqual([null]);
    await ctx.env.DB.prepare("UPDATE worker_nodes SET admin_roles_json = NULL WHERE id = ?").bind(auditor.nodeId).run();
    expect(await audits()).toEqual(["deferred"]);
    // 最老的待抽检超过 60 分钟，或积压满 64 份，就退回同步审计。
    await ctx.env.DB.prepare("UPDATE selfplay_shards SET created_at = ? WHERE audit_status = 'pending'").bind(new Date(Date.now() - 61 * 60_000).toISOString()).run();
    expect(await audits()).toEqual([null]);
    await ctx.env.DB.prepare("UPDATE selfplay_shards SET created_at = ? WHERE audit_status = 'pending'").bind(new Date().toISOString()).run();
    await ctx.env.DB.prepare(`WITH RECURSIVE q(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM q WHERE i < 63)
      INSERT INTO selfplay_shards (id, run_id, node_id, user_id, target_evals, model_round, object_key, sha256, size_bytes, evals_spent,
        games_count, rows_count, status, created_at, settled_at, model_rounds, consumed_in_round, audit_status)
      SELECT 'backlog' || i, ?1, ?2, ?3, 64, 1, 'backlog' || i, 'h', 128, 64, 1, 10, 'consumed', ?4, ?4, '[1]', 1, 'pending' FROM q`)
      .bind(run.id, actor.nodeId, admin.user.id, new Date().toISOString()).run();
    expect(await audits()).toEqual([null]);
    await ctx.env.DB.prepare("DELETE FROM selfplay_shards WHERE id LIKE 'backlog%'").run();
    expect(await audits()).toEqual(["deferred"]);
    await reg("learner", ["learner"], { client_version: 13 });
    expect(await audits()).toEqual([null]);
  });

  it("keeps auditing a completed run and never hands a producer its own shards", async () => {
    const { ctx, run, reg, learner, actor } = await pipelineSetup({ target_rounds: 2 });
    const auditor = await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    expect((await learnShard(ctx, learner, actor)).payload.shards[0].audit).toBe("deferred");
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ status: "completed" });
    const producer = await reg("actor", ["actor", "evaluator"], AUDITOR);
    expect(await lease(ctx, producer, "evaluator")).toBeNull();
    const audit = (await lease(ctx, auditor, "evaluator"))!;
    expect(audit.payload.kind).toBe("verify_shards");
    const beat = await ctx.request(`/api/v1/tasks/${audit.lease_id}/heartbeat`, { key: auditor.key, body: { node_id: auditor.nodeId, evals_done: 0, games_done: 0, sps: 0 } });
    expect(await beat.json()).toMatchObject({ ok: true, cancel: false });
    expect((await complete(ctx, auditor, audit.lease_id, { kind: "verify_shards_done", epoch: 0, wall_sec: 1,
      shard_verdicts: [verdict(audit.payload.shards[0].shard_id)] })).status).toBe(200);
  });

  it("rollback cancels audit leases, requeues later shards for a fresh decision and drops audits whose models are gone", async () => {
    const { ctx, run, admin, reg, learner, actor } = await pipelineSetup();
    const auditor = await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    const [shard] = (await learnShard(ctx, learner, actor)).payload.shards;
    const audit = (await lease(ctx, auditor, "evaluator"))!;
    const now = new Date().toISOString();
    await ctx.env.DB.prepare(`INSERT INTO selfplay_shards (id, run_id, node_id, user_id, target_evals, model_round, object_key, sha256, size_bytes,
        evals_spent, games_count, rows_count, status, created_at, settled_at, model_rounds, consumed_in_round, audit_status)
      VALUES ('orphan', ?1, ?2, ?3, 64, 1, 'orphan', 'h', 128, 64, 1, 10, 'consumed', ?4, ?4, '[7]', 1, 'pending')`)
      .bind(run.id, actor.nodeId, admin.user.id, now).run();
    await ctx.env.DB.prepare("UPDATE training_runs SET epoch = epoch + 1, current_round = latest_resume_round, updated_at = ? WHERE id = ?").bind(now, run.id).run();
    expect(await row(ctx, "task_leases", audit.lease_id)).toMatchObject({ status: "cancelled" });
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "pending", consumed_in_round: null, audit_status: null, epoch: 1 });
    expect(await row(ctx, "selfplay_shards", "orphan")).toMatchObject({ status: "consumed", audit_status: null });
    expect((await complete(ctx, auditor, audit.lease_id, { kind: "verify_shards_done", epoch: 0, wall_sec: 1,
      shard_verdicts: [verdict(shard.shard_id)] })).status).toBe(409);
  });

  it("protects a pending audit's actor models from cleanup until the audit settles", async () => {
    const { ctx, run, reg, learner, actor } = await pipelineSetup();
    await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    const [shard] = (await learnShard(ctx, learner, actor)).payload.shards;
    const model = (await ctx.env.DB.prepare("SELECT id FROM uploads WHERE run_id = ? AND kind = 'actor_model' AND round = 1").bind(run.id).first<string>("id"))!;
    // 去掉存档、锚点和模型滞后窗口的保护，只留下抽检这一条。
    await ctx.env.DB.prepare(`UPDATE training_runs SET latest_resume_key = NULL, latest_resume_round = 100, latest_actor_anchor_key = NULL,
      current_round = 100 WHERE id = ?`).bind(run.id).run();
    expect(await protection(ctx, model)).toBe("pending_audit");
    await ctx.env.DB.prepare("UPDATE selfplay_shards SET audit_status = 'passed' WHERE id = ?").bind(shard.shard_id).run();
    expect(await protection(ctx, model)).toBeNull();
    expect(await protection(ctx, (await row(ctx, "selfplay_shards", shard.shard_id)).object_key)).toBeNull();
  });

  it("orders two-tier shard audits cleanly across milestones, self-play and multiple runs", async () => {
    const { ctx, run, admin, reg, learner, actor } = await pipelineSetup({ samples_per_round: 4096, milestone_interval: 2 });
    const dedicated = await reg("eval-only", ["evaluator"], { ...AUDITOR, external_engines: ["katago"] });
    const hybrid = await reg("hybrid", ["actor", "evaluator"], { ...AUDITOR, external_engines: ["katago"] });
    const leaseRoles = async (n: TestNode, roles: string[]) =>
      ((await (await poll(ctx, n, { roles })).json()) as { lease: Lease | null }).lease;

    // r1 热身 -> r2 达成里程碑 2（eval_results pending）并留下一份延迟抽检分片 s1。
    await learnRound(ctx, learner);
    const [s1] = (await learnShard(ctx, learner, actor)).payload.shards;

    // 1. 超过 15 分钟的积压待审分片排在里程碑评测之前；清完后若紧接着只剩 1 份新鲜零散分片，
    //    不再卡住积压里程碑，专职评测机直接进入里程碑评测。
    await ctx.env.DB.prepare("UPDATE selfplay_shards SET created_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 16 * 60_000).toISOString(), s1.shard_id).run();
    const agedAudit = (await leaseRoles(dedicated, ["evaluator"]))!;
    expect(agedAudit.payload.kind).toBe("verify_shards");
    expect((await complete(ctx, dedicated, agedAudit.lease_id, {
      kind: "verify_shards_done", epoch: 0, wall_sec: 1,
      shard_verdicts: [verdict(s1.shard_id)],
    })).status).toBe(200);

    await learnShard(ctx, learner, actor); // r3：留 1 份新鲜零散分片 s2，不应饿死 milestone 2
    const milestoneEval = (await leaseRoles(dedicated, ["evaluator"]))!;
    expect(milestoneEval.payload).toMatchObject({ kind: "eval_milestone", milestone: 2 });

    // 2. 兼职卡不因零散新分片切去抽检，先拿自对弈；等凑满 8 份再成批切过去抢占清理。
    const hybridPlay = (await leaseRoles(hybrid, ["actor", "evaluator"]))!;
    expect(hybridPlay.payload.kind).toBe("self_play_batch");
    await upload(ctx, hybrid, hybridPlay.lease_id, "shard", "hybrid_p");
    expect((await complete(ctx, hybrid, hybridPlay.lease_id, {
      kind: "self_play_done", epoch: 0, model_rounds: [hybridPlay.payload.model_round],
      evals_spent: hybridPlay.payload.target_evals, rows_count: 128,
    })).status).toBe(200);

    for (let i = 0; i < 7; i++) await playShard(ctx, actor, 128);
    await learnRound(ctx, learner); // absorbs hybrid's shard + actor's 7 shards -> 8 auditable actor shards (s2 + 7)
    const hybridBatchAudit = (await leaseRoles(hybrid, ["actor", "evaluator"]))!;
    expect(hybridBatchAudit.payload.kind).toBe("verify_shards");
    expect(hybridBatchAudit.payload.shards).toHaveLength(8);
    expect((await complete(ctx, hybrid, hybridBatchAudit.lease_id, {
      kind: "verify_shards_done", epoch: 0, wall_sec: 3,
      shard_verdicts: hybridBatchAudit.payload.shards.map((s: any) => verdict(s.shard_id)),
    })).status).toBe(200);

    // 3. 跨训练线场景：A 线留 1 份新鲜零散分片并完结，B 线仍活跃缺棋谱时，
    //    兼职卡优先为活跃 B 线打自对弈，不被 A 线零散抽检打断；B 线暂停后由 audit_tail 兜底清掉 A 线。
    const past = new Date(Date.now() - 11 * 60_000).toISOString();
    await ctx.env.DB.prepare("UPDATE task_leases SET status = 'completed', leased_at = ?1, heartbeat_at = ?1, completed_at = ?1 WHERE id = ?2")
      .bind(past, milestoneEval.lease_id).run();
    await ctx.env.DB.prepare("UPDATE eval_results SET status = 'completed' WHERE run_id = ?").bind(run.id).run();

    await learnShard(ctx, learner, actor); // r5：在 runA 留 1 份新鲜零散分片
    const runARow = await row(ctx, "training_runs", run.id);
    const runBRes = await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { title: "runB", game: "go9", arm: "b3c128", samples_per_round: 4096, milestone_interval: 100 },
    });
    const runB = ((await runBRes.json()) as { run: { id: string } }).run;
    await ctx.env.DB.prepare("UPDATE training_runs SET latest_actor_model_key = ?, latest_actor_model_sha256 = ?, latest_actor_model_size = ?, current_round = ? WHERE id = ?")
      .bind(runARow.latest_actor_model_key, runARow.latest_actor_model_sha256, runARow.latest_actor_model_size, runARow.current_round, runB.id).run();
    await ctx.request(`/api/v1/admin/runs/${run.id}`, { method: "PATCH", cookie: admin.cookie, body: { status: "completed", priority: 10 } });

    const crossRunPlay = (await leaseRoles(hybrid, ["actor", "evaluator"]))!;
    expect(crossRunPlay.payload).toMatchObject({ kind: "self_play_batch", run: { id: runB.id } });
    await ctx.request(`/api/v1/admin/runs/${runB.id}`, { method: "PATCH", cookie: admin.cookie, body: { status: "paused" } });
    await ctx.env.DB.prepare("UPDATE task_leases SET status = 'completed', completed_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), crossRunPlay.lease_id).run();
    const tailAudit = (await leaseRoles(hybrid, ["actor", "evaluator"]))!;
    expect(tailAudit.payload).toMatchObject({ kind: "verify_shards", run: { id: run.id } });
  });
});

async function lookahead(ctx: Ctx, n: TestNode, l: Lease, extra: Record<string, unknown> = {}) {
  const accepted = l.payload.shards.reduce((sum: number, s: any) => sum + s.rows_count, 0);
  const planned = Math.min(l.payload.run.samples_per_round, l.payload.run.sample_credit + accepted * l.payload.run.reuse);
  const res = await ctx.request(`/api/v1/tasks/${l.lease_id}/lookahead`, {
    key: n.key, body: { node_id: n.nodeId, accepted_rows: accepted, planned_samples: planned, ...extra },
  });
  return { status: res.status, body: await res.json() as any };
}

/** 训完一轮：会话前进到目标轮，actor 权重按租约给的锚点传 delta。 */
async function deliver(ctx: Ctx, n: TestNode, l: Lease) {
  l.sessionId = l.payload.session_id ?? crypto.randomUUID();
  n.sessions = [{ run_id: l.payload.run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
  const content = `actor_model_${l.payload.target_round}`;
  const grant = await requestUpload(ctx, n, l.lease_id, "actor_model", content, l.payload.delta_base ? { delta_base_sha256: l.payload.delta_base.sha256 } : {});
  expect(grant.status).toBe(201);
  expect((await putBlob(ctx, await grant.json(), content)).status).toBe(200);
}

/** 热会话上的第 2 轮：第 1 轮传了完整权重做锚点，第 2 轮可以传 delta。 */
async function lookaheadSetup(run: Record<string, unknown> = {}) {
  const s = await pipelineSetup(run);
  await s.ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
  await learnRound(s.ctx, s.learner);
  await playShard(s.ctx, s.actor);
  const parent = (await lease(s.ctx, s.learner, "learner"))!;
  expect(parent.payload).toMatchObject({ target_round: 2, session_id: expect.any(String), delta_base: { round: 1 } });
  return { ...s, parent };
}

describe("learner lookahead", () => {
  it("pre-leases the next round on a hot delta session and delivers both rounds in order", async () => {
    const { ctx, run, admin, reg, learner, actor, parent } = await lookaheadSetup();
    await reg("auditor", ["evaluator"], AUDITOR);
    expect((await lookahead(ctx, learner, parent)).body).toEqual({ lease: null, retry_after_sec: 5, reason: "waiting_for_shards" });
    const second = await playShard(ctx, actor);
    const { status, body } = await lookahead(ctx, learner, parent);
    expect(status).toBe(200);
    const child = body.lease as Lease;
    expect(child.payload).toMatchObject({ kind: "learn_round", from_round: 2, target_round: 3, session_id: parent.payload.session_id,
      sample_credit_from_session: true, upload_resume: false, is_milestone: false, resume_download: null,
      delta_base: parent.payload.delta_base, run: { current_round: 2 } });
    expect(child.payload.shards.map((s: any) => [s.shard_id, s.audit])).toEqual([[second.lease_id, "deferred"]]);
    const stored = await row(ctx, "task_leases", child.lease_id);
    expect(stored).toMatchObject({ model_round: 3, task_kind: "learn_round", role: "learner", status: "leased" });
    expect(JSON.parse(stored.payload_json)).toMatchObject({ predecessor_id: parent.lease_id, delta_base: { round: 1 } });
    expect((await node(ctx, learner.nodeId)).current_lease_id).toBe(child.lease_id);
    expect((await lookahead(ctx, learner, parent)).body.lease.lease_id).toBe(child.lease_id);

    // 两份在途学习租约都从各自之后的分片里预取。
    const third = await playShard(ctx, actor);
    for (const l of [parent, child]) {
      const pre = await (await ctx.request(`/api/v1/tasks/${l.lease_id}/prefetch`, { key: learner.key, body: { node_id: learner.nodeId } })).json() as any;
      expect(pre.shards.map((s: any) => s.shard_id)).toEqual([third.lease_id]);
    }
    // 目标轮数必须超过在途的最高一轮。
    const patch = (target_rounds: number) => ctx.request(`/api/v1/admin/runs/${run.id}`, { method: "PATCH", cookie: admin.cookie, body: { target_rounds } });
    expect((await patch(3)).status).toBe(409);
    expect((await patch(4)).status).toBe(200);
    expect((await patch(0)).status).toBe(200);

    expect(await (await complete(ctx, learner, child.lease_id, learnReport(child))).json()).toEqual({ error: "predecessor_not_completed" });
    await deliver(ctx, learner, parent);
    const submit = (l: Lease, timings: Record<string, unknown>) =>
      ctx.request(`/api/v1/tasks/${l.lease_id}/complete`, {
        key: learner.key,
        body: { node_id: learner.nodeId, report: learnReport(l), timings },
      });
    expect((await submit(parent, {
      total: 25, verify: { replay: 1 }, train: 20, compress: 1.5, upload_grant: 0.5, upload: 1.0,
    })).status).toBe(200);
    // 预领的这轮在上一轮交单前就领到了；用时从上一轮交单算起，等待记为 0。
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE task_leases SET leased_at = ? WHERE id = ?").bind(new Date(Date.now() - 600_000).toISOString(), child.lease_id),
      ctx.env.DB.prepare("UPDATE training_runs SET round_seconds = 100 WHERE id = ?").bind(run.id),
    ]);
    await deliver(ctx, learner, child);
    expect((await submit(child, {
      total: 24, verify: { replay: 1 }, train: 19, download: 0.5, decompress: 0.5, compress: 1.0, upload: 1.5,
    })).status).toBe(200);
    const after = await row(ctx, "training_runs", run.id);
    expect(after).toMatchObject({ current_round: 3, latest_actor_is_delta: 1, latest_actor_anchor_round: 1, session_node: learner.nodeId });
    expect(after.round_seconds).toBeLessThan(80);
    const metrics = await ctx.env.DB.prepare("SELECT telemetry_json FROM round_metrics WHERE run_id = ? AND round = 3").bind(run.id).first<string>("telemetry_json");
    expect(JSON.parse(metrics!).before_learning).toBe(0);
    const timing = await (await ctx.request(`/api/v1/runs/${run.id}/timing`)).json() as any;
    const r2 = timing.rounds.find((r: any) => r.round === 2).phases;
    const r3 = timing.rounds.find((r: any) => r.round === 3).phases;
    expect(r2).toEqual({ wait: expect.any(Number), verify: 1, train: 20, transfer: 0, other: 1, background_transfer: 3 });
    expect(r3).toEqual({ wait: 0, verify: 1, train: 19, transfer: 3.5, other: 0.5 });
    const zoom = await (await ctx.request(`/api/v1/runs/${run.id}/metrics/2/3`)).json() as any;
    expect(zoom.metrics.find((m: any) => m.round === 2).telemetry.phases).toEqual(r2);
    expect(zoom.metrics.find((m: any) => m.round === 3).telemetry.phases).toEqual(r3);
    // 两轮重叠的时间只记一次。
    expect(await ctx.env.DB.prepare("SELECT SUM(seconds) AS s FROM run_usage WHERE run_id = ? AND role = 'learner'").bind(run.id).first<number>("s")).toBeLessThan(60);
    expect(await row(ctx, "selfplay_shards", second.lease_id)).toMatchObject({ status: "consumed", consumed_in_round: 3, audit_status: "pending" });
  });

  it("keeps a session one round ahead while its learn lease is still being delivered", async () => {
    const { ctx, run, learner, parent } = await lookaheadSetup();
    await deliver(ctx, learner, parent);
    const res = await poll(ctx, learner, { roles: ["learner"] });
    const body = await res.json() as any;
    expect(body.lease).toBeNull();
    expect(body).not.toHaveProperty("discard_sessions");
    expect(await row(ctx, "task_leases", parent.lease_id)).toMatchObject({ status: "leased" });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ session_node: learner.nodeId, session_id: parent.payload.session_id });
    expect((await complete(ctx, learner, parent.lease_id, learnReport(parent))).status).toBe(200);
  });

  it("keeps the delivering lease on an unsaved round and gives it up once it expires", async () => {
    const { ctx, run, learner, actor, parent } = await lookaheadSetup();
    await deliver(ctx, learner, parent);
    expect((await complete(ctx, learner, parent.lease_id, learnReport(parent))).status).toBe(200);
    await playShard(ctx, actor);
    const third = (await lease(ctx, learner, "learner"))!;
    await deliver(ctx, learner, third);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 2, latest_resume_round: 1, epoch: 0 });
    const kept = await (await poll(ctx, learner, { roles: ["learner"] })).json() as any;
    expect(kept).not.toHaveProperty("discard_sessions");
    expect(await row(ctx, "task_leases", third.lease_id)).toMatchObject({ status: "leased" });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ epoch: 0, session_node: learner.nodeId });
    // 交付失败、租约过期后，照旧回收、丢弃会话，并从存档恢复。
    await ctx.env.DB.prepare("UPDATE task_leases SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), third.lease_id).run();
    const dropped = await (await poll(ctx, learner, { roles: ["learner"] })).json() as any;
    expect(dropped.discard_sessions).toEqual([run.id]);
    expect(await row(ctx, "task_leases", third.lease_id)).toMatchObject({ status: "expired" });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ epoch: 1, current_round: 1 });
  });

  it("declines to pre-lease a cold round", async () => {
    const { ctx, learner } = await pipelineSetup();
    const first = (await lease(ctx, learner, "learner"))!;
    expect((await lookahead(ctx, learner, first)).body.reason).toBe("session_not_hot");
  });

  it.each([[{ milestone_interval: 3 }, "full_model_round"], [{ target_rounds: 3 }, "final_round"]] as const)(
    "declines when the next round of %o needs a full model or ends training", async (run, reason) => {
      const { ctx, learner, actor, parent } = await lookaheadSetup(run);
      await playShard(ctx, actor);
      expect((await lookahead(ctx, learner, parent)).body.reason).toBe(reason);
    });

  it("declines for old clients, bad counts, pending verifications and, along a chain, other online learners", async () => {
    const { ctx, run, reg, learner, actor, parent } = await lookaheadSetup();
    await playShard(ctx, actor);
    expect((await lookahead(ctx, learner, parent, { accepted_rows: -1 })).status).toBe(400);
    expect((await lookahead(ctx, learner, parent, { planned_samples: 1 << 30 })).status).toBe(400);
    await reg("learner", ["learner"], { client_version: 13 });
    expect((await lookahead(ctx, learner, parent)).body.reason).toBe("lookahead_unsupported");
    await reg("learner", ["learner"], V14);
    await ctx.env.DB.prepare("INSERT INTO eval_results (run_id, milestone, checkpoint_key, status, created_at) VALUES (?, 99, 'x', 'awaiting_verification', ?)")
      .bind(run.id, new Date().toISOString()).run();
    expect((await lookahead(ctx, learner, parent)).body.reason).toBe("verification_pending");
    await ctx.env.DB.prepare("DELETE FROM eval_results WHERE milestone = 99").run();
    const child = (await lookahead(ctx, learner, parent)).body.lease as Lease;
    expect(child.payload.target_round).toBe(3);

    // 链上的下一次预领：别的学习节点在线时先回去走一次完整调度，看要不要交接。
    await deliver(ctx, learner, parent);
    expect((await complete(ctx, learner, parent.lease_id, learnReport(parent))).status).toBe(200);
    await playShard(ctx, actor);
    const peer = await reg("peer", ["learner"], V14);
    await ctx.env.DB.prepare(`UPDATE worker_nodes SET dispatch_json = '{"roles":["learner"]}', last_seen_at = ? WHERE id = ?`)
      .bind(new Date().toISOString(), peer.nodeId).run();
    expect((await lookahead(ctx, learner, child)).body.reason).toBe("handover_check");
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at = ? WHERE id = ?").bind(new Date(Date.now() - 11 * 60_000).toISOString(), peer.nodeId).run();
    expect((await lookahead(ctx, learner, child)).body.lease.payload).toMatchObject({ from_round: 3, target_round: 4 });
  });
});

describe("stage-3 review fixes", () => {
  const patchRun = (ctx: Ctx, admin: { cookie: string }, runId: string, body: Record<string, unknown>) =>
    ctx.request(`/api/v1/admin/runs/${runId}`, { method: "PATCH", cookie: admin.cookie, body });
  const evidence = async (ctx: Ctx, id: string) => (await node(ctx, id)).evidence as number;

  // #1：预领的下一轮已经按旧的每轮样本数领到额度；上一轮交单时结转额度不能低于它。
  it("carries a lookahead child's promised sample credit across a hot samples_per_round patch", async () => {
    const { ctx, run, admin, learner, actor } = await pipelineSetup();
    await ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
    await learnRound(ctx, learner);
    await playShard(ctx, actor, 2048);
    const parent = (await lease(ctx, learner, "learner"))!;
    const c0 = parent.payload.run.sample_credit as number;
    const { status, body } = await lookahead(ctx, learner, parent);
    expect(status).toBe(200);
    const child = body.lease as Lease;
    // 2048 行 × 复用 4 次，上一轮训完 4096 后还剩 4096，下一轮不需要新分片。
    expect(child.payload).toMatchObject({ shards: [], sample_credit_from_session: true, run: { samples_per_round: 4096, sample_credit: Math.min(4096, c0 + 4096) } });
    expect((await patchRun(ctx, admin, run.id, { samples_per_round: 512 })).status).toBe(200);
    await deliver(ctx, learner, parent);
    expect((await complete(ctx, learner, parent.lease_id, learnReport(parent))).status).toBe(200);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ samples_per_round: 512, sample_credit: Math.min(4096, c0 + 4096) });
    await deliver(ctx, learner, child);
    const report = learnReport(child);
    expect(report.samples_trained).toBe(Math.min(4096, c0 + 4096));
    expect((await complete(ctx, learner, child.lease_id, report)).status).toBe(200);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 3, sample_credit: 0 });
  });

  it("clamps the carried-over credit to the patched samples_per_round when no successor was pre-leased", async () => {
    const { ctx, run, admin, learner, actor } = await pipelineSetup();
    await learnRound(ctx, learner);
    await playShard(ctx, actor, 2048);
    const l = (await lease(ctx, learner, "learner"))!;
    expect((await patchRun(ctx, admin, run.id, { samples_per_round: 512 })).status).toBe(200);
    await prepareRound(ctx, learner, l);
    expect((await complete(ctx, learner, l.lease_id, learnReport(l))).status).toBe(200);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ samples_per_round: 512, sample_credit: 512 });
  });

  // #2：计功和计证据是两件事。延后抽检的分片还没审就被回退，重新吸收时的数值证据要记到生产节点。
  it("records evidence for a deferred shard that was rolled back before its audit and rejected inline on re-ingest", async () => {
    const { ctx, run, reg, learner, actor } = await pipelineSetup();
    await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    const [shard] = (await learnShard(ctx, learner, actor)).payload.shards;
    expect(shard.audit).toBe("deferred");
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ credited: 1, audit_status: "pending", log_e: null });
    const before = await evidence(ctx, actor.nodeId);
    // 学习进程丢了常驻会话：正常轮询上报 live_sessions=[]，Hub 回退到第 1 轮。
    learner.sessions = [];
    const polled = await (await poll(ctx, learner, { roles: ["learner"] })).json() as any;
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ epoch: 1, current_round: 1 });
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "pending", credited: 1, audit_status: null });
    const again = (polled.lease ?? await lease(ctx, learner, "learner")) as Lease;
    const offered = again.payload.shards.find((s: any) => s.shard_id === shard.shard_id);
    expect(offered).toBeTruthy();
    expect(offered.audit).toBeUndefined();
    await prepareRound(ctx, learner, again);
    const verdicts = again.payload.shards.map((s: any) => s.shard_id === shard.shard_id
      ? verdict(s.shard_id, { outcome: "rejected", reason_code: "numeric", reason: "审计树数值不符", log_e: 3.2 }) : verdict(s.shard_id));
    expect((await complete(ctx, learner, again.lease_id, learnReport(again, verdicts))).status).toBe(200);
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "quarantined", audit_status: "rejected", log_e: 3.2, credited: 1 });
    expect(await evidence(ctx, actor.nodeId)).toBeCloseTo(3.2 + Math.max(0, before));
  });

  it("keeps an inline-audited shard's evidence counted once across a rollback", async () => {
    const { ctx, run, learner, actor } = await pipelineSetup();
    await learnRound(ctx, learner);
    const [shard] = (await learnShard(ctx, learner, actor)).payload.shards;
    expect(shard.audit).toBeUndefined();
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "consumed", credited: 1, audit_status: "passed" });
    const before = await evidence(ctx, actor.nodeId);
    learner.sessions = [];
    const polled = await (await poll(ctx, learner, { roles: ["learner"] })).json() as any;
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ epoch: 1, current_round: 1 });
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "pending", audit_status: "passed" });
    const again = (polled.lease ?? await lease(ctx, learner, "learner")) as Lease;
    await prepareRound(ctx, learner, again);
    const verdicts = again.payload.shards.map((s: any) => s.shard_id === shard.shard_id
      ? verdict(s.shard_id, { outcome: "rejected", reason_code: "numeric", reason: "审计树数值不符", log_e: 3.2 }) : verdict(s.shard_id));
    expect((await complete(ctx, learner, again.lease_id, learnReport(again, verdicts))).status).toBe(200);
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "quarantined", audit_status: "rejected", log_e: 3.2 });
    expect(await evidence(ctx, actor.nodeId)).toBe(before);
  });

  // #3：分片文件或它引用的权重被清理后，待抽检标记随之放弃，不再挡住同一批的其他分片。
  it("drops the pending audit of a shard whose file was cleaned up from an archive, so later shards still get audited", async () => {
    const { ctx, run, admin, reg, learner, actor } = await pipelineSetup();
    const auditor = await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    // 第 2 轮同步保存存档，归档后恢复不会回退。
    await ctx.env.DB.prepare("UPDATE training_runs SET resume_requested_at = '1970-01-01T00:00:00.000Z' WHERE id = ?").bind(run.id).run();
    const l2 = await learnShard(ctx, learner, actor);
    expect(l2.payload.upload_resume).toBe(true);
    const [first] = l2.payload.shards;
    expect(first.audit).toBe("deferred");
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 2, latest_resume_round: 2 });
    const key = (await row(ctx, "selfplay_shards", first.shard_id)).object_key;

    expect((await patchRun(ctx, admin, run.id, { status: "archived" })).status).toBe(200);
    const cleaned = await (await ctx.request("/api/v1/admin/storage/cleanup", { cookie: admin.cookie, body: { file_ids: [key], dry_run: false } })).json() as any;
    expect(cleaned.count).toBe(1);
    expect(await row(ctx, "selfplay_shards", first.shard_id)).toMatchObject({ status: "consumed", audit_status: null });
    expect((await patchRun(ctx, admin, run.id, { status: "active" })).status).toBe(200);

    const [second] = (await learnShard(ctx, learner, actor)).payload.shards;
    expect(second.audit).toBe("deferred");
    const audit = (await lease(ctx, auditor, "evaluator"))!;
    expect(audit.payload.kind).toBe("verify_shards");
    expect(audit.payload.shards.map((s: any) => s.shard_id)).toEqual([second.shard_id]);
  });

  it("drops pending audits when a model round they replay is deleted, but not for a stale copy of that round", async () => {
    const { ctx, run, reg, learner, actor } = await pipelineSetup();
    await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    const [shard] = (await learnShard(ctx, learner, actor)).payload.shards;
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ audit_status: "pending" });
    const model = (await ctx.env.DB.prepare("SELECT * FROM uploads WHERE run_id = ? AND kind = 'actor_model' AND round = 1").bind(run.id).first<any>())!;
    // 回退作废的同轮旧权重被清理，不影响仍可用的那份。这里把第 2 轮权重改记成一份作废的第 1 轮权重来模拟。
    const stale = (await ctx.env.DB.prepare("SELECT id FROM uploads WHERE run_id = ? AND kind = 'actor_model' AND round = 2").bind(run.id).first<any>())!;
    await ctx.env.DB.prepare("UPDATE uploads SET round = 1, invalidated = 1 WHERE id = ?").bind(stale.id).run();
    await ctx.env.DB.prepare("UPDATE uploads SET deleting = 1 WHERE id = ?").bind(stale.id).run();
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ audit_status: "pending" });
    await ctx.env.DB.prepare("UPDATE uploads SET deleting = 1 WHERE id = ?").bind(model.id).run();
    expect(await row(ctx, "selfplay_shards", shard.shard_id)).toMatchObject({ status: "consumed", audit_status: null });
  });

  // #4a：整台机器最多一份前台、一份后台租约；对弈收尾还在后台时不预领学习。
  it("refuses a learner lookahead while the same node's actor lease is still finalizing", async () => {
    const { ctx, run, reg, actor } = await pipelineSetup();
    await ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
    const both = await reg("learner", ["learner", "actor"], V14);
    await learnRound(ctx, both);
    const finalize = async (x: Lease) => {
      await upload(ctx, both, x.lease_id, "shard", `shard_${x.lease_id}`);
      expect((await complete(ctx, both, x.lease_id, { kind: "self_play_done", epoch: x.payload.run.epoch, model_rounds: [x.payload.model_round],
        evals_spent: x.payload.target_evals, rows_count: 1024 })).status).toBe(200);
    };
    const learnWhileFinalizing = async (x: Lease) => {
      await playShard(ctx, actor);
      const l = (await (await poll(ctx, both, { roles: ["learner"], finalizing_lease_id: x.lease_id })).json() as any).lease as Lease;
      expect(l.payload).toMatchObject({ kind: "learn_round", delta_base: expect.any(Object) });
      expect(await row(ctx, "task_leases", x.lease_id)).toMatchObject({ status: "leased" });
      expect(JSON.parse((await row(ctx, "task_leases", l.lease_id)).payload_json)).toMatchObject({ predecessor_id: x.lease_id });
      await playShard(ctx, actor);
      return l;
    };

    const x1 = (await lease(ctx, both, "actor"))!;
    expect(x1.payload.kind).toBe("self_play_batch");
    const l1 = await learnWhileFinalizing(x1);
    expect((await lookahead(ctx, both, l1)).body).toEqual({ lease: null, retry_after_sec: 5, reason: "background_busy" });
    // 对弈前驱不是学习前驱：上一轮学习不必等它交单。
    await deliver(ctx, both, l1);
    expect((await complete(ctx, both, l1.lease_id, learnReport(l1))).status).toBe(200);
    expect(await row(ctx, "task_leases", x1.lease_id)).toMatchObject({ status: "leased" });

    const l2 = await learnWhileFinalizing(x1);
    expect((await lookahead(ctx, both, l2)).body.reason).toBe("background_busy");
    await finalize(x1);
    // 对弈前驱也不算预领链：别的学习节点在线时照样可以预领。
    const peer = await reg("peer", ["learner"], V14);
    await ctx.env.DB.prepare(`UPDATE worker_nodes SET dispatch_json = '{"roles":["learner"]}', last_seen_at = ? WHERE id = ?`)
      .bind(new Date().toISOString(), peer.nodeId).run();
    const granted = await lookahead(ctx, both, l2);
    expect(granted.status).toBe(200);
    expect(granted.body.lease.payload).toMatchObject({ kind: "learn_round", from_round: 3, target_round: 4 });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 2 });
  });

  // #7：对弈后台收尾和下一单重叠的时间只记一次。
  it("counts an actor's finalizing overlap once in run_usage", async () => {
    const { ctx, run, learner, actor } = await pipelineSetup({ samples_per_round: 65536 });
    await learnRound(ctx, learner);
    const a = (await lease(ctx, actor, "actor"))!;
    const b = (await (await poll(ctx, actor, { roles: ["actor"], finalizing_lease_id: a.lease_id })).json() as any).lease as Lease;
    expect(JSON.parse((await row(ctx, "task_leases", a.lease_id)).payload_json)).not.toHaveProperty("predecessor_id");
    expect(JSON.parse((await row(ctx, "task_leases", b.lease_id)).payload_json)).toMatchObject({ predecessor_id: a.lease_id });
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE task_leases SET leased_at = ? WHERE id = ?").bind(ago(90), a.lease_id),
      ctx.env.DB.prepare("UPDATE task_leases SET leased_at = ? WHERE id = ?").bind(ago(60), b.lease_id),
    ]);
    for (const l of [a, b]) {
      await upload(ctx, actor, l.lease_id, "shard", `shard_${l.lease_id}`);
      expect((await complete(ctx, actor, l.lease_id, { kind: "self_play_done", epoch: 0, model_rounds: [1], evals_spent: 1, rows_count: 512 })).status).toBe(200);
    }
    const seconds = await ctx.env.DB.prepare("SELECT SUM(seconds) AS s, SUM(leases) AS n FROM run_usage WHERE run_id = ? AND role = 'actor'").bind(run.id).first<any>();
    // 两单占用这台机器的跨度是 90 秒；不扣重叠会记成 150 秒。
    expect(seconds.n).toBe(2);
    expect(seconds.s).toBeGreaterThanOrEqual(89);
    expect(seconds.s).toBeLessThan(100);
  });
});

describe("round-2 review fixes", () => {
  const patchRun = (ctx: Ctx, admin: { cookie: string }, runId: string, body: Record<string, unknown>) =>
    ctx.request(`/api/v1/admin/runs/${runId}`, { method: "PATCH", cookie: admin.cookie, body });
  const cleanup = async (ctx: Ctx, admin: { cookie: string }, ids: string[]) =>
    await (await ctx.request("/api/v1/admin/storage/cleanup", { cookie: admin.cookie, body: { file_ids: ids, dry_run: false } })).json() as any;
  /** 恢复后学习节点重新领取：会话已随归档结束，可能要先轮询一次让 Hub 回退或冷启动。 */
  const leaseAfterRestore = async (ctx: Ctx, n: TestNode) => {
    n.sessions = [];
    for (let i = 0; i < 3; i++) {
      const l = await lease(ctx, n, "learner");
      if (l) return l;
    }
    return null;
  };

  // A：存档落后一轮时，归档期间清理的已吸收分片在回退重新排队时隔离，不挡住新分片。
  it("quarantines a requeued shard whose file was cleaned up during archive, so the next round still learns", async () => {
    const { ctx, run, admin, reg, learner, actor } = await pipelineSetup();
    await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    const [first] = (await learnShard(ctx, learner, actor)).payload.shards;
    expect(first.audit).toBe("deferred");
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 2, latest_resume_round: 1 });
    const key = (await row(ctx, "selfplay_shards", first.shard_id)).object_key;
    expect((await patchRun(ctx, admin, run.id, { status: "archived" })).status).toBe(200);
    expect(await cleanup(ctx, admin, [key])).toMatchObject({ count: 1, makes_unrecoverable: false });
    expect((await patchRun(ctx, admin, run.id, { status: "active" })).status).toBe(200);

    // 学习节点回来时会话已丢，Hub 回退到第 1 轮的存档，第 2 轮吸收的分片重新排队。
    learner.sessions = [];
    await poll(ctx, learner, { roles: ["learner"] });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ epoch: 1, current_round: 1 });
    expect(await row(ctx, "selfplay_shards", first.shard_id)).toMatchObject({ status: "quarantined", reason_code: "stale",
      quarantine_reason: "分片文件已清理", credited: 1, audit_status: null });
    const fresh = await playShard(ctx, actor);
    const l = await leaseAfterRestore(ctx, learner);
    expect(l).not.toBeNull();
    expect(l!.payload.shards.map((s: any) => s.shard_id)).toEqual([fresh.lease_id]);
    await prepareRound(ctx, learner, l!);
    expect((await complete(ctx, learner, l!.lease_id, learnReport(l!))).status).toBe(200);
  });

  // A：删除 delta 权重的锚点，等于删除了引用这份 delta 权重的那一轮。
  it("drops audits that need a delta model whose base was cleaned up, so later shards are still audited", async () => {
    const { ctx, run, admin, reg, learner, actor } = await pipelineSetup();
    await ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
    const auditor = await reg("auditor", ["evaluator"], AUDITOR);
    await learnRound(ctx, learner);
    await playShard(ctx, actor);
    const l2 = (await lease(ctx, learner, "learner"))!;
    expect(l2.payload.delta_base).toMatchObject({ round: 1 });
    await deliver(ctx, learner, l2);
    expect((await complete(ctx, learner, l2.lease_id, learnReport(l2))).status).toBe(200);
    const models = (await ctx.env.DB.prepare("SELECT id, round, delta_base_key FROM uploads WHERE run_id = ? AND kind = 'actor_model' ORDER BY round")
      .bind(run.id).all<any>()).results;
    expect(models[1]).toMatchObject({ round: 2, delta_base_key: models[0].id });
    // 第 3 轮吸收一份用第 2 轮（delta）权重下的分片，同时保存完整存档。
    await ctx.env.DB.prepare("UPDATE training_runs SET resume_requested_at = '1970-01-01T00:00:00.000Z' WHERE id = ?").bind(run.id).run();
    const l3 = await learnShard(ctx, learner, actor);
    const [onDelta] = l3.payload.shards;
    expect(onDelta).toMatchObject({ audit: "deferred", model_rounds: [2] });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 3, latest_resume_round: 3 });

    expect((await patchRun(ctx, admin, run.id, { status: "archived" })).status).toBe(200);
    expect(await cleanup(ctx, admin, [models[0].id])).toMatchObject({ count: 1, makes_unrecoverable: false });
    expect(await row(ctx, "selfplay_shards", onDelta.shard_id)).toMatchObject({ status: "consumed", audit_status: null });
    expect((await patchRun(ctx, admin, run.id, { status: "active" })).status).toBe(200);

    await playShard(ctx, actor);
    const l4 = (await leaseAfterRestore(ctx, learner))!;
    await prepareRound(ctx, learner, l4);
    expect((await complete(ctx, learner, l4.lease_id, learnReport(l4))).status).toBe(200);
    const [onFull] = l4.payload.shards;
    expect(onFull).toMatchObject({ audit: "deferred", model_rounds: [3] });
    const audit = (await lease(ctx, auditor, "evaluator"))!;
    expect(audit.payload.kind).toBe("verify_shards");
    expect(audit.payload.shards.map((s: any) => s.shard_id)).toEqual([onFull.shard_id]);
  });

  /** 同一对弈节点：A 在第 0–120 秒（末次心跳），B 带着收尾中的 A 在第 90–210 秒，现在是第 215 秒。 */
  async function overlappingActorLeases() {
    const s = await pipelineSetup({ samples_per_round: 65536 });
    await learnRound(s.ctx, s.learner);
    const a = (await lease(s.ctx, s.actor, "actor"))!;
    const b = (await (await poll(s.ctx, s.actor, { roles: ["actor"], finalizing_lease_id: a.lease_id })).json() as any).lease as Lease;
    expect(JSON.parse((await row(s.ctx, "task_leases", b.lease_id)).payload_json)).toMatchObject({ predecessor_id: a.lease_id });
    const at = (sec: number) => new Date(Date.now() - (215 - sec) * 1000).toISOString();
    await s.ctx.env.DB.batch([
      s.ctx.env.DB.prepare("UPDATE task_leases SET leased_at = ?, heartbeat_at = ? WHERE id = ?").bind(at(0), at(120), a.lease_id),
      s.ctx.env.DB.prepare("UPDATE task_leases SET leased_at = ?, heartbeat_at = ? WHERE id = ?").bind(at(90), at(210), b.lease_id),
    ]);
    return { ...s, a, b };
  }
  const actorUsage = (ctx: Ctx, runId: string, status: string) => ctx.env.DB.prepare(
    "SELECT SUM(seconds) AS s, SUM(leases) AS n FROM run_usage WHERE run_id = ? AND role = 'actor' AND status = ?").bind(runId, status).first<any>();

  // B：在途租约的看板用时和估价也按前驱扣掉重叠。
  it("shows overlapping live actor leases as 210 s on the run page and in the overview cost, not 240 s", async () => {
    const { ctx, run, admin } = await overlappingActorLeases();
    const detail = await (await ctx.request(`/api/v1/runs/${run.id}`)).json() as any;
    const live = detail.usage.breakdown.find((u: any) => u.role === "actor" && u.status === "leased");
    expect(live.leases).toBe(2);
    expect(live.seconds).toBeCloseTo(210, 0);
    // 每小时 3600 元，估价就是秒数；学习轮交单只占几毫秒。
    expect((await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { gpu_hour_rate: 3600 } })).status).toBe(200);
    const cost = (await (await ctx.request("/api/v1/dashboard/overview")).json() as any).summary.cost.estimated;
    expect(cost).toBeGreaterThanOrEqual(209.5);
    expect(cost).toBeLessThan(211);
  });

  // B：两份重叠的在途租约一起被取消，不论先结算哪一份，都按末次心跳记 210 秒。
  it.each(["archive", "successor first", "predecessor first"] as const)("records 210 s when overlapping live leases are cancelled together (%s)", async (order) => {
    const { ctx, run, admin, a, b } = await overlappingActorLeases();
    if (order === "archive") {
      expect((await patchRun(ctx, admin, run.id, { status: "archived" })).status).toBe(200);
    } else {
      const cancel = (id: string) => ctx.env.DB.prepare("UPDATE task_leases SET status = 'cancelled', payload_json = '{}', completed_at = ? WHERE id = ?")
        .bind(new Date().toISOString(), id);
      await ctx.env.DB.batch(order === "successor first" ? [cancel(b.lease_id), cancel(a.lease_id)] : [cancel(a.lease_id), cancel(b.lease_id)]);
    }
    expect(await row(ctx, "task_leases", a.lease_id)).toMatchObject({ status: "cancelled" });
    expect(await row(ctx, "task_leases", b.lease_id)).toMatchObject({ status: "cancelled" });
    const usage = await actorUsage(ctx, run.id, "cancelled");
    expect(usage.n).toBe(2);
    expect(usage.s).toBeCloseTo(210, 0);
  });
});
