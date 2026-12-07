import { expect, it } from "vitest";
import worker from "../src/index";
import { prepareRound, setup, learnRound, lease, complete, playShard, verdict } from "./training";
import { ORIGIN, putBlob, requestUpload, upload } from "./helpers";

function meter(db: D1Database) {
  const uses: {read:number; written:number; sql:string}[]=[];
  const raw = new WeakMap<D1PreparedStatement,{stmt:D1PreparedStatement;sql:string}>();
  const add=(r:D1Result, sql:string)=>uses.push({read:r.meta.rows_read,written:r.meta.rows_written,sql});
  function wrap(stmt:D1PreparedStatement,sql:string):D1PreparedStatement {
    const framed = {
      bind: (...v:unknown[])=>wrap(stmt.bind(...v),sql),
      all: async()=>{const r=await stmt.all();add(r,sql);return r;},
      run: async()=>{const r=await stmt.run();add(r,sql);return r;},
      first: async(c?:string)=>{const r=await stmt.all<Record<string,unknown>>();add(r,sql);const row=r.results[0];return c ? row?.[c]??null : row??null;},
      raw: stmt.raw.bind(stmt),
    } as D1PreparedStatement;
    raw.set(framed,{stmt,sql}); return framed;
  }
  const measured={prepare:(sql:string)=>wrap(db.prepare(sql),sql),batch:async(stmts:D1PreparedStatement[])=>{
    const originals=stmts.map((s)=>raw.get(s)!);
    const r=await db.batch(originals.map((o)=>o.stmt));r.forEach((x,i)=>add(x,originals[i].sql));return r;
  },exec:db.exec.bind(db)} as D1Database;
  return {db:measured,async measure<T>(name:string, op:()=>Promise<T>|T){
    uses.length=0; const result=await op();
    const read=uses.reduce((a,x)=>a+x.read,0),written=uses.reduce((a,x)=>a+x.written,0);
    const writes=uses.filter(x=>x.written>0||x.read>2000).map(x=>`${x.written}w/${x.read}r ${x.sql.replace(/\s+/g," ").slice(0,70)}`).join(" | ");
    console.log(`${name}: ${read} read, ${written} written. ${writes}`);
    return {result,read,written};
  }};
}

it.each([2, 32])("bounds learning dispatch with a milestone every %i rounds", async milestone => {
  const {ctx, learner, actor} = await setup({milestone_interval: milestone});
  const m = meter(ctx.env.DB);
  ctx.env.DB = m.db;
  await learnRound(ctx, learner);
  await playShard(ctx, actor);
  const job = await m.measure("round 2 dispatch", () => lease(ctx, learner, "learner"));
  expect(job.result?.payload.upload_resume).toBe(milestone === 2);
  // 每轮供给多读一行已发布上传记录（docs/learner-pipeline.md）。
  expect(job.read).toBeLessThanOrEqual(42);
  expect(job.written).toBe(4);
});

