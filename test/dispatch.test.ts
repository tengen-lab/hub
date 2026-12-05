import { expect, it } from "vitest";
import { runSupply } from "../src/supply";
import type { TrainingRunRow } from "../src/types";
import { setup, prepareRound, verdict, complete, type Ctx } from "./training";
import { upload, type TestNode } from "./helpers";

const take = async (ctx: Ctx, node: TestNode, roles = ["learner","evaluator","actor"]) =>
  (await (await ctx.request("/api/v1/tasks/lease", { key: node.key, body: { node_id: node.nodeId, roles, live_sessions: node.sessions ?? [], games: ["go9"], driver: "pytorch" } })).json()) as any;

it("skips excluded runs for this poll only after an unsupported network failure", async () => {
  const { ctx, learner, admin, run } = await setup({ priority: 100 });
  const created = await ctx.request("/api/v1/admin/runs", { cookie: admin.cookie, body: { game: "go9", arm: "mini", priority: 1 } });
  const other = (await created.json() as any).run.id;
  const poll = async (exclude_runs: string[], run_id?: string) => {
    const res = await ctx.request("/api/v1/tasks/lease", { key: learner.key, body: {
      node_id: learner.nodeId, roles: ["learner"], games: [], live_sessions: [], exclude_runs, run_id,
    } });
    expect(res.status).toBe(200);
    return await res.json() as any;
  };
  const first = (await poll([])).lease;
  expect(first.run_id).toBe(run.id);
  const reason = "unsupported_network: example network";
  const failed = await ctx.request(`/api/v1/tasks/${first.lease_id}/fail`, {
    key: learner.key, body: { node_id: learner.nodeId, error: reason },
  });
  expect(failed.ok).toBe(true);
  expect(await ctx.env.DB.prepare("SELECT status,error_text FROM task_leases WHERE id=?").bind(first.lease_id).first())
    .toEqual({ status: "failed", error_text: reason });
  expect((await poll([run.id, ...Array(99).fill("unknown")])).lease.run_id).toBe(other);
  expect(await poll([run.id], run.id)).toMatchObject({ lease: null, reason: "waiting_for_work" });
  expect(await poll([run.id, other])).toMatchObject({ lease: null, reason: "waiting_for_work" });
  const node = await ctx.env.DB.prepare("SELECT verification_reason,self_check_failure,dispatch_json FROM worker_nodes WHERE id=?")
    .bind(learner.nodeId).first<{verification_reason:string|null; self_check_failure:string|null; dispatch_json:string}>();
  expect(node).toMatchObject({ verification_reason: null, self_check_failure: null });
  expect(JSON.parse(node!.dispatch_json).exclude_runs).toEqual([run.id, other]);
  expect((await take(ctx, learner, ["learner"])).lease.run_id).toBe(run.id);
});

it("validates exclusions before reclaiming a lease or completing its work", async () => {
  const { ctx, learner, run } = await setup();
  const job = (await take(ctx, learner, ["learner"])).lease;
  await prepareRound(ctx, learner, job);
  const next = { node_id: learner.nodeId, roles: ["actor"], games: [] };
  const report = { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: job.sessionId, shard_verdicts: [] };
  const submit = (exclude_runs: unknown) => ctx.request(`/api/v1/tasks/${job.lease_id}/complete`, {
    key: learner.key, body: { node_id: learner.nodeId, report, next: { ...next, exclude_runs } },
  });
  for (const excluded of [null, run.id, {}, [run.id, 5], Array(101).fill(run.id)]) {
    expect((await ctx.request("/api/v1/tasks/lease", { key: learner.key, body: { ...next, exclude_runs: excluded } })).status).toBe(400);
    expect((await submit(excluded)).status).toBe(400);
  }
  expect(await ctx.env.DB.prepare("SELECT status FROM task_leases WHERE id=?").bind(job.lease_id).first("status")).toBe("leased");
  const result = await submit(Array(100).fill(run.id));
  expect(result.status).toBe(200);
  const { next: idle } = await result.json() as any;
  expect(idle).toMatchObject({ lease: null, reason: "waiting_for_work", retry_after_sec: expect.any(Number) });
  expect(await (await submit([])).json()).toMatchObject({ ok: true, next: idle });
});

