import { expect, it } from "vitest";
import { setup, prepareRound, verdict, complete, type Ctx } from "./training";
import { upload, type TestNode } from "./helpers";

const take = async (ctx: Ctx, node: TestNode, roles = ["learner","evaluator","actor"]) =>
  (await (await ctx.request("/api/v1/tasks/lease", { key: node.key, body: { node_id: node.nodeId, roles, live_sessions: node.sessions ?? [], games: ["go9"], driver: "pytorch" } })).json()) as any;

it("lets one node play, learn from memory, and evaluate without choosing a role", async () => {
  const { ctx, node } = await setup({ milestone_interval: 3, target_rounds: 3 });
  const solo = await node("solo", ["actor","evaluator","learner"], ["katago"]);
  for (let round=1;round<=3;round++) {
    if (round>1) {
      const { lease: a } = await take(ctx,solo);
      expect(a.payload.kind).toBe("self_play_batch");
      await upload(ctx,solo,a.lease_id,"shard","moves");
      expect((await complete(ctx,solo,a.lease_id,{kind:"self_play_done",epoch:0,model_rounds:[round-1]})).status).toBe(200);
    }
    const { lease: l } = await take(ctx,solo);
    expect(l.payload).toMatchObject({kind:"learn_round",session_id:round===1?null:solo.sessions![0].session_id,resume_download:null});
    await prepareRound(ctx,solo,l);
    expect((await complete(ctx,solo,l.lease_id,{kind:"learn_done",session_id:l.sessionId,shard_verdicts:l.payload.shards.map((s:any)=>verdict(s.shard_id))})).status).toBe(200);
  }
  expect((await take(ctx,solo)).lease.payload.kind).toBe("eval_milestone");
});

it("keeps a live learning session on its owner and leaves long evaluations to another eligible evaluator", async () => {
  const { ctx, node, run } = await setup({ milestone_interval: 1 });
  const owner=await node("owner", ["learner","actor","evaluator"],["katago"]);
  const peer=await node("peer", ["learner","actor","evaluator"],["katago"]);
  const l=(await take(ctx,owner)).lease;
  await prepareRound(ctx,owner,l);
  await complete(ctx,owner,l.lease_id,{kind:"learn_done",session_id:l.sessionId,shard_verdicts:[]});
  const protectedOwner=await take(ctx,owner);
  expect(protectedOwner.lease.payload.kind).toBe("self_play_batch");
  expect((await take(ctx,peer)).lease.payload.kind).toBe("eval_milestone");
  const info=await (await ctx.request(`/api/v1/runs/${run.id}`)).json() as any;
  expect(info.supply).toMatchObject({limit:2,in_flight:1});
});

it("prefers the faster available learner for a cold session", async () => {
  const {ctx, node, run, learner} = await setup();
  const fast=await node("faster",["learner"]);
  await ctx.env.DB.prepare("UPDATE worker_nodes SET dispatch_json=? WHERE id=?").bind(JSON.stringify({roles:["learner"],games:["go9"],driver:"pytorch"}),fast.nodeId).run();
  for (const [id,sec] of [[learner.nodeId,90],[fast.nodeId,35]]) await ctx.env.DB.prepare("INSERT INTO node_run_speeds(run_id,node_id,learner_seconds) VALUES(?,?,?)").bind(run.id,id,sec).run();
  expect((await take(ctx,learner,["learner"])).lease).toBeNull();
  expect((await take(ctx,fast,["learner"])).lease.payload.kind).toBe("learn_round");
});