it.each([2,3,4,5,8])("measures control-plane writes with %i shards and a piggybacked next lease",async(count)=>{
  const {ctx,learner,actor,run}=await setup({samples_per_round:65536,milestone_interval:1000});
  const raw=ctx.env.DB, m=meter(raw);ctx.env.DB=m.db;
  await learnRound(ctx,learner);
  await lease(ctx,learner,"learner");
  const idle=await m.measure("idle",()=>lease(ctx,learner,"learner"));
  expect(idle.written).toBe(0);
  expect(idle.read).toBeLessThanOrEqual(26);
  const excludeRun = () => ctx.request("/api/v1/tasks/lease", {
    key: learner.key, body: {node_id: learner.nodeId, roles:["learner"], games:[], live_sessions:learner.sessions, exclude_runs:[run.id]},
  });
  const excluded = await m.measure("idle with changed exclusions", excludeRun);
  expect(await excluded.result.json()).toMatchObject({lease:null, reason:"waiting_for_work"});
  expect(excluded.written).toBe(1);
  expect((await m.measure("idle with unchanged exclusions", excludeRun)).written).toBe(0);
  await raw.prepare("UPDATE worker_nodes SET last_seen_at='2000-01-01' WHERE id=?").bind(learner.nodeId).run();
  const touch=await m.measure("idle contact",()=>lease(ctx,learner,"learner"));expect(touch.written).toBe(1);
  expect(touch.read).toBeLessThanOrEqual(26);
  const direct = await m.measure("direct dispatch", () => lease(ctx,actor,"actor"));
  // +1：对弈按已发布上传记录的轮次派单（docs/learner-pipeline.md）。
  expect(direct.read).toBeLessThanOrEqual(31);
  expect(direct.written).toBeLessThanOrEqual(4);
  const first = direct.result!;
  const heartbeat=await m.measure("heartbeat",()=>ctx.request(`/api/v1/tasks/${first.lease_id}/heartbeat`,{key:actor.key,
    body:{node_id:actor.nodeId,evals_done:1,games_done:1,sps:1}}));expect(heartbeat.written).toBeLessThanOrEqual(2);
  expect(heartbeat.read).toBeLessThanOrEqual(6);
  const rows = Math.ceil(16384 / count);
  async function play(l:string) {
    await upload(ctx,actor,l,"shard","moves");
    const r=await ctx.request(`/api/v1/tasks/${l}/complete`,{key:actor.key,body:{node_id:actor.nodeId,timings:{total:90,run:84,upload:1,wait_before:2,gpu_util_pct:90},report:{
      kind:"self_play_done",rows_count:rows,epoch:0,model_rounds:[1],games_count:2,evals_spent:rows*32,wall_sec:10},
      next:{node_id:actor.nodeId,roles:["actor"],games:[],live_sessions:[],exclude_runs:["another-run"]}}});
    expect(r.status).toBe(200);return (await r.json() as any).next.lease;
  }
  const shard=await m.measure("shard (2 control requests)",()=>play(first.lease_id));
  const replay = await m.measure("replay next", () =>
    ctx.request(`/api/v1/tasks/${first.lease_id}/complete`, {key:actor.key,body:{node_id:actor.nodeId,report:{kind:"self_play_done"}}}));
  expect((await replay.result.json() as any).next.lease).toEqual(shard.result);
  expect(replay.written).toBe(0);
  expect(replay.read).toBeLessThanOrEqual(10);
  let nextActor = shard.result;
  for(let i=1;i<count;i++) nextActor=await play(nextActor.lease_id);
  const learn=(await lease(ctx,learner,"learner"))!;
  expect(learn.payload.shards).toHaveLength(count);
  for(let i=0;i<count;i++) nextActor=await play(nextActor.lease_id);
  const trained=await m.measure(`learn ${count} shards (2 control requests)`,async()=>{
    await prepareRound(ctx,learner,learn);
    const r=await ctx.request(`/api/v1/tasks/${learn.lease_id}/complete`,{key:learner.key,body:{node_id:learner.nodeId,
      timings:{total:58.6,train:49,verify:{replay:1,recompute:4},self_check:.3,compress:.5,wait_before:2},
      report:{kind:"learn_done",rows_added:rows*count,samples_trained:65536,session_id:learn.sessionId,shard_verdicts:learn.payload.shards.map((s:any)=>verdict(s.shard_id)),wall_sec:58.6},
      next:{node_id:learner.nodeId,roles:["learner"],games:[],live_sessions:learner.sessions}}});
    expect((await r.json() as any).next.lease.payload.kind).toBe("learn_round");
  });
  expect.soft(shard.written).toBeLessThanOrEqual(20);
  expect.soft(shard.read).toBeLessThanOrEqual(70);
  expect.soft(trained.written).toBeLessThanOrEqual(30 + 2*(count-2));
  expect.soft(trained.read).toBeLessThanOrEqual(128 + 23*(count-2));
});