it("lets one node play, learn from memory, and evaluate without choosing a role", async () => {
  const { ctx, node } = await setup({ milestone_interval: 3, target_rounds: 3 });
  const solo = await node("solo", ["actor","evaluator","learner"], ["katago"]);
  for (let round=1;round<=3;round++) {
    if (round>1) {
      const { lease: a } = await take(ctx,solo);
      expect(a.payload.kind).toBe("self_play_batch");
      await upload(ctx,solo,a.lease_id,"shard","moves");
      expect((await complete(ctx,solo,a.lease_id,{kind:"self_play_done",rows_count:1024,epoch:0,model_rounds:[round-1]})).status).toBe(200);
    }
    const { lease: l } = await take(ctx,solo);
    expect(l.payload).toMatchObject({kind:"learn_round",session_id:round===1?null:solo.sessions![0].session_id,resume_download:null});
    await prepareRound(ctx,solo,l);
    expect((await complete(ctx,solo,l.lease_id,{kind:"learn_done",rows_added:0,samples_trained:0,session_id:l.sessionId,shard_verdicts:l.payload.shards.map((s:any)=>verdict(s.shard_id))})).status).toBe(200);
  }
  expect((await take(ctx,solo)).lease.payload.kind).toBe("eval_milestone");
});

it("keeps a live learning session on its owner and leaves long evaluations to another eligible evaluator", async () => {
  const { ctx, node, run } = await setup({ milestone_interval: 1 });
  const owner=await node("owner", ["learner","actor","evaluator"],["katago"]);
  const peer=await node("peer", ["learner","actor","evaluator"],["katago"]);
  const l=(await take(ctx,owner)).lease;
  await prepareRound(ctx,owner,l);
  await complete(ctx,owner,l.lease_id,{kind:"learn_done",rows_added:0,samples_trained:0,session_id:l.sessionId,shard_verdicts:[]});
  const protectedOwner=await take(ctx,owner);
  expect(protectedOwner.lease.payload.kind).toBe("self_play_batch");
  expect((await take(ctx,peer)).lease.payload.kind).toBe("eval_milestone");
  const info=await (await ctx.request(`/api/v1/runs/${run.id}`)).json() as any;
  expect(info.supply).toMatchObject({limit_rows:4096,in_flight_rows:2000});
});

it("prefers the faster available learner for a cold session", async () => {
  const {ctx, node, run, learner} = await setup();
  const fast=await node("faster",["learner"]);
  await ctx.env.DB.prepare("UPDATE worker_nodes SET dispatch_json=? WHERE id=?").bind(JSON.stringify({roles:["learner"],games:["go9"],driver:"pytorch"}),fast.nodeId).run();
  for (const [id,sec] of [[learner.nodeId,90],[fast.nodeId,35]]) await ctx.env.DB.prepare("INSERT INTO node_run_speeds(run_id,node_id,learner_seconds) VALUES(?,?,?)").bind(run.id,id,sec).run();
  expect((await take(ctx,learner,["learner"])).lease).toBeNull();
  expect((await take(ctx,fast,["learner"])).lease.payload.kind).toBe("learn_round");
});

