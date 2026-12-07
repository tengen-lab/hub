import { describe, expect, it } from "vitest";
import { overviewTelemetry } from "../src/telemetry";
import { pruneTrainingHistory, sweepArtifacts } from "../src/uploads";
import { putBlob, requestUpload, sha256, upload, type TestNode } from "./helpers";
import { complete, lease, learnReport, learnRound, playShard, setup, type Ctx, type Lease } from "./training";

// 学习轮提交与权重发布分开（docs/learner-pipeline.md）。
const V17 = { client_version: 17 };

async function publishSetup(run: Record<string, unknown> = {}) {
  const s = await setup({ milestone_interval: 100, ...run });
  await s.ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
  const reg = (name: string, roles: string[], extra: string[] = []) =>
    s.node(name, roles, extra, undefined, undefined, undefined, V17);
  const learner = await reg("learner", ["learner"]);
  const actor = await reg("actor", ["actor"]);
  await learnRound(s.ctx, learner);
  return { ...s, reg, learner, actor };
}

const row = (ctx: Ctx, table: "task_leases" | "training_runs" | "uploads", id: string) =>
  ctx.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<any>();
const content = (l: Lease) => `actor_model_${l.payload.target_round}`;
const model = (round: number) => sha256(`actor_model_${round}`);
const protection = (ctx: Ctx, id: string) =>
  ctx.env.DB.prepare("SELECT protection FROM storage_files WHERE id = ?").bind(id).first<string | null>("protection");