it("bounds cold public, admin and hourly reads against 300,000 historical business rows",async()=>{
  const {ctx,run,admin,actor}=await setup();
  const db=ctx.env.DB, m=meter(db), now=new Date().toISOString(),future=new Date(Date.now()+600000).toISOString();
  // 历史任务在一天前结束：泳道按最近半小时取全部任务，窗口外的历史不该被读到
  const dayAgo=new Date(Date.now()-86400000).toISOString(),dayAgoDone=new Date(Date.now()-86400000+90000).toISOString();
  const seq=(size:number)=>`WITH RECURSIVE q(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM q WHERE i<${size}) `;
  await db.prepare(seq(50)+`INSERT INTO worker_nodes(id,user_id,node_name,machine_fingerprint,roles_json,capabilities_json,last_seen_at,created_at)
    SELECT 'bn'||i,?1,'bn'||i,'big'||i,'["actor"]','{"client_version":3}',?2,?2 FROM q`).bind(admin.user.id,now).run();
  for(let group=0;group<20;group++) {
    const prefix=`bulk_${group}_`;
    await db.batch([
      db.prepare(seq(5000)+`INSERT INTO task_leases(id,run_id,node_id,user_id,role,status,model_round,payload_json,leased_at,heartbeat_at,expires_at)
        SELECT ?1||i,?2,'bn'||(1+i%50),?3,'actor','leased',1,'{"kind":"self_play_batch"}',?4,?4,?5 FROM q`).bind(prefix,run.id,admin.user.id,dayAgo,future),
      db.prepare(seq(5000)+`INSERT INTO uploads(id,lease_id,run_id,user_id,kind,round,sha256,size_bytes,status,created_at,grant_times,last_grant_at)
        SELECT ?2||'/shards/'||?1||i||'/h',?1||i,?2,?3,'shard',1,'h',128,'committed',?4,json_array(?5),?4 FROM q`).bind(prefix,run.id,admin.user.id,now,Date.now()),
      db.prepare(seq(5000)+`INSERT INTO selfplay_shards(id,run_id,node_id,user_id,target_evals,model_round,object_key,sha256,size_bytes,evals_spent,games_count,
        rows_count,status,created_at,settled_at,model_rounds,consumed_in_round)
        SELECT ?1||i,?2,'bn'||(1+i%50),?3,64,1,?1||i,'h',128,64,1,10,'consumed',?4,?4,'[1]',1 FROM q`).bind(prefix,run.id,admin.user.id,now),
      db.prepare("UPDATE task_leases SET status='completed',completed_at=? WHERE status='leased' AND run_id=?").bind(dayAgoDone,run.id),
    ]);
  }
  await db.prepare(seq(5000)+`INSERT INTO round_metrics(run_id,round,evals_added,total_evals,games_added,rows_added,flops_added,total_flops,
    loss_total,loss_policy,loss_value,wall_sec,shards_ingested,created_at) SELECT ?1,i,1,i,1,1,1,i,1,1,1,1,2,?2 FROM q`).bind(run.id,now).run();
  ctx.env.DB=m.db;
  for(const [name,path] of [["overview","/api/v1/dashboard/overview"],["run",`/api/v1/runs/${run.id}`],["rounds",`/api/v1/runs/${run.id}/metrics/2000/2400`],["wide rounds",`/api/v1/runs/${run.id}/metrics/1000/4000`],["timing",`/api/v1/runs/${run.id}/timing`],["games",`/api/v1/runs/${run.id}/games`],["admin","/api/v1/admin/state"]]) {
    const stats=await m.measure(name,()=>ctx.request(path,{cookie:admin.cookie}));
    expect(stats.result.status).toBe(200);expect.soft(stats.read,name).toBeLessThanOrEqual(2000);
    if(name!=="admin") {
      expect(stats.written).toBe(0);
      const hit=await m.measure(name+" cache hit",()=>worker.fetch(new Request(ORIGIN+path),ctx.env));expect(hit.read).toBe(0);
    }
    if(name.includes("rounds")){
      const rounds=(await stats.result.json() as any).metrics.map((m:any)=>m.round);
      if(name==="rounds") expect(rounds).toEqual(Array.from({length:401},(_,i)=>2000+i));
      else {expect(rounds).toHaveLength(500);expect([rounds[0],rounds.at(-1)]).toEqual([1000,4000]);}
    }
    if(name==="run"){
      const body=await stats.result.json() as any;
      expect(body.metrics).toHaveLength(500);expect(body.metrics[0].round).toBe(1);expect(body.metrics.at(-1).round).toBe(5000);
    }
  }
  const cron=await m.measure("hourly",()=>worker.scheduled({} as ScheduledController,ctx.env));
  expect(cron.read).toBeLessThanOrEqual(2000);
},120_000);