it("replays completion without a second grant and never renews an expired lease", async () => {
  const { ctx, learner }=await setup();
  const l=(await take(ctx,learner,["learner"])).lease;
  expect(l.heartbeat_interval_sec).toBe(120);
  expect(Math.abs(Date.parse(l.expires_at)-Date.now()-600000)).toBeLessThan(2000);
  await prepareRound(ctx,learner,l);
  const body={node_id:learner.nodeId,report:{kind:"learn_done",rows_added:0,samples_trained:0,session_id:l.sessionId,shard_verdicts:[]},
    next:{node_id:learner.nodeId,roles:["actor"],games:[],live_sessions:learner.sessions}};
  const submit=()=>ctx.request(`/api/v1/tasks/${l.lease_id}/complete`,{key:learner.key,body});
  const r=await Promise.all([submit(),submit()]); expect(r.every(x=>x.ok)).toBe(true);
  const outputs=await Promise.all(r.map(x=>x.json() as Promise<any>));
  expect(outputs[1].next).toEqual(outputs[0].next);
  expect(await (await submit()).json()).toMatchObject({ ok:true, next:outputs[0].next });
  const next=outputs[0].next.lease;
  expect(await ctx.env.DB.prepare("SELECT id FROM task_leases WHERE status='leased'").all()).toMatchObject({results:[{id:next.lease_id}]});
  const stored=await ctx.env.DB.prepare("SELECT payload_json FROM task_leases WHERE id=?").bind(next.lease_id).first<string>("payload_json");
  expect(stored).not.toMatch(/https?:|sig=|X-Amz-/i);
  expect(next.payload.kind).toBe("self_play_batch");
  await ctx.env.DB.prepare("UPDATE task_leases SET expires_at='2000-01-01' WHERE id=?").bind(next.lease_id).run();
  const hb=await ctx.request(`/api/v1/tasks/${next.lease_id}/heartbeat`,{key:learner.key,body:{node_id:learner.nodeId,evals_done:1,games_done:1,sps:1}});
  expect(await hb.json()).toMatchObject({cancel:true,ok:false});
  expect(await (await submit()).json()).toEqual({ok:true,next:null});
});

it("checks stored key state immediately and only refreshes key usage after one hour",async()=>{
  const {ctx,learner}=await setup();
  const me=()=>ctx.request("/api/v1/me",{key:learner.key});
  expect((await me()).status).toBe(200);
  const first=await ctx.env.DB.prepare("SELECT lastRequest FROM apikey").first("lastRequest");
  expect(first).toBeTruthy(); await me();expect(await ctx.env.DB.prepare("SELECT lastRequest FROM apikey").first("lastRequest")).toBe(first);
  await ctx.env.DB.prepare("UPDATE apikey SET lastRequest='2020-01-01'").run();await me();
  expect(await ctx.env.DB.prepare("SELECT lastRequest FROM apikey").first("lastRequest")).not.toBe("2020-01-01");
  await ctx.env.DB.prepare("UPDATE apikey SET enabled=0").run();expect((await me()).status).toBe(401);
  await ctx.env.DB.prepare("UPDATE apikey SET enabled=1,expiresAt='2000-01-01'").run();expect((await me()).status).toBe(401);
});

it("continues a ready resident session before cold-starting a higher-priority line", async () => {
  const {ctx,learner,actor,admin,run}=await setup();
  const first=(await take(ctx,learner,["learner"])).lease;
  await prepareRound(ctx,learner,first);
  await complete(ctx,learner,first.lease_id,{kind:"learn_done",rows_added:0,samples_trained:0,session_id:first.sessionId,shard_verdicts:[]});
  const play=(await take(ctx,actor,["actor"])).lease;
  await upload(ctx,actor,play.lease_id,"shard","ready");
  await complete(ctx,actor,play.lease_id,{kind:"self_play_done",rows_count:1024,epoch:0,model_rounds:[1]});
  await ctx.request("/api/v1/admin/runs",{cookie:admin.cookie,body:{game:"go9",arm:"mini",priority:200}});
  const warm=(await take(ctx,learner)).lease;
  expect(warm.payload).toMatchObject({kind:"learn_round",run:{id:run.id},target_round:2,session_id:first.sessionId});
});

