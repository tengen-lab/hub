import { expect, it } from "vitest";
import worker from "../src/index";
import { authenticate, createAuth } from "../src/auth";
import { completeLease } from "../src/scheduler";
import { ORIGIN, upload } from "./helpers";
import { complete, learnReport, learnRound, lease, playShard, prepareRound, setup } from "./training";

it("reclaims orphan self-play before dispatch and leaves one winner when two polls overlap", async () => {
  const { ctx, learner, actor, run } = await setup({ samples_per_round: 65536 });
  const db = ctx.env.DB;
  await learnRound(ctx, learner);
  const take = () => lease(ctx, actor, "actor");
  const live = () => db.prepare("SELECT id FROM task_leases WHERE node_id=? AND status='leased'").bind(actor.nodeId).all();
  const presence = () => db.prepare("SELECT status,current_run_id,current_role,current_lease_id FROM node_presence WHERE id=?").bind(actor.nodeId).first();
  const [first, second] = await Promise.all([take(), take()]);
  expect([first, second].filter(Boolean)).toHaveLength(1);
  const orphan = (first ?? second)!;
  expect((await live()).results).toEqual([{ id: orphan.lease_id }]);
  const [a, b] = await Promise.all([take(), take()]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
  const winner = (a ?? b)!;
  expect(winner.lease_id).not.toBe(orphan.lease_id);
  expect((await live()).results).toEqual([{ id: winner.lease_id }]);
  expect(await db.prepare("SELECT status,payload_json,completed_at FROM task_leases WHERE id=?").bind(orphan.lease_id).first())
    .toEqual({ status:"expired", payload_json:"{}", completed_at:expect.any(String) });
  expect(await db.prepare("SELECT leases FROM run_usage WHERE run_id=? AND role='actor' AND status='expired'").bind(run.id).first("leases")).toBe(1);
  expect(await presence()).toEqual({ status:"online", current_run_id:run.id, current_role:"actor", current_lease_id:winner.lease_id });
  const detail = await (await ctx.request(`/api/v1/runs/${run.id}`)).json() as any;
  expect(detail.supply.in_flight_rows).toBe(2000);
  for (const [id, cancel] of [[orphan.lease_id, true], [winner.lease_id, false]] as const) {
    const r = await ctx.request(`/api/v1/tasks/${id}/heartbeat`, { key:actor.key, body:{node_id:actor.nodeId, evals_done:0, games_done:0, sps:0} });
    expect(await r.json()).toMatchObject({cancel});
  }
});

it("reissues the orphan learning round with its session and settles its shard once", async () => {
  const { ctx, learner, actor, run } = await setup();
  const first = await learnRound(ctx, learner);
  const shard = await playShard(ctx, actor);
  const lost = (await lease(ctx, learner, "learner"))!;
  const fresh = (await lease(ctx, learner, "learner"))!;
  expect(fresh.lease_id).not.toBe(lost.lease_id);
  expect(fresh.payload).toMatchObject({kind:"learn_round", target_round:2, session_id:first.sessionId,
    run:{epoch:0}, resume_download:null, shards:[{shard_id:shard.lease_id}]});
  expect((await complete(ctx, learner, lost.lease_id, learnReport(lost))).status).toBe(409);
  await prepareRound(ctx, learner, fresh);
  expect((await complete(ctx, learner, fresh.lease_id, learnReport(fresh))).ok).toBe(true);
  expect(await ctx.env.DB.prepare("SELECT current_round,epoch,session_node FROM training_runs WHERE id=?").bind(run.id).first())
    .toEqual({current_round:2, epoch:0, session_node:learner.nodeId});
  expect(await ctx.env.DB.prepare("SELECT evals_contributed,games_contributed FROM worker_nodes WHERE id=?").bind(actor.nodeId).first())
    .toEqual({evals_contributed:60,games_contributed:2});
});

it("replays a no-work completion after work arrives without issuing another lease", async () => {
  const { ctx, learner, actor } = await setup();
  const bootstrap = (await lease(ctx, learner, "learner"))!;
  await prepareRound(ctx, learner, bootstrap);
  const body = {node_id:learner.nodeId, report:learnReport(bootstrap),
    next:{node_id:learner.nodeId, roles:["learner"], games:[], live_sessions:learner.sessions}};
  const submit = async () => (await (await ctx.request(`/api/v1/tasks/${bootstrap.lease_id}/complete`, {key:learner.key, body})).json()) as any;
  const response = await submit();
  expect(response.next).toMatchObject({lease:null,reason:"waiting_for_work"});
  await playShard(ctx, actor);
  expect((await submit()).next).toEqual(response.next);
  const fresh = (await lease(ctx, learner, "learner"))!;
  expect(fresh.payload.target_round).toBe(2);
  expect((await submit()).next).toBeNull();
  expect(await ctx.env.DB.prepare("SELECT status FROM task_leases WHERE id=?").bind(fresh.lease_id).first("status")).toBe("leased");
});

it("keeps a new grant when an overlapping poll finishes reading its request later", async () => {
  const { ctx, learner, actor } = await setup();
  await learnRound(ctx, learner);
  let onRead!: () => void, sendBody!: () => void;
  const reading = new Promise<void>(resolve => { onRead = resolve; });
  const bodyReady = new Promise<void>(resolve => { sendBody = resolve; });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      onRead();
      await bodyReady;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ node_id:actor.nodeId, roles:["actor"], games:[] })));
      controller.close();
    },
  }, { highWaterMark:0 });
  const delayed = worker.fetch(new Request(new URL("/api/v1/tasks/lease", ORIGIN), {
    method:"POST", headers:{ authorization:`Bearer ${actor.key}`, "content-type":"application/json" }, body,
  }), ctx.env);
  await reading;
  const winner = (await lease(ctx, actor, "actor"))!;
  sendBody();
  expect(await (await delayed).json()).toMatchObject({ lease:null });
  expect((await ctx.env.DB.prepare("SELECT id FROM task_leases WHERE node_id=? AND status='leased'").bind(actor.nodeId).all()).results)
    .toEqual([{ id:winner.lease_id }]);
});