it("uses uploads_current and actor_versions indexes with bounded reads on delayed resume upload and commit", async () => {
  const { ctx, run, admin, learner } = await setup({ milestone_interval: 32 });
  const raw = ctx.env.DB, m = meter(raw);
  ctx.env.DB = m.db;

  // Complete round 1 asynchronously (actor_model only; upload_resume = true).
  const r1 = (await lease(ctx, learner, "learner"))!;
  expect(r1.payload.upload_resume).toBe(true);
  r1.sessionId = crypto.randomUUID();
  await upload(ctx, learner, r1.lease_id, "actor_model", "actor_model_r1");
  expect((await complete(ctx, learner, r1.lease_id, {
    kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: r1.sessionId, shard_verdicts: [],
  })).status).toBe(200);

  // Populate 2,000 historical uploads rows across completed leases to catch any full-table scan.
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 600_000).toISOString();
  const seq = (n: number) => `WITH RECURSIVE q(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM q WHERE i < ${n}) `;
  await raw.batch([
    raw.prepare(
      seq(2000) +
      `INSERT INTO task_leases(id,run_id,node_id,user_id,role,status,model_round,payload_json,leased_at,heartbeat_at,expires_at)
       SELECT 'hist_'||i,?1,?2,?3,'actor','leased',1,'{"kind":"self_play_batch"}',?4,?4,?5 FROM q`,
    ).bind(run.id, learner.nodeId, admin.user.id, now, future),
    raw.prepare(
      seq(2000) +
      `INSERT INTO uploads(id,lease_id,run_id,user_id,kind,round,sha256,size_bytes,status,created_at,grant_times,last_grant_at)
       SELECT ?1||'/shards/hist_'||i||'/h', 'hist_'||i, ?1, ?2, 'shard', 1, 'h', 128,
         CASE WHEN i <= 1500 THEN 'deleted' ELSE 'committed' END, ?3, '[]', ?3 FROM q`,
    ).bind(run.id, admin.user.id, now),
    raw.prepare("UPDATE task_leases SET status='completed', completed_at=? WHERE id LIKE 'hist_%'").bind(now),
  ]);

  // Verify EXPLAIN QUERY PLAN chooses uploads_current / actor_versions (no SCAN uploads).
  const plan = async (sql: string, ...params: unknown[]) =>
    ((await raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>()).results)
      .map((r) => r.detail)
      .join(" | ");

  const supersedePlan = await plan(
    "UPDATE uploads SET status = 'superseded' WHERE lease_id = ? AND kind = ? AND kind <> 'replay_chunk' AND sha256 <> ? AND status IN ('issued', 'committed') AND status = 'issued'",
    r1.lease_id, "resume", "a".repeat(64),
  );
  const checkUploadsPlan = await plan(
    "SELECT id, kind, object_key, sha256, size_bytes FROM uploads WHERE lease_id = ? AND kind <> 'replay_chunk' AND status IN ('issued', 'committed') AND status = 'issued'",
    r1.lease_id,
  );
  const committedResumePlan = await plan(
    "SELECT 1 AS ok FROM uploads WHERE lease_id = ? AND kind = 'resume' AND kind <> 'replay_chunk' AND status IN ('issued', 'committed') AND status = 'committed' LIMIT 1",
    r1.lease_id,
  );
  const liveActorPlan = await plan(
    "SELECT 1 FROM uploads m WHERE m.run_id = ? AND m.kind = 'actor_model' AND m.round = ? AND m.status = 'committed' AND m.invalidated = 0 AND m.deleting = 0",
    run.id, 1,
  );
  for (const [label, detail] of [
    ["supersede", supersedePlan],
    ["checkUploads", checkUploadsPlan],
    ["committedResume", committedResumePlan],
  ]) {
    expect(detail, label).toMatch(/uploads_current/);
    expect(detail, label).not.toMatch(/SCAN uploads/);
  }
  expect(liveActorPlan, "liveActorModel").toMatch(/actor_versions/);
  expect(liveActorPlan, "liveActorModel").not.toMatch(/SCAN uploads/);

  // Measure actual D1 rows_read on delayed POST /uploads (resume), POST /resume, and idempotent retry.
  const grant = await m.measure("delayed resume POST /uploads", () =>
    requestUpload(ctx, learner, r1.lease_id, "resume", "delayed_resume_blob"),
  );
  expect(grant.result.status).toBe(201);
  expect(grant.read).toBeLessThanOrEqual(30);
  const grantJson = (await grant.result.json()) as { url: string; headers: Record<string, string> };
  await putBlob(ctx, grantJson, "delayed_resume_blob");

  const committed = await m.measure("delayed POST /tasks/:id/resume", () =>
    ctx.request(`/api/v1/tasks/${r1.lease_id}/resume`, { key: learner.key, body: { node_id: learner.nodeId } }),
  );
  expect(committed.result.status).toBe(200);
  expect(await committed.result.json()).toEqual({ ok: true, latest_resume_round: 1 });
  expect(committed.read).toBeLessThanOrEqual(35);

  const retry = await m.measure("idempotent POST /tasks/:id/resume retry", () =>
    ctx.request(`/api/v1/tasks/${r1.lease_id}/resume`, { key: learner.key, body: { node_id: learner.nodeId } }),
  );
  expect(retry.result.status).toBe(200);
  expect(await retry.result.json()).toEqual({ ok: true, latest_resume_round: 1 });
  expect(retry.read).toBeLessThanOrEqual(15);
  expect(retry.written).toBe(0);
});