it("estimates finite ETA from sustained external actors, keeps warm learner from stealing full shards, and wakes quickly", async () => {
  const { ctx, node, run } = await setup({ samples_per_round: 65536, reuse: 4, milestone_interval: 32 });
  const warm = await node("warm-learner", ["learner", "actor"]);
  const actorA = await node("actor-a", ["actor"]);
  const actorB = await node("actor-b", ["actor"]);

  // Warm learner completes round 1 and holds the live session.
  const r1 = (await take(ctx, warm, ["learner"])).lease;
  await prepareRound(ctx, warm, r1);
  expect((await complete(ctx, warm, r1.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: r1.sessionId, shard_verdicts: [] })).status).toBe(200);

  // Set realistic speeds (evalsPerRow = 32): each external actor produces ~7350 rows in 90s (~2613 evals/s),
  // warm learner's own 90s budget takes 90s (1.25 * 90 = 112.5s), and round_seconds is 126s.
  await ctx.env.DB.prepare("UPDATE training_runs SET round_seconds=126 WHERE id=?").bind(run.id).run();
  for (const id of [actorA.nodeId, actorB.nodeId, warm.nodeId]) {
    await ctx.env.DB.prepare(
      `INSERT INTO node_run_speeds(run_id,node_id,actor_seconds,actor_evals,actor_rows) VALUES(?,?,90,235200,7350)
       ON CONFLICT(run_id,node_id) DO UPDATE SET actor_seconds=excluded.actor_seconds,actor_evals=excluded.actor_evals,actor_rows=excluded.actor_rows`,
    ).bind(run.id, id).run();
  }

  // Both external actors lease shards: total in_flight_rows = 14700 < needed_rows (16384).
  const a1 = (await take(ctx, actorA, ["actor"])).lease;
  const a2 = (await take(ctx, actorB, ["actor"])).lease;
  expect(a1.payload.kind).toBe("self_play_batch");
  expect(a2.payload.kind).toBe("self_play_batch");

  const runRow = (await ctx.env.DB.prepare("SELECT * FROM training_runs WHERE id=?").bind(run.id).first<TrainingRunRow>())!;
  const info = await runSupply(ctx.env.DB, runRow, Date.now(), warm.nodeId);
  expect(info.supply.in_flight_rows).toBe(14700);
  expect(info.supply.needed_rows).toBe(16384);
  expect(info.sustainedRowsPerSec).toBeGreaterThan(150);
  expect(Number.isFinite(info.eta)).toBe(true);
  expect(info.eta).toBeLessThan(info.ownSeconds! * 1.25);

  // Full 90s batch wouldn't fit (ownerEta ~100.3s <= 90 * 1.25 = 112.5s), but the gap-sized batch
  // (16384 - 14700 = 1684 rows -> 53888 evals, estPlaySec ~20.6s, 20.6 * 1.25 = 25.8s < 100.3s) DOES fit!
  const gapLease = (await take(ctx, warm, ["learner", "actor"])).lease;
  expect(gapLease.payload.kind).toBe("self_play_batch");
  expect(gapLease.payload.target_evals).toBe(53888);
  const storedGap = JSON.parse(
    (await ctx.env.DB.prepare("SELECT payload_json FROM task_leases WHERE id=?").bind(gapLease.lease_id).first<string>("payload_json"))!,
  );
  expect(storedGap.estimated_rows).toBe(1684);
  await ctx.env.DB.prepare("DELETE FROM task_leases WHERE id=?").bind(gapLease.lease_id).run();
  await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id=NULL WHERE id=?").bind(warm.nodeId).run();

  // When external actors are nearly finished (75s elapsed -> remaining 15s, ownerEta ~25.3s < 20.6 * 1.25 = 25.8s),
  // even the gap-sized batch doesn't fit, so warm learner does NOT steal a shard and polls back within 2..8s.
  const nearlyDone = new Date(Date.now() - 75_000).toISOString();
  await ctx.env.DB.prepare("UPDATE task_leases SET leased_at=? WHERE id IN (?,?)").bind(nearlyDone, a1.lease_id, a2.lease_id).run();
  const waited = await take(ctx, warm, ["learner", "actor"]);
  expect(waited.lease).toBeNull();
  expect(waited.reason).toBe("waiting_for_work");
  expect(waited.retry_after_sec).toBeGreaterThanOrEqual(2);
  expect(waited.retry_after_sec).toBeLessThanOrEqual(8);

  // Mixed ["learner", "actor"] node with NO prior self-play speed (ownSeconds === null) falls back to TARGET_SHARD_SEC (90s)
  // scaled to playEvals, so it still takes a gap-sized batch when an external actor is slow.
  await ctx.env.DB.prepare("DELETE FROM task_leases WHERE id=?").bind(a2.lease_id).run();
  await ctx.env.DB.prepare("UPDATE task_leases SET leased_at=? WHERE id=?").bind(new Date().toISOString(), a1.lease_id).run();
  await ctx.env.DB.prepare("UPDATE node_run_speeds SET actor_seconds=360,actor_evals=235200,actor_rows=7350 WHERE run_id=? AND node_id=?")
    .bind(run.id, actorA.nodeId).run();
  await ctx.env.DB.prepare("DELETE FROM node_run_speeds WHERE run_id=? AND node_id=?").bind(run.id, warm.nodeId).run();
  await ctx.env.DB.prepare(
    `INSERT INTO selfplay_shards(id,run_id,node_id,user_id,target_evals,model_round,object_key,sha256,size_bytes,evals_spent,games_count,rows_count,status,created_at,model_rounds,epoch)
     SELECT 'gap_seed',run_id,node_id,user_id,64000,1,'runs/x/s','0',1,64000,1,7800,'pending',leased_at,'[1]',0 FROM task_leases WHERE id=?`,
  ).bind(a1.lease_id).run();
  // Deficit = 16384 - 7800 - 7350 = 1234 rows -> 39488 evals (< cold-start 64000); estPlaySec = 90 * 39488 / 64000 = 55.5s, ownerEta > 360s.
  const coldHelper = (await take(ctx, warm, ["learner", "actor"])).lease;
  expect(coldHelper.payload.kind).toBe("self_play_batch");
  expect(coldHelper.payload.target_evals).toBe(Math.ceil(1234 * 32));
  await ctx.env.DB.prepare("DELETE FROM task_leases WHERE id=?").bind(coldHelper.lease_id).run();
  await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id=NULL WHERE id=?").bind(warm.nodeId).run();

  // When in-flight shards hit limit_rows (reason === "enough_workers"), mixed ["learner", "actor"] gets fast 2..8s retry,
  // while pure ["actor"] still uses regular retryDelay (>= 15s).
  await ctx.env.DB.prepare("DELETE FROM selfplay_shards WHERE id='gap_seed'").run();
  await ctx.env.DB.prepare("UPDATE task_leases SET payload_json=json_set(payload_json,'$.estimated_rows',65536) WHERE id=?").bind(a1.lease_id).run();
  const mixedEnough = await take(ctx, warm, ["learner", "actor"]);
  expect(mixedEnough.lease).toBeNull();
  expect(mixedEnough.reason).toBe("enough_workers");
  expect(mixedEnough.retry_after_sec).toBeGreaterThanOrEqual(2);
  expect(mixedEnough.retry_after_sec).toBeLessThanOrEqual(8);

  const actorIdle = await take(ctx, actorB, ["actor"]);
  expect(actorIdle.lease).toBeNull();
  expect(actorIdle.reason).toBe("enough_workers");
  expect(actorIdle.retry_after_sec).toBeGreaterThanOrEqual(15);

  // Pure learner waiting with no in-flight actors (eta = Infinity) uses fast fallback retry (5s).
  await ctx.env.DB.prepare("DELETE FROM task_leases WHERE status='leased'").run();
  const pureLearnerIdle = await take(ctx, warm, ["learner"]);
  expect(pureLearnerIdle.lease).toBeNull();
  expect(pureLearnerIdle.reason).toBe("waiting_for_work");
  expect(pureLearnerIdle.retry_after_sec).toBe(5);
});