it("rolls back an orphan learning round when the restarted process has lost its session", async () => {
  const { ctx, learner, actor, run } = await setup({ milestone_interval:10 });
  await learnRound(ctx, learner);
  const replay = await playShard(ctx, actor);
  await learnRound(ctx, learner);
  await playShard(ctx, actor);
  const lost = (await lease(ctx, learner, "learner"))!;
  expect(lost.payload.target_round).toBe(3);
  learner.sessions = [];
  const restart = (await lease(ctx, learner, "learner"))!;
  expect(restart.payload).toMatchObject({ target_round:2, session_id:null, resume_download:{sha256:expect.any(String)},
    shards:[{shard_id:replay.lease_id}], run:{id:run.id,epoch:1} });
  expect(await ctx.env.DB.prepare("SELECT status FROM task_leases WHERE id=?").bind(lost.lease_id).first("status")).toBe("expired");
  expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='system.run.rollback'").first("n")).toBe(1);
});

it("finishes an interrupted handoff once and ignores old completion retries after a fresh poll", async () => {
  const { ctx, learner } = await setup();
  await learnRound(ctx, learner);
  const producer = (await lease(ctx, learner, "actor"))!;
  await upload(ctx, learner, producer.lease_id, "shard", "moves");
  const body = {
    node_id: learner.nodeId,
    report: { kind:"self_play_done", epoch:0, model_rounds:[1], rows_count:1024 },
    next: { node_id:learner.nodeId, roles:["learner" as const], games:[], live_sessions:learner.sessions }
  };
  const identity = await authenticate(new Request(ORIGIN, { headers:{authorization:`Bearer ${learner.key}`} }),
    ctx.env, await createAuth(ctx.env));
  // Stop between the two real transactions, as if the handling Worker had exited.
  expect((await completeLease(ctx.env, identity!, producer.lease_id, body)).status).toBe(200);
  const retry = async () => (await (await ctx.request(`/api/v1/tasks/${producer.lease_id}/complete`, {key:learner.key,body})).json()) as any;
  const [a, b] = await Promise.all([retry(), retry()]);
  expect(a.next).toEqual(b.next);
  expect(a.next.lease.payload).toMatchObject({kind:"learn_round", shards:[{shard_id:producer.lease_id}], verify_models:[{round:1}]});
  const shard = new URL(a.next.lease.payload.shards[0].url);
  expect(new TextDecoder().decode(await (await ctx.request(shard.pathname + shard.search)).arrayBuffer())).toBe("moves");
  const replacement = (await lease(ctx, learner, "learner"))!;
  expect(replacement.lease_id).not.toBe(a.next.lease.lease_id);
  expect((await retry()).next).toBeNull();
  expect(await ctx.env.DB.prepare("SELECT id FROM task_leases WHERE status='leased'").all()).toMatchObject({results:[{id:replacement.lease_id}]});
});