it("serves read-only learner prefetch via pending_shards and actor_versions indexes with zero writes", async () => {
  const { ctx, run, admin, learner, actor } = await setup({ samples_per_round: 65536, milestone_interval: 1000 });
  const raw = ctx.env.DB, m = meter(raw);
  ctx.env.DB = m.db;

  // Advance round 0 -> 1 so actors can produce shards on round 1.
  await learnRound(ctx, learner);
  // Produce shard 1 so learner can lease round 1 -> 2.
  await playShard(ctx, actor, 16384);
  const activeLearn = (await lease(ctx, learner, "learner"))!;
  expect(activeLearn.payload.kind).toBe("learn_round");
  expect(activeLearn.payload.shards).toHaveLength(1);

  // Populate historical consumed shards and uploads to verify EXPLAIN QUERY PLAN & bounded D1 reads.
  const now = new Date().toISOString();
  const seq = (n: number) => `WITH RECURSIVE q(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM q WHERE i < ${n}) `;
  await raw.batch([
    raw.prepare(
      seq(2000) +
      `INSERT INTO selfplay_shards(id,run_id,node_id,user_id,target_evals,model_round,object_key,sha256,size_bytes,evals_spent,games_count,
        rows_count,status,created_at,settled_at,model_rounds,consumed_in_round)
       SELECT 'cons_'||i,?1,?2,?3,64,1,'cons_'||i,'h',128,64,1,10,'consumed',?4,?4,'[1]',1 FROM q`,
    ).bind(run.id, actor.nodeId, admin.user.id, now),
  ]);

  const pendingPlan = (
    await raw.prepare(
      `EXPLAIN QUERY PLAN SELECT s.id FROM selfplay_shards s
       LEFT JOIN node_comparison_flags f ON f.run_id = s.run_id AND f.node_id = s.node_id
       WHERE s.run_id = ? AND s.status = 'pending' AND s.epoch = ? AND s.model_round >= ?
         AND s.id NOT IN (SELECT value->>'$.shard_id' FROM json_each(COALESCE(?, '[]')))
       ORDER BY s.model_round ASC, s.created_at ASC, s.id LIMIT 32`,
    ).bind(run.id, 0, 0, JSON.stringify(activeLearn.payload.shards)).all<{ detail: string }>()
  ).results.map((r) => r.detail).join(" | ");
  expect(pendingPlan).toMatch(/pending_shards/);
  expect(pendingPlan).not.toMatch(/SCAN selfplay_shards/);

  const actorModelsPlan = (
    await raw.prepare(
      `EXPLAIN QUERY PLAN SELECT round, object_key, sha256, size_bytes FROM uploads
       WHERE run_id = ? AND kind = 'actor_model'
         AND status = 'committed' AND invalidated = 0 AND deleting = 0
         AND round BETWEEN ? AND ? AND round IN (SELECT value FROM json_each(?))
       ORDER BY round`,
    ).bind(run.id, 0, 2, "[1]").all<{ detail: string }>()
  ).results.map((r) => r.detail).join(" | ");
  expect(actorModelsPlan).toMatch(/actor_versions/);
  expect(actorModelsPlan).not.toMatch(/SCAN uploads/);

  // While learner is mid-training on round 2, actor finishes two new shards for round 3!
  await playShard(ctx, actor, 8192);
  await playShard(ctx, actor, 8192);

  const prefetched = await m.measure("learner POST /tasks/:id/prefetch", () =>
    ctx.request(`/api/v1/tasks/${activeLearn.lease_id}/prefetch`, {
      key: learner.key,
      body: { node_id: learner.nodeId },
    }),
  );
  expect(prefetched.result.status).toBe(200);
  expect(prefetched.written).toBe(0);
  expect(prefetched.read).toBeLessThanOrEqual(25);
  const body = (await prefetched.result.json()) as { shards: any[]; verify_models: any[] };
  // Only the 2 newly produced pending shards are returned (not the already-leased shard or 2000 consumed shards).
  expect(body.shards).toHaveLength(2);
  expect(body.verify_models).toHaveLength(1);
  expect(body.verify_models[0].round).toBe(1);
  for (const sh of body.shards) {
    const dl = await worker.fetch(new Request(sh.url), ctx.env);
    expect(dl.status).toBe(200);
  }

  // Actor leases return empty prefetch payload; mismatched node_id returns 404.
  const actorLease = (await lease(ctx, actor, "actor"))!;
  const actorOwn = await ctx.request(`/api/v1/tasks/${actorLease.lease_id}/prefetch`, {
    key: actor.key,
    body: { node_id: actor.nodeId },
  });
  expect(actorOwn.status).toBe(200);
  expect(await actorOwn.json()).toEqual({ shards: [], verify_models: [], actor_model: null });
  const wrongOwner = await ctx.request(`/api/v1/tasks/${activeLearn.lease_id}/prefetch`, {
    key: learner.key,
    body: { node_id: actor.nodeId },
  });
  expect(wrongOwner.status).toBe(404);

  // Final round of a bounded run (`nextRound >= target_rounds`) returns empty prefetch immediately.
  await raw.prepare("UPDATE training_runs SET target_rounds = 2 WHERE id = ?").bind(run.id).run();
  const finalPrefetch = await m.measure("final round learner prefetch", () =>
    ctx.request(`/api/v1/tasks/${activeLearn.lease_id}/prefetch`, {
      key: learner.key,
      body: { node_id: learner.nodeId },
    }),
  );
  expect(finalPrefetch.result.status).toBe(200);
  expect(await finalPrefetch.result.json()).toEqual({ shards: [], verify_models: [] });
});