/** 训完：本地会话前进到目标轮。 */
function trained(n: TestNode, l: Lease) {
  l.sessionId = l.payload.session_id ?? crypto.randomUUID();
  n.sessions = [{ run_id: l.payload.run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
}

/** 登记权重（声明 sha256、大小，能传 delta 时带基底）。 */
const declare = (ctx: Ctx, n: TestNode, l: Lease, base: string | null = l.payload.delta_base?.sha256 ?? null, body = content(l)) =>
  requestUpload(ctx, n, l.lease_id, "actor_model", body, base ? { delta_base_sha256: base } : {});

const completeDeferred = (ctx: Ctx, n: TestNode, l: Lease, timings: Record<string, unknown> = {}) =>
  ctx.request(`/api/v1/tasks/${l.lease_id}/complete`, { key: n.key, body: {
    node_id: n.nodeId, report: { ...learnReport(l), actor_model: "deferred" }, timings } });

const publish = async (ctx: Ctx, n: TestNode, l: Lease, timings: Record<string, unknown> = {}) => {
  const res = await ctx.request(`/api/v1/tasks/${l.lease_id}/publish`, { key: n.key, body: { node_id: n.nodeId, timings } });
  return { status: res.status, body: await res.json() as any };
};

/** 训完一轮并延后发布：登记、提交，返回签好的上传链接。 */
async function commitDeferred(ctx: Ctx, n: TestNode, l: Lease) {
  trained(n, l);
  const grant = await declare(ctx, n, l);
  expect(grant.status).toBe(201);
  const res = await completeDeferred(ctx, n, l);
  expect(await res.json()).toMatchObject({ ok: true });
  return grant.json() as Promise<{ url: string; headers: Record<string, string> }>;
}

/** 后台：PUT 后发布。 */
async function upAndPublish(ctx: Ctx, n: TestNode, l: Lease, grant: { url: string; headers: Record<string, string> }) {
  expect((await putBlob(ctx, grant, content(l))).status).toBe(200);
  expect((await publish(ctx, n, l)).body).toEqual({ ok: true });
}

describe("deferred publish", () => {
  it("commits the round first, keeps actors on the published model, and holds the next commit until it is published", async () => {
    const { ctx, run, learner, actor } = await publishSetup();
    const r1Key = (await row(ctx, "training_runs", run.id)).latest_actor_model_key;
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    const grant = await commitDeferred(ctx, learner, r2);

    const after = await row(ctx, "training_runs", run.id);
    expect(after).toMatchObject({ current_round: 2, latest_actor_model_key: r1Key, session_node: learner.nodeId });
    const receipt = JSON.parse((await row(ctx, "task_leases", r2.lease_id)).payload_json).publish;
    expect(receipt).toMatchObject({ epoch: 0, upload_id: expect.stringContaining(`/r2_${r2.lease_id}/`) });
    expect(await row(ctx, "uploads", receipt.upload_id)).toMatchObject({ status: "issued", sha256: await model(2) });

    // 对弈仍拿第 1 轮；下一轮照常领到，但在第 2 轮发布前不能提交。
    const a1 = (await lease(ctx, actor, "actor"))!;
    expect(a1.payload).toMatchObject({ model_round: 1, model_download: { filename: "model_r1.pt" } });
    await ctx.env.DB.prepare("UPDATE task_leases SET status = 'completed', completed_at = ? WHERE id = ?").bind(new Date().toISOString(), a1.lease_id).run();
    await playShard(ctx, actor);
    const r3 = (await lease(ctx, learner, "learner"))!;
    expect(r3.payload).toMatchObject({ from_round: 2, target_round: 3, session_id: r2.sessionId, delta_base: { round: 1 } });
    trained(learner, r3);
    expect(await (await completeDeferred(ctx, learner, r3)).json()).toEqual({ error: "previous_round_unpublished" });

    await upAndPublish(ctx, learner, r2, grant);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 2, latest_actor_model_key: receipt.upload_id, latest_actor_is_delta: 1 });
    expect(await row(ctx, "uploads", receipt.upload_id)).toMatchObject({ status: "committed" });
    const a2 = (await lease(ctx, actor, "actor"))!;
    expect(a2.payload).toMatchObject({ model_round: 2, model_download: { filename: "model_r2.pt", delta_base: { filename: "model_r1.pt", sha256: await model(1) } } });
    const pre = await (await ctx.request(`/api/v1/tasks/${a1.lease_id}/prefetch`, { key: actor.key, body: { node_id: actor.nodeId } })).json() as any;
    expect(pre.actor_model).toBeNull(); // a1 已结束，不再预取

    expect((await declare(ctx, learner, r3)).status).toBe(201);
    expect(await (await completeDeferred(ctx, learner, r3)).json()).toMatchObject({ ok: true });
  });

  it("re-signs only the pending receipted record, publishes idempotently and writes the background timing once", async () => {
    const { ctx, run, learner, actor } = await publishSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    await commitDeferred(ctx, learner, r2);
    const id = JSON.parse((await row(ctx, "task_leases", r2.lease_id)).payload_json).publish.upload_id;
    // 链接过期后重签：只签回执里那条记录，不改它的状态。
    const again = await declare(ctx, learner, r2, null, "whatever the body says");
    expect(again.status).toBe(201);
    const regrant = await again.json() as { url: string; headers: Record<string, string> };
    expect(decodeURIComponent(regrant.url)).toContain(id);
    expect(await row(ctx, "uploads", id)).toMatchObject({ status: "issued" });
    expect(JSON.parse((await row(ctx, "uploads", id)).grant_times)).toHaveLength(2);
    expect(await publish(ctx, learner, r2)).toEqual({ status: 400, body: { error: "missing_artifact", kind: "actor_model" } });
    expect((await putBlob(ctx, regrant, content(r2))).status).toBe(200);
    expect((await publish(ctx, learner, r2, { upload: 8, upload_regrant: 0.5, background: 8.5 })).body).toEqual({ ok: true });
    expect((await publish(ctx, learner, r2, { upload: 99, background: 99 })).body).toEqual({ ok: true });
    const telemetry = (await ctx.env.DB.prepare("SELECT telemetry_json FROM round_metrics WHERE run_id = ? AND round = 2").bind(run.id).first<string>("telemetry_json"))!;
    expect(JSON.parse(telemetry).published).toEqual({ upload: 8, upload_regrant: 0.5, background: 8.5 });
    // 发布后迟到的重签不碰已发布的记录。
    expect(await (await declare(ctx, learner, r2)).json()).toEqual({ error: "already_published" });
    expect(await row(ctx, "uploads", id)).toMatchObject({ status: "committed" });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ latest_actor_model_key: id });
    expect((await lease(ctx, actor, "actor"))!.payload.model_round).toBe(2);
  });

  it("answers a re-grant with what actually happened when no pending record is left", async () => {
    const { ctx, learner, actor } = await publishSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    await commitDeferred(ctx, learner, r2);
    const id = JSON.parse((await row(ctx, "task_leases", r2.lease_id)).payload_json).publish.upload_id;
    // 记录不再待发布、也没有提交（例如回退竞争中失效）：不能答“已经发布”。
    await ctx.env.DB.prepare("UPDATE uploads SET status = 'superseded' WHERE id = ?").bind(id).run();
    expect(await (await declare(ctx, learner, r2)).json()).toEqual({ error: "stale_round" });
    expect(await row(ctx, "uploads", id)).toMatchObject({ status: "superseded" });
  });

  it("pins the receipted registration in the completion write and publishes only when that record is committed", async () => {
    const { ctx, run, learner, actor } = await publishSetup();
    const r1Key = (await row(ctx, "training_runs", run.id)).latest_actor_model_key;
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    trained(learner, r2);
    const a = await declare(ctx, learner, r2);
    expect(a.status).toBe(201);
    const aId = (await ctx.env.DB.prepare("SELECT id FROM uploads WHERE lease_id = ? AND kind = 'actor_model' AND status = 'issued'").bind(r2.lease_id).first<string>("id"))!;
    // 交单读到 A 之后、写入之前，A 被同一租约的新登记取代：整笔交单不生效。
    const pinned = ctx.env.DB.prepare("UPDATE task_leases SET status = 'completed', payload_json = ?, completed_at = ? WHERE id = ?")
      .bind(JSON.stringify({ publish: { epoch: 0, upload_id: aId } }), new Date().toISOString(), r2.lease_id);
    await ctx.env.DB.prepare("UPDATE uploads SET status = 'superseded' WHERE id = ?").bind(aId).run();
    await expect(ctx.env.DB.batch([pinned])).rejects.toThrow(/artifact_registration_changed/);
    expect(await row(ctx, "task_leases", r2.lease_id)).toMatchObject({ status: "leased" });
    // 回执记录如果不再是 issued，发布不会成功，指针不动。
    await ctx.env.DB.prepare("UPDATE uploads SET status = 'issued' WHERE id = ?").bind(aId).run();
    expect(await (await completeDeferred(ctx, learner, r2)).json()).toMatchObject({ ok: true });
    expect((await putBlob(ctx, await a.json(), content(r2))).status).toBe(200);
    await ctx.env.DB.prepare("UPDATE uploads SET status = 'superseded' WHERE id = ?").bind(aId).run();
    expect((await publish(ctx, learner, r2)).status).toBe(409);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ latest_actor_model_key: r1Key });
  });

  it("defers only while the run is active", async () => {
    const { ctx, run, admin, learner, actor } = await publishSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    trained(learner, r2);
    expect((await declare(ctx, learner, r2)).status).toBe(201);
    expect((await ctx.request(`/api/v1/admin/runs/${run.id}`, { method: "PATCH", cookie: admin.cookie, body: { status: "completed" } })).status).toBe(200);
    expect(await (await completeDeferred(ctx, learner, r2)).json()).toEqual({ error: "deferral_not_allowed" });
  });

  it("splits a deferred round into foreground transfer, the wait for the previous publish and the background upload", async () => {
    const { ctx, run, learner, actor } = await publishSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    trained(learner, r2);
    const grant = await declare(ctx, learner, r2);
    // 前台 29 秒 = 训练 20 + 打包和首次登记 6 + 等上一轮发布 3；后台上传 8 秒。
    expect(await (await completeDeferred(ctx, learner, r2,
      { total: 29, foreground: 29, train: 20, compress: 5, upload_grant: 1, wait_predecessor: 3 })).json()).toMatchObject({ ok: true });
    const phases = async () => overviewTelemetry((await ctx.env.DB.prepare("SELECT telemetry_json FROM round_metrics WHERE run_id = ? AND round = 2")
      .bind(run.id).first<string>("telemetry_json"))!)!.phases;
    expect(await phases()).toMatchObject({ train: 20, transfer: 6, wait_predecessor: 3, other: 0 });
    expect(await phases()).not.toHaveProperty("background_transfer");
    expect((await putBlob(ctx, await grant.json(), content(r2))).status).toBe(200);
    expect((await publish(ctx, learner, r2, { upload: 8, background: 8 })).body).toEqual({ ok: true });
    expect(await phases()).toMatchObject({ train: 20, transfer: 6, wait_predecessor: 3, other: 0, background_transfer: 8 });
  });

  it("rolls back when the learner gives up on the upload; the old receipt is then stale", async () => {
    const { ctx, run, learner, actor } = await publishSetup();
    const r1Key = (await row(ctx, "training_runs", run.id)).latest_actor_model_key;
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    const grant = await commitDeferred(ctx, learner, r2);
    const id = JSON.parse((await row(ctx, "task_leases", r2.lease_id)).payload_json).publish.upload_id;
    expect(await protection(ctx, id)).toBe("pending_publish");
    // 客户端放弃上传：丢弃会话，照常轮询；hub 回退到存档轮。
    learner.sessions = [];
    await lease(ctx, learner, "learner");
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ epoch: 1, current_round: 1, latest_actor_model_key: r1Key });
    expect(await protection(ctx, id)).toBeNull();
    expect((await putBlob(ctx, grant, content(r2))).status).toBe(200);
    expect(await publish(ctx, learner, r2)).toEqual({ status: 409, body: { error: "stale_round" } });
    expect(await (await declare(ctx, learner, r2)).json()).toEqual({ error: "stale_round" });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ latest_actor_model_key: r1Key });
  });

  it("rolls back to the resume round when the learner dies before publishing", async () => {
    const { ctx, run, reg, learner, actor } = await publishSetup();
    const r1Key = (await row(ctx, "training_runs", run.id)).latest_actor_model_key;
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    await commitDeferred(ctx, learner, r2);
    const old = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at = ? WHERE id = ?").bind(old, learner.nodeId),
      ctx.env.DB.prepare("UPDATE task_leases SET heartbeat_at = ?1, completed_at = ?1 WHERE node_id = ?2").bind(old, learner.nodeId),
    ]);
    const other = await reg("other", ["learner"]);
    await lease(ctx, other, "learner");
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ epoch: 1, current_round: 1, latest_actor_model_key: r1Key, latest_actor_anchor_round: 1 });
    expect(await publish(ctx, learner, r2)).toEqual({ status: 409, body: { error: "stale_round" } });
  });

  it("keeps a slow full-weight anchor out of later deltas until it is published, and actors use the published record's own base", async () => {
    const { ctx, run, learner, actor } = await publishSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    await upAndPublish(ctx, learner, r2, await commitDeferred(ctx, learner, r2)); // 第 2 轮：基于第 1 轮的 delta
    await playShard(ctx, actor);
    const r3 = (await lease(ctx, learner, "learner"))!;
    // 第 3 轮退回完整上传：训练锚点前移到第 3 轮，已发布的仍是第 2 轮（基底第 1 轮）。
    trained(learner, r3);
    const g3 = await declare(ctx, learner, r3, null);
    expect(g3.status).toBe(201);
    expect(await (await completeDeferred(ctx, learner, r3)).json()).toMatchObject({ ok: true });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 3, latest_actor_anchor_round: 3, latest_actor_is_delta: 1 });
    const a = (await lease(ctx, actor, "actor"))!;
    expect(a.payload).toMatchObject({ model_round: 2, model_download: { delta_base: { filename: "model_r1.pt", sha256: await model(1) } } });
    await ctx.env.DB.prepare("UPDATE task_leases SET status = 'completed', completed_at = ? WHERE id = ?").bind(new Date().toISOString(), a.lease_id).run();
    await playShard(ctx, actor);
    const r4 = (await lease(ctx, learner, "learner"))!;
    expect(r4.payload.delta_base).toMatchObject({ round: 3, sha256: await model(3) });
    trained(learner, r4);
    // 锚点还没发布：先等它。
    expect(await (await declare(ctx, learner, r4)).json()).toEqual({ error: "delta_base_unavailable" });
    expect((await putBlob(ctx, await g3.json(), content(r3))).status).toBe(200);
    expect((await publish(ctx, learner, r3)).body).toEqual({ ok: true });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ latest_actor_is_delta: 0 });
    expect((await declare(ctx, learner, r4)).status).toBe(201);
    expect(await (await completeDeferred(ctx, learner, r4)).json()).toMatchObject({ ok: true });
  });

  it("defers a milestone round: its evaluation and resume wait for the publish", async () => {
    const { ctx, run, learner, actor, node } = await publishSetup({ milestone_interval: 3 });
    const evaluator = await node("engine", ["evaluator"], ["katago"], undefined, undefined, undefined, V17);
    await ctx.env.DB.prepare("UPDATE eval_results SET status = 'completed' WHERE run_id = ?").bind(run.id).run();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    await upAndPublish(ctx, learner, r2, await commitDeferred(ctx, learner, r2));
    await playShard(ctx, actor);
    const r3 = (await lease(ctx, learner, "learner"))!;
    expect(r3.payload).toMatchObject({ target_round: 3, is_milestone: true, upload_resume: true });
    trained(learner, r3);
    const g3 = await declare(ctx, learner, r3, null);
    expect(await (await completeDeferred(ctx, learner, r3)).json()).toMatchObject({ ok: true });
    const id = JSON.parse((await row(ctx, "task_leases", r3.lease_id)).payload_json).publish.upload_id;
    expect(await ctx.env.DB.prepare("SELECT status, checkpoint_key FROM eval_results WHERE run_id = ? AND milestone = 3").bind(run.id).first())
      .toEqual({ status: "pending", checkpoint_key: id });
    expect((await lease(ctx, evaluator, "evaluator"))?.payload?.kind).not.toBe("eval_milestone");
    expect((await requestUpload(ctx, learner, r3.lease_id, "resume", "resume_3")).status).toBe(409);
    expect((await putBlob(ctx, await g3.json(), content(r3))).status).toBe(200);
    expect((await publish(ctx, learner, r3)).body).toEqual({ ok: true });
    expect((await lease(ctx, evaluator, "evaluator"))!.payload).toMatchObject({ kind: "eval_milestone", milestone: 3 });
    await upload(ctx, learner, r3.lease_id, "resume", "resume_3");
    const resumed = await ctx.request(`/api/v1/tasks/${r3.lease_id}/resume`, { key: learner.key, body: { node_id: learner.nodeId } });
    expect(await resumed.json()).toMatchObject({ ok: true, latest_resume_round: 3 });
  });

  it("never defers a round that ends the session: the final round and a handover round deliver synchronously", async () => {
    const { ctx, run, learner, actor } = await publishSetup({ target_rounds: 3 });
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    await ctx.env.DB.prepare("UPDATE task_leases SET payload_json = json_set(payload_json, '$.release_session', 1) WHERE id = ?").bind(r2.lease_id).run();
    trained(learner, r2);
    expect((await declare(ctx, learner, r2)).status).toBe(201);
    expect(await (await completeDeferred(ctx, learner, r2)).json()).toEqual({ error: "deferral_not_allowed" });
    await ctx.env.DB.prepare("UPDATE task_leases SET payload_json = json_remove(payload_json, '$.release_session') WHERE id = ?").bind(r2.lease_id).run();
    expect(await (await completeDeferred(ctx, learner, r2)).json()).toMatchObject({ ok: true });
    await upAndPublish(ctx, learner, r2, await (await declare(ctx, learner, r2)).json() as any);
    await playShard(ctx, actor);
    const r3 = (await lease(ctx, learner, "learner"))!;
    expect(r3.payload).toMatchObject({ target_round: 3, is_milestone: true, upload_resume: true });
    trained(learner, r3);
    expect((await declare(ctx, learner, r3, null)).status).toBe(201);
    expect(await (await completeDeferred(ctx, learner, r3)).json()).toEqual({ error: "deferral_not_allowed" });
    // 同步交付：先上传权重和存档，再交单。
    const g = await declare(ctx, learner, r3, null);
    expect((await putBlob(ctx, await g.json(), content(r3))).status).toBe(200);
    await upload(ctx, learner, r3.lease_id, "resume", "resume_3");
    expect((await complete(ctx, learner, r3.lease_id, learnReport(r3))).status).toBe(200);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 3, status: "completed", latest_resume_round: 3 });
    expect((await row(ctx, "uploads", (await row(ctx, "training_runs", run.id)).latest_actor_model_key)).round).toBe(3);
  });

  it("protects the pending record from admin cleanup, scheduled cleanup and pruning until it is published", async () => {
    const { ctx, admin, learner, actor } = await publishSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    const grant = await commitDeferred(ctx, learner, r2);
    const id = JSON.parse((await row(ctx, "task_leases", r2.lease_id)).payload_json).publish.upload_id;
    expect(await protection(ctx, id)).toBe("pending_publish");
    const cleanup = await (await ctx.request("/api/v1/admin/storage/cleanup", { cookie: admin.cookie,
      body: { file_ids: [id], dry_run: false } })).json() as any;
    expect(JSON.stringify(cleanup)).toContain("pending_publish");
    const later = Date.now() + 26 * 3600_000;
    await ctx.env.DB.prepare("UPDATE task_leases SET completed_at = ? WHERE id = ?").bind(new Date(Date.now() - 26 * 3600_000).toISOString(), r2.lease_id).run();
    await ctx.env.DB.prepare("UPDATE uploads SET last_grant_at = ? WHERE id = ?").bind(new Date(Date.now() - 26 * 3600_000).toISOString(), id).run();
    await sweepArtifacts(ctx.env, later);
    await pruneTrainingHistory(ctx.env.DB, Date.now());
    expect(await row(ctx, "uploads", id)).toMatchObject({ status: "issued", deleting: 0 });
    expect(await row(ctx, "task_leases", r2.lease_id)).not.toBeNull();
    await upAndPublish(ctx, learner, r2, grant);
    expect(await protection(ctx, id)).toBe("current_model");
    await pruneTrainingHistory(ctx.env.DB, Date.now());
    expect(await row(ctx, "task_leases", r2.lease_id)).toBeNull();
  });

  it("spends the lag budget against the published round", async () => {
    const { ctx, run, admin, learner, actor } = await publishSetup();
    const lag = (max_model_lag_rounds: number) => ctx.request(`/api/v1/admin/runs/${run.id}`, { method: "PATCH", cookie: admin.cookie, body: { max_model_lag_rounds } });
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    const grant = await commitDeferred(ctx, learner, r2);
    // 轮差 0、一轮未发布：交回来的分片必然过期，对弈等发布。
    expect((await lag(0)).status).toBe(200);
    expect(await lease(ctx, actor, "actor")).toBeNull();
    // 轮差 1：剩余 0，没有学习轮在进行时照今天的零轮差派第 1 轮的权重。
    expect((await lag(1)).status).toBe(200);
    const a = (await lease(ctx, actor, "actor"))!;
    expect(a.payload.model_round).toBe(1);
    await ctx.env.DB.prepare("UPDATE task_leases SET status = 'completed', completed_at = ? WHERE id = ?").bind(new Date().toISOString(), a.lease_id).run();
    await upAndPublish(ctx, learner, r2, grant);
    expect((await lag(0)).status).toBe(200);
    expect((await lease(ctx, actor, "actor"))!.payload.model_round).toBe(2);
  });

  it("reads the published round of an imported run from its imported model", async () => {
    const s = await setup();
    const { ctx, admin, learner, actor } = s;
    await ctx.request(`/api/v1/admin/runs/${s.run.id}`, { method: "PATCH", cookie: admin.cookie, body: { status: "paused" } });
    const created = await ctx.request("/api/v1/admin/runs", { cookie: admin.cookie, body: {
      game: "go9", arm: "b3c128", seed: 1, samples_per_round: 4096, reuse: 4, milestone_interval: 100,
      import: { round: 430, total_evals: 1, total_games: 1, total_rows: 1, total_flops: 1, samples_trained: 1 } } });
    expect(created.status).toBe(201);
    const { run } = await created.json() as any;
    const claimed = await (await ctx.request("/api/v1/tasks/import", { key: learner.key, body: { node_id: learner.nodeId, run_id: run.id } })).json() as any;
    const id = claimed.lease.lease_id;
    await upload(ctx, learner, id, "actor_model", "imported_model");
    await upload(ctx, learner, id, "resume", "imported_resume");
    expect((await ctx.request(`/api/v1/tasks/${id}/complete`, { key: learner.key, body: { node_id: learner.nodeId, report: {
      kind: "import_done", round: 430, arm: "b3c128", seed: 1, samples_per_round: 4096, config_overrides: {} } } })).status).toBe(200);
    expect((await ctx.request(`/api/v1/admin/runs/${run.id}`, { method: "PATCH", cookie: admin.cookie, body: { status: "active" } })).status).toBe(200);
    const shard = await playShard(ctx, actor);
    expect(shard.payload.model_round).toBe(430);
    const r = (await lease(ctx, learner, "learner"))!;
    expect(r.payload).toMatchObject({ from_round: 430, target_round: 431 });
    trained(learner, r);
    expect((await declare(ctx, learner, r, null)).status).toBe(201);
    expect(await (await completeDeferred(ctx, learner, r)).json()).toMatchObject({ ok: true });
  });

  it("refuses publish and re-grant for a quarantined node or a verification-paused run", async () => {
    const { ctx, run, learner, actor } = await publishSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    const grant = await commitDeferred(ctx, learner, r2);
    expect((await putBlob(ctx, grant, content(r2))).status).toBe(200);
    await ctx.env.DB.prepare("UPDATE training_runs SET verification_pause_reason = 'x' WHERE id = ?").bind(run.id).run();
    expect(await publish(ctx, learner, r2)).toEqual({ status: 409, body: { error: "publish_not_allowed" } });
    expect(await (await declare(ctx, learner, r2)).json()).toEqual({ error: "publish_not_allowed" });
    await ctx.env.DB.prepare("UPDATE training_runs SET verification_pause_reason = NULL WHERE id = ?").bind(run.id).run();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET status = 'quarantined' WHERE id = ?").bind(learner.nodeId).run();
    expect(await publish(ctx, learner, r2)).toEqual({ status: 409, body: { error: "publish_not_allowed" } });
    await ctx.env.DB.prepare("UPDATE worker_nodes SET status = 'idle' WHERE id = ?").bind(learner.nodeId).run();
    expect((await publish(ctx, learner, r2)).body).toEqual({ ok: true });
  });
});