it("restores the original run exclusions when a completion is retried before next was dispatched", async () => {
  const { ctx, learner, run, admin } = await setup({ priority: 100 });
  const bootstrap = (await lease(ctx, learner, "learner"))!;
  await prepareRound(ctx, learner, bootstrap);
  const created = await ctx.request("/api/v1/admin/runs", { cookie: admin.cookie, body: { game: "go9", arm: "mini", priority: 200 } });
  const excluded = (await created.json() as any).run.id;
  const body = {
    node_id: learner.nodeId, report: learnReport(bootstrap),
    next: { node_id: learner.nodeId, roles: ["learner" as const, "actor" as const], games: [], live_sessions: learner.sessions, exclude_runs: [excluded] },
  };
  const identity = await authenticate(new Request(ORIGIN, { headers: { authorization: `Bearer ${learner.key}` } }),
    ctx.env, await createAuth(ctx.env));
  expect((await completeLease(ctx.env, identity!, bootstrap.lease_id, body)).status).toBe(200);
  const retry = async (exclude_runs: string[]) => {
    const result = await ctx.request(`/api/v1/tasks/${bootstrap.lease_id}/complete`, {
      key: learner.key, body: { ...body, next: { ...body.next, exclude_runs } },
    });
    expect(result.status).toBe(200);
    return (await result.json() as any).next;
  };
  const resumed = await retry([run.id]);
  expect(resumed.lease).toMatchObject({ run_id: run.id, payload: { kind: "self_play_batch" } });
  expect(await retry([])).toEqual(resumed);
});

it.each(["poll", "complete with next"])("reclaims all grants left by an older worker on %s", async mode => {
  const { ctx, learner, actor } = await setup({ samples_per_round:65536 });
  await learnRound(ctx, learner);
  const first = (await lease(ctx, actor, "actor"))!;
  const db = ctx.env.DB;
  // Reproduce the old two-grant state, including a cursor pointing away from the task being completed.
  for (const id of ["legacy-a", "legacy-b"]) {
    await db.prepare(`INSERT INTO task_leases(id,run_id,node_id,user_id,role,status,payload_json,leased_at,heartbeat_at,expires_at,task_kind)
      SELECT ?,run_id,node_id,user_id,role,status,payload_json,leased_at,heartbeat_at,expires_at,task_kind FROM task_leases WHERE id=?`)
      .bind(id,first.lease_id).run();
  }
  await db.prepare("UPDATE worker_nodes SET current_lease_id='legacy-b' WHERE id=?").bind(actor.nodeId).run();
  let next;
  if (mode === "poll") {
    next = await lease(ctx, actor, "actor");
  } else {
    await upload(ctx, actor, first.lease_id, "shard", "games");
    const body = {node_id:actor.nodeId, report:{kind:"self_play_done", epoch:0, model_rounds:[1], rows_count:1024},
      next:{node_id:actor.nodeId, roles:["actor"], games:[]}};
    const done = await ctx.request(`/api/v1/tasks/${first.lease_id}/complete`, {key:actor.key,body});
    expect(done.ok).toBe(true);
    next = (await done.json() as any).next.lease;
  }
  expect((await db.prepare("SELECT id FROM task_leases WHERE node_id=? AND status='leased'").bind(actor.nodeId).all()).results)
    .toEqual([{id:next!.lease_id}]);
  expect((await db.prepare("SELECT id,status FROM task_leases WHERE id IN ('legacy-a','legacy-b') ORDER BY id").all()).results)
    .toEqual([{id:"legacy-a",status:"expired"},{id:"legacy-b",status:"expired"}]);
  expect(await db.prepare("SELECT status FROM task_leases WHERE id=?").bind(first.lease_id).first("status")).toBe(mode === "poll" ? "expired" : "completed");
});