it("bounds D1 reads/writes for actor prefetch, account peers, replay chunks, and delta weights against 2,000 historical rows", async () => {
  const { ctx, run, admin, learner, actor } = await setup({ milestone_interval: 100 });
  const raw = ctx.env.DB, m = meter(raw);
  await raw.prepare(
    `UPDATE worker_nodes SET capabilities_json = json_set(capabilities_json, '$.client_version', 11, '$.p2p_addrs', json('["192.168.1.50:41780"]'))
     WHERE id IN (?, ?)`,
  ).bind(learner.nodeId, actor.nodeId).run();
  await raw.prepare(`UPDATE service_settings SET min_client_version = 11 WHERE id = 1`).run();

  // Populate 2,000 historical uploads rows to catch any accidental full table scan.
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 600_000).toISOString();
  const seq = (n: number) => `WITH RECURSIVE q(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM q WHERE i < ${n}) `;
  await raw.batch([
    raw.prepare(
      seq(2000) +
      `INSERT INTO task_leases(id,run_id,node_id,user_id,role,status,model_round,payload_json,leased_at,heartbeat_at,expires_at)
       SELECT 'd1b_'||i,?1,?2,?3,'actor','leased',1,'{"kind":"self_play_batch"}',?4,?4,?5 FROM q`,
    ).bind(run.id, actor.nodeId, admin.user.id, now, future),
    raw.prepare(
      seq(2000) +
      `INSERT INTO uploads(id,lease_id,run_id,user_id,kind,round,sha256,size_bytes,status,created_at,grant_times,last_grant_at)
       SELECT ?1||'/shards/d1b_'||i||'/h', 'd1b_'||i, ?1, ?2, 'shard', 1, 'h', 128, 'committed', ?3, '[]', ?3 FROM q`,
    ).bind(run.id, admin.user.id, now),
    raw.prepare("UPDATE task_leases SET status='completed', completed_at=? WHERE id LIKE 'd1b_%'").bind(now),
  ]);

  const plan = async (sql: string, ...params: unknown[]) =>
    ((await raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>()).results)
      .map((r) => r.detail)
      .join(" | ");

  const peersPlan = await plan(
    `SELECT id, node_name, capabilities_json FROM worker_nodes WHERE user_id = ? AND status <> 'quarantined' AND last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT 32`,
    admin.user.id, now,
  );
  expect(peersPlan).toMatch(/USING INDEX worker_nodes_/);
  expect(peersPlan).not.toMatch(/SCAN worker_nodes/);

  const rollbackActorPlan = await plan(
    `UPDATE uploads SET invalidated = 1, retired_at = ? WHERE run_id = ? AND kind = 'actor_model' AND round > ? AND status = 'committed' AND invalidated = 0`,
    now, run.id, 1,
  );
  const rollbackChunkPlan = await plan(
    `UPDATE uploads SET invalidated = 1, retired_at = ? WHERE run_id = ? AND kind = 'replay_chunk' AND round > ? AND status = 'committed' AND invalidated = 0`,
    now, run.id, 1,
  );
  const adminChunkPlan = await plan(
    `SELECT id FROM uploads WHERE kind = 'replay_chunk' AND status = 'committed'`,
  );
  expect(rollbackActorPlan).toMatch(/actor_versions/);
  expect(rollbackActorPlan).not.toMatch(/SCAN uploads/);
  expect(rollbackChunkPlan).toMatch(/replay_chunk_versions/);
  expect(rollbackChunkPlan).not.toMatch(/SCAN uploads/);
  expect(adminChunkPlan).toMatch(/USING COVERING INDEX replay_chunk_versions/);

  const deltaBasePlan = await plan(
    `SELECT 1 FROM uploads d WHERE d.delta_base_key = ? AND d.status = 'committed' AND d.retired_at IS NULL`,
    "nonexistent",
  );
  expect(deltaBasePlan).toMatch(/actor_delta_base/);
  expect(deltaBasePlan).not.toMatch(/SCAN uploads/);

  const chunkShaPlan = await plan(
    `SELECT id, lease_id, object_key, sha256, size_bytes, status FROM uploads WHERE run_id = ? AND kind = 'replay_chunk' AND status IN ('issued', 'committed') AND invalidated = 0 AND deleting = 0 AND sha256 IN ('a')`,
    run.id,
  );
  expect(chunkShaPlan).toMatch(/replay_chunk_sha/);
  expect(chunkShaPlan).not.toMatch(/SCAN uploads/);

  // Round 1 anchor + async chunked resume.
  ctx.env.DB = m.db;
  const r1 = (await lease(ctx, learner, "learner"))!;
  r1.sessionId = "sess-d1b";
  await upload(ctx, learner, r1.lease_id, "actor_model", "anchor_r1");
  expect((await complete(ctx, learner, r1.lease_id, {
    kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: r1.sessionId, shard_verdicts: [],
  })).status).toBe(200);
  learner.sessions = [{ run_id: run.id, epoch: 0, round: 1, session_id: "sess-d1b" }];

  const chunkBody = "chunk_blob_1";
  const chunkSha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(chunkBody))))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const chunkGrant = await m.measure("replay_chunk POST /uploads", () =>
    requestUpload(ctx, learner, r1.lease_id, "replay_chunk", chunkBody),
  );
  expect(chunkGrant.result.status).toBe(201);
  expect(chunkGrant.read).toBeLessThanOrEqual(35);
  await putBlob(ctx, (await chunkGrant.result.json()) as any, chunkBody);

  await upload(ctx, learner, r1.lease_id, "resume", "state_resume_1");
  const chunkCommit = await m.measure("chunked POST /tasks/:id/resume", () =>
    ctx.request(`/api/v1/tasks/${r1.lease_id}/resume`, {
      key: learner.key,
      body: { node_id: learner.nodeId, replay_chunks: [chunkSha] },
    }),
  );
  expect(chunkCommit.result.status).toBe(200);
  expect(chunkCommit.read).toBeLessThanOrEqual(55);

  const peersReq = await m.measure("GET /api/v1/nodes/peers", () =>
    ctx.request(`/api/v1/nodes/peers?node_id=${encodeURIComponent(actor.nodeId)}`, {
      method: "GET",
      key: actor.key,
    }),
  );
  expect(peersReq.result.status).toBe(200);
  expect(peersReq.written).toBe(0);
  expect(peersReq.read).toBeLessThanOrEqual(15);

  // Produce a round-1 shard first, then hold an active round-1 actor lease while learner finishes round 2 as a delta.
  await playShard(ctx, actor);
  const actorR1 = (await lease(ctx, actor, "actor"))!;
  const r2 = (await lease(ctx, learner, "learner"))!;
  expect(r2.payload.delta_base).toBeTruthy();
  r2.sessionId = "sess-d1b";

  const deltaBody = "delta_r2_on_r1";
  const deltaSha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deltaBody))))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const deltaGrant = await m.measure("delta actor_model POST /uploads", () =>
    ctx.request(`/api/v1/tasks/${r2.lease_id}/uploads`, {
      key: learner.key,
      body: {
        node_id: learner.nodeId,
        kind: "actor_model",
        size_bytes: deltaBody.length,
        sha256: deltaSha,
        delta_base_sha256: r2.payload.delta_base.sha256,
      },
    }),
  );
  expect(deltaGrant.result.status).toBe(201);
  expect(deltaGrant.read).toBeLessThanOrEqual(35);
  await putBlob(ctx, (await deltaGrant.result.json()) as any, deltaBody);

  const deltaComplete = await m.measure("delta learn_done complete", () =>
    complete(ctx, learner, r2.lease_id, {
      kind: "learn_done", rows_added: 30, samples_trained: 60, session_id: r2.sessionId,
      shard_verdicts: r2.payload.shards.map((s: any) => verdict(s.shard_id)),
    }),
  );
  expect(deltaComplete.result.status).toBe(200);
  expect(deltaComplete.read).toBeLessThanOrEqual(90);

  const actorPrefetch = await m.measure("actor delta POST /tasks/:id/prefetch", () =>
    ctx.request(`/api/v1/tasks/${actorR1.lease_id}/prefetch`, {
      key: actor.key,
      body: { node_id: actor.nodeId },
    }),
  );
  expect(actorPrefetch.result.status).toBe(200);
  expect(actorPrefetch.written).toBe(0);
  expect(actorPrefetch.read).toBeLessThanOrEqual(15);
  expect(((await actorPrefetch.result.json()) as any).actor_model?.delta_base).toBeTruthy();
});

