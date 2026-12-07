import { describe, expect, it } from "vitest";
import { putBlob, requestUpload, sha256, upload, type TestNode } from "./helpers";
import { complete, lease, learnReport, learnRound, playShard, setup, type Ctx, type Lease } from "./training";

// 学习轮接续（v17，docs/learner-pipeline.md）：训完的一轮在后台交付，下一轮由普通 /tasks/lease 接着发。
const V17 = { client_version: 17 };

async function chainSetup(run: Record<string, unknown> = {}) {
  const s = await setup({ milestone_interval: 100, ...run });
  await s.ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
  const reg = (name: string, roles: string[], caps: Record<string, unknown> = V17) =>
    s.node(name, roles, [], undefined, undefined, undefined, caps);
  const learner = await reg("learner", ["learner"]);
  const actor = await reg("actor", ["actor", "evaluator"]);
  await learnRound(s.ctx, learner);
  return { ...s, reg, learner, actor };
}

const row = (ctx: Ctx, table: "task_leases" | "training_runs", id: string) =>
  ctx.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<any>();
const stored = async (ctx: Ctx, id: string) => JSON.parse((await row(ctx, "task_leases", id)).payload_json);
const roundTelemetry = async (ctx: Ctx, runId: string, round: number) => JSON.parse((await ctx.env.DB.prepare(
  "SELECT telemetry_json FROM round_metrics WHERE run_id = ? AND round = ?").bind(runId, round).first<string>("telemetry_json"))!);