it("reads the swimlane ladder spans of 25 busy machines within the timing budget", async () => {
  const {ctx, run, admin} = await setup();
  const db = ctx.env.DB, m = meter(db), now = new Date().toISOString(), future = new Date(Date.now() + 600000).toISOString();
  const seq = (size: number) => `WITH RECURSIVE q(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM q WHERE i<${size}) `;
  await db.prepare(seq(25) + `INSERT INTO worker_nodes(id,user_id,node_name,machine_fingerprint,roles_json,capabilities_json,last_seen_at,created_at)
    SELECT 'lad'||i,?1,'lad'||i,'lad'||i,'["evaluator"]','{"client_version":13}',?2,?2 FROM q`).bind(admin.user.id, now).run();
  // 每台 4 盘在下；触发器给每台开一段
  await db.prepare(seq(100) + `INSERT INTO ladder_leases(id,game,first,second,opening,node_id,user_id,leased_at,expires_at)
    SELECT 'll'||i,'xiangqi','a','b',i,'lad'||(1+(i-1)/4),?1,?2,?3 FROM q`).bind(admin.user.id, now, future).run();
  ctx.env.DB = m.db;
  const stats = await m.measure("timing with 25 ladder machines", () => ctx.request(`/api/v1/runs/${run.id}/timing`));
  const ladder = (await stats.result.json() as any).ladder;
  expect(ladder).toHaveLength(25);
  expect(ladder.every((s: any) => s.ended_at === null && s.games === 4)).toBe(true);
  expect(stats.read).toBeLessThanOrEqual(2000);
});