/** 这一轮训完：本地会话前进到目标轮。 */
function trained(n: TestNode, l: Lease) {
  l.sessionId = l.payload.session_id ?? crypto.randomUUID();
  n.sessions = [{ run_id: l.payload.run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
}

const counts = (l: Lease) => {
  const r = learnReport(l);
  return { rows_added: r.rows_added, samples_trained: r.samples_trained };
};

/** 训完 l 后立刻请求下一份任务，声明 l 正在后台交付。 */
async function next(ctx: Ctx, n: TestNode, l: Lease, extra: Record<string, unknown> = {}) {
  const res = await ctx.request("/api/v1/tasks/lease", { key: n.key, body: {
    node_id: n.nodeId, roles: ["learner"], games: [], live_sessions: n.sessions ?? [],
    finalizing_lease_id: l.lease_id, finalizing_learn: counts(l), ...extra } });
  return { status: res.status, body: await res.json() as any };
}

/** 上传这一轮的 actor 权重：给了基底就传 delta，否则传完整权重。 */
async function uploadActor(ctx: Ctx, n: TestNode, l: Lease, base: string | null) {
  const content = `actor_model_${l.payload.target_round}`;
  return requestUpload(ctx, n, l.lease_id, "actor_model", content, base ? { delta_base_sha256: base } : {});
}

async function deliver(ctx: Ctx, n: TestNode, l: Lease, base: string | null) {
  const grant = await uploadActor(ctx, n, l, base);
  expect(grant.status).toBe(201);
  expect((await putBlob(ctx, await grant.json(), `actor_model_${l.payload.target_round}`)).status).toBe(200);
  if (l.payload.upload_resume) await upload(ctx, n, l.lease_id, "resume", `resume_${l.payload.target_round}`);
  const res = await complete(ctx, n, l.lease_id, learnReport(l));
  expect(await res.json()).toMatchObject({ ok: true });
}

const model = (round: number) => sha256(`actor_model_${round}`);

describe("learner chain (v17)", () => {
  it("waits for late shards like a normal lease, then grants the next round behind the delivering one", async () => {
    const { ctx, run, learner, actor } = await chainSetup();
    await playShard(ctx, actor);
    const parent = (await lease(ctx, learner, "learner"))!;
    expect(parent.payload).toMatchObject({ target_round: 2, delta_base: { round: 1, sha256: await model(1) } });
    trained(learner, parent);

    // 训完那一刻棋谱不够：普通的学习等待，上一轮照常在后台交付，原因记在上一轮上。
    const waiting = await next(ctx, learner, parent);
    expect(waiting.body).toMatchObject({ lease: null });
    expect(await row(ctx, "task_leases", parent.lease_id)).toMatchObject({ status: "leased" });
    expect(await stored(ctx, parent.lease_id)).toMatchObject({ successor_wait: "waiting_for_shards" });

    const shard = await playShard(ctx, actor);
    const { body } = await next(ctx, learner, parent);
    const child = body.lease as Lease;
    const c = counts(parent);
    expect(child.payload).toMatchObject({
      kind: "learn_round", from_round: 2, target_round: 3, session_id: parent.payload.session_id, predecessor_id: parent.lease_id,
      sample_credit_from_session: true, upload_resume: false, is_milestone: false, resume_download: null,
      delta_base: { round: 1, sha256: await model(1) },
      run: { current_round: 2, sample_credit: Math.min(4096, parent.payload.run.sample_credit + c.rows_added * 4 - c.samples_trained) },
    });
    expect(child.payload.shards.map((s: any) => s.shard_id)).toEqual([shard.lease_id]);
    expect(await stored(ctx, child.lease_id)).toMatchObject({ predecessor_id: parent.lease_id });
    expect(await row(ctx, "task_leases", child.lease_id)).toMatchObject({ model_round: 3, status: "leased" });
    expect(await row(ctx, "task_leases", parent.lease_id)).toMatchObject({ status: "leased" });

    // 交单和 delta 上传都要等上一轮提交，锚点那时才定下来。
    trained(learner, child);
    expect(await (await complete(ctx, learner, child.lease_id, learnReport(child))).json()).toEqual({ error: "predecessor_not_completed" });
    expect(await (await uploadActor(ctx, learner, child, await model(1))).json()).toEqual({ error: "predecessor_not_completed" });
    await deliver(ctx, learner, parent, await model(1));
    expect(await roundTelemetry(ctx, run.id, 2)).toMatchObject({ background_delivery: true, successor_wait: "waiting_for_shards" });
    await deliver(ctx, learner, child, await model(1));
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 3, latest_actor_is_delta: 1, latest_actor_anchor_round: 1 });
  });

  it("chains through an anchor round and lets the round after it upload a delta against the uncommitted anchor", async () => {
    const { ctx, run, learner, actor } = await chainSetup();
    // 跳到第 14 轮：第 15 轮传 delta，第 16 轮是锚点轮，第 17 轮的锚点就是还在后台交付的第 16 轮。
    await ctx.env.DB.prepare("UPDATE training_runs SET current_round = 14, latest_resume_round = 14 WHERE id = ?").bind(run.id).run();
    learner.sessions = [{ ...learner.sessions![0], round: 14 }];
    await playShard(ctx, actor);
    const r15 = (await lease(ctx, learner, "learner"))!;
    expect(r15.payload).toMatchObject({ target_round: 15, delta_base: { round: 1 } });
    trained(learner, r15);
    await playShard(ctx, actor);
    const r16 = (await next(ctx, learner, r15)).body.lease as Lease;
    expect(r16.payload).toMatchObject({ target_round: 16, predecessor_id: r15.lease_id, upload_resume: false, is_milestone: false });
    expect(r16.payload).not.toHaveProperty("delta_base");
    await deliver(ctx, learner, r15, await model(1));

    trained(learner, r16);
    await playShard(ctx, actor);
    const r17 = (await next(ctx, learner, r16)).body.lease as Lease;
    // 锚点按轮次给出：第 16 轮还没提交，所以只有轮次，没有 sha256。
    expect(r17.payload).toMatchObject({ target_round: 17, predecessor_id: r16.lease_id, delta_base: { round: 16 } });
    expect(r17.payload.delta_base).not.toHaveProperty("sha256");
    // 上传 delta 之前第 16 轮先提交；按第 16 轮的完整权重做基底。
    await deliver(ctx, learner, r16, null);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 16, latest_actor_anchor_round: 16, latest_actor_is_delta: 0 });
    trained(learner, r17);
    expect(await (await uploadActor(ctx, learner, r17, await model(1))).json()).toEqual({ error: "delta_base_unavailable" });
    await deliver(ctx, learner, r17, await model(16));
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 17, latest_actor_is_delta: 1, latest_actor_anchor_round: 16 });
  });

  it("grants a milestone round with its resume upload, and the round after it does not upload a resume again", async () => {
    const { ctx, run, learner, actor } = await chainSetup({ milestone_interval: 3 });
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    trained(learner, r2);
    await playShard(ctx, actor);
    const r3 = (await next(ctx, learner, r2)).body.lease as Lease;
    expect(r3.payload).toMatchObject({ target_round: 3, is_milestone: true, upload_resume: true, predecessor_id: r2.lease_id });
    expect(r3.payload).not.toHaveProperty("delta_base");
    expect(await row(ctx, "task_leases", r3.lease_id)).toMatchObject({ milestone: 3 });
    await deliver(ctx, learner, r2, await model(1));

    trained(learner, r3);
    await playShard(ctx, actor);
    const r4 = (await next(ctx, learner, r3)).body.lease as Lease;
    // 第 3 轮自己传存档，提交时重置存档计时；锚点是第 3 轮。
    expect(r4.payload).toMatchObject({ target_round: 4, upload_resume: false, is_milestone: false, delta_base: { round: 3 } });
    await deliver(ctx, learner, r3, null);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 3, latest_resume_round: 3, latest_actor_anchor_round: 3 });
    expect(await ctx.env.DB.prepare("SELECT status FROM eval_results WHERE run_id = ? AND milestone = 3").bind(run.id).first("status")).toBe("pending");
    trained(learner, r4);
    await deliver(ctx, learner, r4, await model(3));
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 4, latest_actor_anchor_round: 3, latest_actor_is_delta: 1 });
  });

  it("uploads a resume on the next round when the resume timer is due, and grants the final round", async () => {
    const { ctx, run, learner, actor } = await chainSetup({ target_rounds: 3 });
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    await ctx.env.DB.prepare("UPDATE training_runs SET resume_requested_at = '1970-01-01T00:00:00.000Z' WHERE id = ?").bind(run.id).run();
    trained(learner, r2);
    await playShard(ctx, actor);
    const r3 = (await next(ctx, learner, r2)).body.lease as Lease;
    expect(r3.payload).toMatchObject({ target_round: 3, is_milestone: true, upload_resume: true, predecessor_id: r2.lease_id });
    await deliver(ctx, learner, r2, await model(1));
    trained(learner, r3);
    await deliver(ctx, learner, r3, null);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 3, status: "completed", latest_resume_round: 3 });
  });

  it("uses whatever anchor is committed when the predecessor fell back to a full upload", async () => {
    const { ctx, run, learner, actor } = await chainSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    trained(learner, r2);
    await playShard(ctx, actor);
    const r3 = (await next(ctx, learner, r2)).body.lease as Lease;
    expect(r3.payload.delta_base).toMatchObject({ round: 1 });
    // 第 2 轮被允许传 delta，但 delta 不划算、退回完整上传：锚点挪到第 2 轮，第 3 轮按第 2 轮做基底。
    await deliver(ctx, learner, r2, null);
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ latest_actor_anchor_round: 2 });
    trained(learner, r3);
    expect(await (await uploadActor(ctx, learner, r3, await model(1))).json()).toEqual({ error: "delta_base_unavailable" });
    await deliver(ctx, learner, r3, await model(2));
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 3, latest_actor_anchor_round: 2, latest_actor_is_delta: 1 });
  });

  it("refuses to commit the next round once its predecessor failed", async () => {
    const { ctx, learner, actor } = await chainSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    trained(learner, r2);
    await playShard(ctx, actor);
    const r3 = (await next(ctx, learner, r2)).body.lease as Lease;
    expect((await ctx.request(`/api/v1/tasks/${r2.lease_id}/fail`, { key: learner.key, body: { node_id: learner.nodeId, error: "upload failed" } })).status).toBe(200);
    trained(learner, r3);
    await upload(ctx, learner, r3.lease_id, "actor_model", "actor_model_3");
    expect(await (await complete(ctx, learner, r3.lease_id, learnReport(r3))).json()).toEqual({ error: "predecessor_failed" });
  });

  it("gives a handover round no successor and keeps it while it is delivered", async () => {
    const { ctx, learner, actor } = await chainSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    await ctx.env.DB.prepare("UPDATE task_leases SET payload_json = json_set(payload_json, '$.release_session', 1) WHERE id = ?").bind(r2.lease_id).run();
    trained(learner, r2);
    await playShard(ctx, actor);
    const { body } = await next(ctx, learner, r2);
    expect(body.lease).toBeNull();
    expect(await row(ctx, "task_leases", r2.lease_id)).toMatchObject({ status: "leased" });
  });

  it("goes through the normal order: another online learner is planned for, an unservable verification does not block", async () => {
    const { ctx, run, reg, learner, actor } = await chainSetup();
    const peer = await reg("peer", ["learner"]);
    await ctx.env.DB.prepare(`UPDATE worker_nodes SET dispatch_json = '{"roles":["learner"]}', last_seen_at = ? WHERE id = ?`)
      .bind(new Date().toISOString(), peer.nodeId).run();
    await ctx.env.DB.prepare("INSERT INTO eval_results (run_id, milestone, checkpoint_key, status, created_at) VALUES (?, 99, 'x', 'awaiting_verification', ?)")
      .bind(run.id, new Date().toISOString()).run();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    trained(learner, r2);
    await playShard(ctx, actor);
    const r3 = (await next(ctx, learner, r2)).body.lease as Lease;
    expect(r3.payload).toMatchObject({ target_round: 3, predecessor_id: r2.lease_id });
    expect(r3.payload).not.toHaveProperty("release_session");
  });

  it("keeps one background delivery per machine: only the named learning round survives the request", async () => {
    const s = await setup({ milestone_interval: 100 });
    const { ctx } = s;
    await ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
    const both = await s.node("both", ["learner", "actor"], [], undefined, undefined, undefined, V17);
    const actor = await s.node("actor2", ["actor"], [], undefined, undefined, undefined, V17);
    await learnRound(ctx, both);
    // 对弈租约 x 在后台收尾时领到第 2 轮学习（前驱记为 x，只用于计时去重）。
    const x = (await lease(ctx, both, "actor"))!;
    await playShard(ctx, actor);
    const res = await ctx.request("/api/v1/tasks/lease", { key: both.key, body: { node_id: both.nodeId, roles: ["learner"], games: [],
      live_sessions: both.sessions, finalizing_lease_id: x.lease_id } });
    const l2 = ((await res.json()) as any).lease as Lease;
    expect(l2.payload).toMatchObject({ kind: "learn_round", target_round: 2 });
    expect(await row(ctx, "task_leases", x.lease_id)).toMatchObject({ status: "leased" });
    // 第 2 轮训完要进后台，后台槽位只能是它：没交完的 x 按普通规则回收，下一轮照常接上。
    trained(both, l2);
    await playShard(ctx, actor);
    const l3 = (await next(ctx, both, l2)).body.lease as Lease;
    expect(l3.payload).toMatchObject({ target_round: 3, predecessor_id: l2.lease_id });
    expect(await row(ctx, "task_leases", x.lease_id)).toMatchObject({ status: "expired" });
    const live = await ctx.env.DB.prepare("SELECT id FROM task_leases WHERE node_id = ? AND status = 'leased' ORDER BY model_round")
      .bind(both.nodeId).all<{ id: string }>();
    expect(live.results.map((l) => l.id)).toEqual([l2.lease_id, l3.lease_id]);
  });

  it("validates the trained counts and leaves older clients on the old behaviour", async () => {
    const { ctx, run, reg, learner, actor } = await chainSetup();
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    trained(learner, r2);
    await playShard(ctx, actor);
    expect((await next(ctx, learner, r2, { finalizing_learn: null })).body).toEqual({ error: "invalid_finalizing_learn" });
    expect((await next(ctx, learner, r2, { finalizing_learn: { rows_added: 1 << 20, samples_trained: 0 } })).status).toBe(400);
    expect((await next(ctx, learner, r2, { finalizing_learn: [] })).status).toBe(400);
    // v16：同样的请求不接续；上一轮靠本地会话练到它的目标轮仍然保住，照旧等它交单。
    await reg("learner", ["learner"], { client_version: 16 });
    const old = await next(ctx, learner, r2);
    expect(old.body.lease).toBeNull();
    expect(await row(ctx, "task_leases", r2.lease_id)).toMatchObject({ status: "leased" });
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 1, session_node: learner.nodeId });
  });
  it("records why the old /lookahead declined on the round it was asked for (v16)", async () => {
    const { ctx, run, reg, learner, actor } = await chainSetup();
    await reg("learner", ["learner"], { client_version: 16 });
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    const c = counts(r2);
    const ask = async () => (await (await ctx.request(`/api/v1/tasks/${r2.lease_id}/lookahead`, { key: learner.key,
      body: { node_id: learner.nodeId, accepted_rows: c.rows_added, planned_samples: c.samples_trained } })).json() as any);
    expect(await ask()).toEqual({ lease: null, retry_after_sec: 5, reason: "waiting_for_shards" });
    trained(learner, r2);
    await deliver(ctx, learner, r2, await model(1));
    expect(await roundTelemetry(ctx, run.id, 2)).toMatchObject({ successor_wait: "waiting_for_shards" });
    expect(await roundTelemetry(ctx, run.id, 2)).not.toHaveProperty("background_delivery");
  });
  it("makes the chained round the handover round when a faster learner comes online, and chains nothing after it", async () => {
    const s = await setup({ milestone_interval: 16, samples_per_round: 65536, reuse: 4 });
    const { ctx, run } = s;
    await ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at = ? WHERE id = ?").bind(new Date(Date.now() - 3600_000).toISOString(), s.learner.nodeId).run();
    const hw = (name: string, roles: string[], gpu_name: string, gpu_vram_mb: number) =>
      s.node(name, roles, [], undefined, undefined, undefined, { ...V17, gpu_name, gpu_vram_mb });
    const rtx = await hw("4070tis", ["learner", "actor"], "NVIDIA GeForce RTX 4070 Ti SUPER", 16375);
    const l4 = await hw("colab-l4", ["actor"], "NVIDIA L4", 22563);
    const learnAs = async (n: TestNode) => {
      const res = await ctx.request("/api/v1/tasks/lease", { key: n.key, body: { node_id: n.nodeId, roles: ["learner", "actor"], games: ["go9"],
        driver: "pytorch", live_sessions: n.sessions ?? [] } });
      return ((await res.json()) as any).lease as Lease;
    };
    const r1 = await learnAs(rtx);
    trained(rtx, r1);
    await deliver(ctx, rtx, r1, null);
    await playShard(ctx, l4, 16384);
    const r2 = await learnAs(rtx);
    expect(r2.payload).toMatchObject({ target_round: 2 });
    expect(r2.payload).not.toHaveProperty("release_session");
    await ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,learner_seconds) VALUES(?,?,55)").bind(run.id, rtx.nodeId).run();
    // 第 2 轮训练期间，一台快得多的学习节点上线。
    const a100 = await hw("a100", ["learner"], "NVIDIA A100-SXM4-40GB", 40441);
    await ctx.request("/api/v1/tasks/lease", { key: a100.key, body: { node_id: a100.nodeId, roles: ["learner"], games: ["go9"], driver: "pytorch", live_sessions: [] } });
    trained(rtx, r2);
    await playShard(ctx, l4, 16384);
    const r3 = (await next(ctx, rtx, r2, { roles: ["learner", "actor"], games: ["go9"] })).body.lease as Lease;
    // 接续的这一轮就是交接轮：传完整权重和存档，交出会话。
    expect(r3.payload).toMatchObject({ target_round: 3, predecessor_id: r2.lease_id, release_session: true, upload_resume: true });
    expect(r3.payload).not.toHaveProperty("delta_base");
    await deliver(ctx, rtx, r2, await model(1));
    trained(rtx, r3);
    await playShard(ctx, l4, 16384);
    expect((await next(ctx, rtx, r3, { roles: ["learner"], games: ["go9"] })).body.lease).toBeNull();
    expect(await row(ctx, "task_leases", r3.lease_id)).toMatchObject({ status: "leased" });
  });

  it("serves a pending verification first while the round is delivered, then chains from the verification's /complete", async () => {
    const s = await setup({ milestone_interval: 1 });
    const { ctx } = s;
    await ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
    const learner = await s.node("learner17", ["learner"], [], undefined, undefined, undefined, V17);
    const actor = await s.node("actor17", ["actor"], [], undefined, undefined, undefined, V17);
    const evaluator = await s.node("engine", ["evaluator"], ["katago"], undefined, undefined, undefined, V17);
    await learnRound(ctx, learner);
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    expect(r2.payload).toMatchObject({ kind: "learn_round", target_round: 2 });
    // 第 2 轮训练期间，第 1 轮的评测交回来，等学习节点复核。
    const ev = (await lease(ctx, evaluator, "evaluator"))!;
    expect(ev.payload).toMatchObject({ kind: "eval_milestone", milestone: 1 });
    const sample = { game_id: "g1", opponent: "KataGo", rule: "standard", tengen_color: "black", result: "win", moves: [1] };
    await upload(ctx, evaluator, ev.lease_id, "report", JSON.stringify({ milestone: 1, game: "go9", win_rate: 0.65, games_played: 100, elo_estimate: null,
      wins: 60, draws: 10, losses: 30, sample_games: [sample], games: Array.from({ length: 100 }, (_, i) =>
        ({ ...sample, game_id: `g${i + 1}`, result: i < 60 ? "win" : i < 70 ? "draw" : "loss" })),
      katago_rows: [{ our_evals: 16, opponent: "KataGo", opponent_visits: 8, games: 100, wins: 60, draws: 10, losses: 30 }] }));
    expect((await complete(ctx, evaluator, ev.lease_id, { kind: "eval_done", milestone: 1, wall_sec: 2 })).status).toBe(200);

    trained(learner, r2);
    await playShard(ctx, actor);
    const v = (await next(ctx, learner, r2)).body.lease as Lease;
    expect(v.payload).toMatchObject({ kind: "verify_eval", milestone: 1 });
    expect(await row(ctx, "task_leases", r2.lease_id)).toMatchObject({ status: "leased" });
    expect(await stored(ctx, r2.lease_id)).toMatchObject({ successor_wait: "other_task:verify_eval" });

    const done = await ctx.request(`/api/v1/tasks/${v.lease_id}/complete`, { key: learner.key, body: {
      node_id: learner.nodeId,
      report: { kind: "verify_eval_done", outcome: "accepted", reason_code: null, log_e: null, milestone: 1, reason: null, wall_sec: 1 },
      next: { node_id: learner.nodeId, roles: ["learner"], games: [], live_sessions: learner.sessions,
        finalizing_lease_id: r2.lease_id, finalizing_learn: counts(r2) },
    } });
    const body = await done.json() as any;
    expect(body).toMatchObject({ ok: true });
    const r3 = body.next.lease as Lease;
    expect(r3.payload).toMatchObject({ kind: "learn_round", target_round: 3, predecessor_id: r2.lease_id, is_milestone: true, upload_resume: true });
    expect(await row(ctx, "task_leases", r2.lease_id)).toMatchObject({ status: "leased" });
  });
  it("carries the chained round's promised sample credit across a hot samples_per_round patch", async () => {
    const { ctx, run, admin, learner, actor } = await chainSetup();
    await playShard(ctx, actor, 2048);
    const r2 = (await lease(ctx, learner, "learner"))!;
    trained(learner, r2);
    const c = counts(r2);
    const r3 = (await next(ctx, learner, r2)).body.lease as Lease;
    const promised = Math.min(4096, r2.payload.run.sample_credit + c.rows_added * 4 - c.samples_trained);
    // 2048 行 × 复用 4 次，第 2 轮训完还剩足够额度，第 3 轮不需要新分片。
    expect(r3.payload).toMatchObject({ shards: [], sample_credit_from_session: true, run: { samples_per_round: 4096, sample_credit: promised } });
    expect((await ctx.request(`/api/v1/admin/runs/${run.id}`, { method: "PATCH", cookie: admin.cookie, body: { samples_per_round: 512 } })).status).toBe(200);
    await deliver(ctx, learner, r2, await model(1));
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ samples_per_round: 512, sample_credit: promised });
    trained(learner, r3);
    await deliver(ctx, learner, r3, await model(1));
    expect(await row(ctx, "training_runs", run.id)).toMatchObject({ current_round: 3 });
  });
});
