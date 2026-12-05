import { describe, expect, it } from "vitest";
import {
  canCoRunActorWithSession,
  computeGpuSpeedPriors,
  planEvaluation,
  planLearner,
  type ClusterNode,
} from "../src/planner";
import { SESSION_TTL_SEC } from "../src/timing";
import { putBlob, requestUpload, upload, type TestNode } from "./helpers";
import { complete, learnRound, lease, playShard, prepareRound, setup, verdict, type Ctx } from "./training";

const pollNode = async (
  ctx: Ctx,
  node: TestNode,
  roles: string[],
  games: string[] = ["go9"],
) =>
  (await (
    await ctx.request("/api/v1/tasks/lease", {
      key: node.key,
      body: {
        node_id: node.nodeId,
        roles,
        live_sessions: node.sessions ?? [],
        games,
        driver: "pytorch",
      },
    })
  ).json()) as any;

async function registerWithHardware(
  ctx: Ctx,
  key: string,
  name: string,
  roles: string[],
  gpuName: string,
  gpuVramMb: number,
  engines: string[] = [],
): Promise<TestNode> {
  const res = await ctx.request("/api/v1/nodes/register", {
    key,
    body: {
      node_name: name,
      machine_fingerprint: `fp-${name}-${crypto.randomUUID()}`,
      roles,
      capabilities: {
        client_version: 12,
        gpu_name: gpuName,
        gpu_vram_mb: gpuVramMb,
        external_engines: engines,
        internal_eval: true,
        eval_opponent_pairs: true,
      },
    },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { node_id: string };
  return { nodeId: body.node_id, key, sessions: [] };
}

function makeNode(overrides: Partial<ClusterNode> & { id: string }): ClusterNode {
  return {
    gpu_name: null,
    gpu_vram_mb: null,
    roles: ["actor"],
    can_learn: true,
    can_evaluate: true,
    can_play_external: false,
    internal_eval: true,
    eval_opponent_pairs: true,
    busy: false,
    active_role: null,
    active_run_id: null,
    actor_rows_per_sec: null,
    learner_seconds: null,
    ...overrides,
  };
}

describe("dynamic cluster planner (unit)", () => {
  const priors = computeGpuSpeedPriors([
    { node_id: "old-a100", gpu_name: "NVIDIA A100-SXM4-40GB", learner_seconds: 32.7, actor_seconds: 60, actor_rows: 18000 },
    { node_id: "old-4070", gpu_name: "NVIDIA GeForce RTX 4070 Ti SUPER", learner_seconds: 52, actor_seconds: 50, actor_rows: 7875 },
    { node_id: "old-l4", gpu_name: "NVIDIA L4", learner_seconds: 90, actor_seconds: 78, actor_rows: 8128 },
    { node_id: "old-2080", gpu_name: "NVIDIA GeForce RTX 2080 Ti", learner_seconds: 120, actor_seconds: 95, actor_rows: 7900 },
  ]);

  const baseCluster = (): ClusterNode[] => [
    makeNode({ id: "a100", gpu_name: "NVIDIA A100-SXM4-40GB", gpu_vram_mb: 40441, roles: ["learner", "actor"] }),
    makeNode({ id: "4070tis", gpu_name: "NVIDIA GeForce RTX 4070 Ti SUPER", gpu_vram_mb: 16375, roles: ["actor", "learner", "evaluator"], actor_rows_per_sec: 157.5, learner_seconds: 52 }),
    makeNode({ id: "l4-1", gpu_name: "NVIDIA L4", gpu_vram_mb: 22563, roles: ["actor", "learner", "evaluator"], can_play_external: true, actor_rows_per_sec: 104.2 }),
    makeNode({ id: "l4-2", gpu_name: "NVIDIA L4", gpu_vram_mb: 22563, roles: ["actor", "learner", "evaluator"], can_play_external: true, actor_rows_per_sec: 104.2 }),
    makeNode({ id: "2080-0", gpu_name: "NVIDIA GeForce RTX 2080 Ti", gpu_vram_mb: 22000, roles: ["actor", "evaluator"], can_play_external: true, actor_rows_per_sec: 88.0 }),
    makeNode({ id: "2080-1", gpu_name: "NVIDIA GeForce RTX 2080 Ti", gpu_vram_mb: 22000, roles: ["actor", "evaluator"], can_play_external: true, actor_rows_per_sec: 75.6 }),
  ];

  it("picks fresh A100 via GPU-class prior when online, falls back to 4070 Ti SUPER when A100 drops, then L4 when 4070 drops", () => {
    const full = planLearner({
      nodes: baseCluster(),
      sessionNodeId: null,
      resumeSynced: true,
      rowsPerRound: 16384,
      priors,
      hasPendingEval: true,
    });
    expect(full.bestNodeId).toBe("a100");

    const noA100 = planLearner({
      nodes: baseCluster().filter((n) => n.id !== "a100"),
      sessionNodeId: null,
      resumeSynced: true,
      rowsPerRound: 16384,
      priors,
      hasPendingEval: true,
    });
    expect(noA100.bestNodeId).toBe("4070tis");

    const noA100No4070 = planLearner({
      nodes: baseCluster().filter((n) => n.id !== "a100" && n.id !== "4070tis"),
      sessionNodeId: null,
      resumeSynced: true,
      rowsPerRound: 16384,
      priors,
      hasPendingEval: true,
    });
    expect(["l4-1", "l4-2"]).toContain(noA100No4070.bestNodeId);
  });

  it("triggers handover when A100 returns over 4070tis, but keeps session sticky between equal L4 peers", () => {
    const handover = planLearner({
      nodes: baseCluster(),
      sessionNodeId: "4070tis",
      resumeSynced: false,
      rowsPerRound: 16384,
      priors,
      hasPendingEval: false,
    });
    expect(handover.bestNodeId).toBe("a100");
    expect(handover.shouldHandover).toBe(true);
    expect(handover.canPreemptNow).toBe(false);

    const preempt = planLearner({
      nodes: baseCluster(),
      sessionNodeId: "4070tis",
      resumeSynced: true,
      rowsPerRound: 16384,
      priors,
      hasPendingEval: false,
    });
    expect(preempt.bestNodeId).toBe("a100");
    expect(preempt.shouldHandover).toBe(true);
    expect(preempt.canPreemptNow).toBe(true);

    const equalL4 = planLearner({
      nodes: baseCluster().filter((n) => n.id !== "a100" && n.id !== "4070tis"),
      sessionNodeId: "l4-1",
      resumeSynced: true,
      rowsPerRound: 16384,
      priors,
      hasPendingEval: false,
    });
    expect(equalL4.bestNodeId).toBe("l4-1");
    expect(equalL4.shouldHandover).toBe(false);
    expect(equalL4.canPreemptNow).toBe(false);
  });

  it("guards 16 GiB GPUs from co-running actor with a resident CUDAGraph learner session unless solo", () => {
    expect(canCoRunActorWithSession(16375, true)).toBe(false);
    expect(canCoRunActorWithSession(16375, false)).toBe(true);
    expect(canCoRunActorWithSession(22563, true)).toBe(true);
    expect(canCoRunActorWithSession(40441, true)).toBe(true);
  });

  it("routes milestone evaluations to cheaper idle actors and caps concurrency", () => {
    const nodes = baseCluster();
    const fastEval = planEvaluation({
      requestingNode: nodes.find((n) => n.id === "4070tis")!,
      allNodes: nodes,
      runStatus: "active",
      activeEvalCount: 0,
      pendingEvalCount: 2,
      rowsPerRound: 16384,
      roundSeconds: 33,
      priors,
      reservedLearnerId: "a100",
    });
    expect(fastEval.maxConcurrency).toBe(1);
    expect(fastEval.shouldYield).toBe(true);

    const slowEval = planEvaluation({
      requestingNode: nodes.find((n) => n.id === "2080-1")!,
      allNodes: nodes,
      runStatus: "active",
      activeEvalCount: 0,
      pendingEvalCount: 2,
      rowsPerRound: 16384,
      roundSeconds: 33,
      priors,
      reservedLearnerId: "a100",
    });
    expect(slowEval.shouldYield).toBe(false);

    // Concurrency caps at 1 when actor supply is not >= 1.25x learner demand.
    const capped = planEvaluation({
      requestingNode: nodes.find((n) => n.id === "2080-0")!,
      allNodes: nodes,
      runStatus: "active",
      activeEvalCount: 1,
      pendingEvalCount: 4,
      rowsPerRound: 16384,
      roundSeconds: 33,
      priors,
      reservedLearnerId: "a100",
    });
    expect(capped.maxConcurrency).toBe(1);
    expect(capped.shouldYield).toBe(true);

    // When actor supply has >= 25% surplus (e.g. slower 52s learner, 4 actors > 395 r/s) and >= 3 pending,
    // concurrency expands to 2.
    const expanded = planEvaluation({
      requestingNode: nodes.find((n) => n.id === "2080-0")!,
      allNodes: nodes.filter((n) => n.id !== "a100"),
      runStatus: "active",
      activeEvalCount: 1,
      pendingEvalCount: 3,
      rowsPerRound: 16384,
      roundSeconds: 60,
      priors,
      reservedLearnerId: "4070tis",
    });
    expect(expanded.maxConcurrency).toBe(2);
  });
});

describe("dynamic scheduling end-to-end (D1)", () => {
  it("recovers within SESSION_TTL_SEC (3.5 min) after a learner hard-drops without waiting 10 minutes", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 16 });
    const standby = await registerWithHardware(
      ctx,
      learner.key,
      "4070tis",
      ["learner", "actor"],
      "NVIDIA GeForce RTX 4070 Ti SUPER",
      16375,
    );

    // Primary learner runs round 1 (archived) and round 2 (unarchived).
    await learnRound(ctx, learner);
    await playShard(ctx, actor);
    const r2 = await learnRound(ctx, learner);
    expect(r2.payload.upload_resume).toBe(false);

    // Primary learner disappears for 4 minutes (> SESSION_TTL_SEC=210s, < old 600s CONTACT_TTL_SEC).
    const fourMinAgo = new Date(Date.now() - (SESSION_TTL_SEC + 30) * 1000).toISOString();
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(fourMinAgo, learner.nodeId),
      ctx.env.DB.prepare("UPDATE task_leases SET completed_at=?, heartbeat_at=? WHERE node_id=?").bind(fourMinAgo, fourMinAgo, learner.nodeId),
    ]);

    // Standby polls and immediately rolls back to round 1 and takes over round 2.
    const takeover = (await pollNode(ctx, standby, ["learner", "actor"])).lease;
    expect(takeover).toBeTruthy();
    expect(takeover.payload).toMatchObject({
      kind: "learn_round",
      target_round: 2,
      resume_download: { filename: "round_1_resume.pt" },
    });
    expect(takeover.heartbeat_interval_sec).toBe(45);
    expect(Math.abs(Date.parse(takeover.expires_at) - Date.now() - 180_000)).toBeLessThan(3000);
  });

  it("releases session immediately via POST /api/v1/sessions/release for zero-wait graceful shutdown", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 16 });
    const standby = await registerWithHardware(
      ctx,
      learner.key,
      "4070tis",
      ["learner", "actor"],
      "NVIDIA GeForce RTX 4070 Ti SUPER",
      16375,
    );

    // Round 1 saves resume, so latest_resume_round == current_round == 1.
    await learnRound(ctx, learner);
    await playShard(ctx, actor);

    const rel = await ctx.request("/api/v1/sessions/release", {
      key: learner.key,
      body: { node_id: learner.nodeId, run_ids: [run.id] },
    });
    expect(rel.status).toBe(200);
    expect(await rel.json()).toEqual({ ok: true, released: 1 });

    // Even though learner's last_seen_at is still fresh, standby takes over round 2 with 0 rollback!
    const next = (await pollNode(ctx, standby, ["learner", "actor"])).lease;
    expect(next.payload).toMatchObject({
      kind: "learn_round",
      run: { epoch: 0 },
      target_round: 2,
      resume_download: { filename: "round_1_resume.pt" },
    });
  });

  it("hands over with zero rollback when a fresh Colab A100 joins while 4070tis holds an unsaved session", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 16, samples_per_round: 65536, reuse: 4 });
    const rtx4070 = await registerWithHardware(
      ctx,
      learner.key,
      "4070tis",
      ["learner", "actor"],
      "NVIDIA GeForce RTX 4070 Ti SUPER",
      16375,
    );
    const l4Actor = await registerWithHardware(
      ctx,
      learner.key,
      "colab-l4-1",
      ["actor"],
      "NVIDIA L4",
      22563,
    );
    // Register historical A100 speed on an old offline node_id so a fresh Colab A100 inherits its prior.
    const oldA100 = await registerWithHardware(
      ctx,
      learner.key,
      "colab-a100-old",
      ["learner"],
      "NVIDIA A100-SXM4-40GB",
      40441,
    );
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id IN (?, ?)").bind(oldOffline, learner.nodeId, oldA100.nodeId),
      ctx.env.DB.prepare("INSERT INTO node_run_speeds(run_id,node_id,learner_seconds) VALUES(?,?,?)").bind(run.id, oldA100.nodeId, 32.5),
      ctx.env.DB.prepare("INSERT INTO node_run_speeds(run_id,node_id,learner_seconds,actor_seconds,actor_evals,actor_rows) VALUES(?,?,55,50,260000,7800)").bind(run.id, rtx4070.nodeId),
      ctx.env.DB.prepare("INSERT INTO node_run_speeds(run_id,node_id,actor_seconds,actor_evals,actor_rows) VALUES(?,?,75,260000,7800)").bind(run.id, l4Actor.nodeId),
    ]);

    // 4070tis bootstraps round 1 (archived) and trains round 2 (unarchived).
    const r1 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    expect(r1.payload.kind).toBe("learn_round");
    await prepareRound(ctx, rtx4070, r1);
    expect((await complete(ctx, rtx4070, r1.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: r1.sessionId, shard_verdicts: [] })).status).toBe(200);

    // l4Actor marks itself online with dispatch_json and produces shards.
    await playShard(ctx, l4Actor, 16384);
    const r2 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    expect(r2.payload).toMatchObject({ kind: "learn_round", target_round: 2, upload_resume: false });
    expect(r2.payload.release_session).toBeUndefined();
    await prepareRound(ctx, rtx4070, r2);
    expect((await complete(ctx, rtx4070, r2.lease_id, { kind: "learn_done", rows_added: 16384, samples_trained: 65536, session_id: r2.sessionId, shard_verdicts: r2.payload.shards.map((s: any) => verdict(s.shard_id)) })).status).toBe(200);
    // Restore realistic learner & round speeds (in-memory test completions take ~2ms and pull EMA down).
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE node_run_speeds SET learner_seconds=55 WHERE run_id=? AND node_id=?").bind(run.id, rtx4070.nodeId),
      ctx.env.DB.prepare("UPDATE training_runs SET round_seconds=55 WHERE id=?").bind(run.id),
    ]);

    // Fresh Colab A100 joins with a brand new node_id and no own row in node_run_speeds.
    const freshA100 = await registerWithHardware(
      ctx,
      learner.key,
      "colab-a100-fresh",
      ["learner", "actor"],
      "NVIDIA A100-SXM4-40GB",
      40441,
    );
    // Fresh A100 polls once so its dispatch_json is recorded; cannot take round 3 yet because round 2 isn't saved.
    const a100Wait = await pollNode(ctx, freshA100, ["learner", "actor"]);
    // It may pick up a self-play batch or wait, let's ensure l4 supplies round 3.
    if (a100Wait.lease) {
      await upload(ctx, freshA100, a100Wait.lease.lease_id, "shard", "a100-shard");
      expect((await complete(ctx, freshA100, a100Wait.lease.lease_id, { kind: "self_play_done", rows_count: 16384, epoch: 0, model_rounds: [2] })).status).toBe(200);
    } else {
      await playShard(ctx, l4Actor, 16384);
    }

    // 4070tis leases round 3: Hub sees freshA100 is online & much faster -> forces upload_resume + release_session!
    const r3 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    expect(r3.payload).toMatchObject({
      kind: "learn_round",
      target_round: 3,
      upload_resume: true,
      release_session: true,
    });

    // 4070tis completes round 3 asynchronously (actor_model only; resume upload follows via POST /resume).
    r3.sessionId = r2.sessionId;
    await upload(ctx, rtx4070, r3.lease_id, "actor_model", "actor_model_3");
    const c3 = await ctx.request(`/api/v1/tasks/${r3.lease_id}/complete`, {
      key: rtx4070.key,
      body: {
        node_id: rtx4070.nodeId,
        report: {
          kind: "learn_done",
          rows_added: 16384,
          samples_trained: 65536,
          session_id: r3.sessionId,
          shard_verdicts: r3.payload.shards.map((s: any) => verdict(s.shard_id)),
        },
        next: {
          node_id: rtx4070.nodeId,
          roles: ["learner", "actor"],
          games: ["go9"],
          live_sessions: [{ run_id: run.id, epoch: 0, round: 3, session_id: r3.sessionId }],
          driver: "pytorch",
        },
      },
    });
    expect(c3.status).toBe(200);
    const c3Body = (await c3.json()) as any;
    expect(c3Body.next).toMatchObject({ lease: null, reason: "handover_pending", retry_after_sec: 2 });

    // Session is still protected until resume commits.
    const midRun = await ctx.env.DB.prepare("SELECT session_node, latest_resume_round FROM training_runs WHERE id=?").bind(run.id).first<any>();
    expect(midRun).toEqual({ session_node: rtx4070.nodeId, latest_resume_round: 1 });

    // 4070tis uploads & commits round 3 resume -> Hub atomically clears session_node.
    const grant = await requestUpload(ctx, rtx4070, r3.lease_id, "resume", "resume_3_blob");
    expect(grant.status).toBe(201);
    await putBlob(ctx, (await grant.json()) as any, "resume_3_blob");
    const committed = await ctx.request(`/api/v1/tasks/${r3.lease_id}/resume`, {
      key: rtx4070.key,
      body: { node_id: rtx4070.nodeId },
    });
    expect(committed.status).toBe(200);

    const postRun = await ctx.env.DB.prepare("SELECT session_node, latest_resume_round, epoch FROM training_runs WHERE id=?").bind(run.id).first<any>();
    expect(postRun).toEqual({ session_node: null, latest_resume_round: 3, epoch: 0 });

    // Produce round 4 shard and verify fresh A100 seamlessly takes over with 0 rollback!
    await playShard(ctx, l4Actor, 16384);
    const r4 = (await pollNode(ctx, freshA100, ["learner", "actor"])).lease;
    expect(r4.payload).toMatchObject({
      kind: "learn_round",
      run: { epoch: 0 },
      target_round: 4,
      resume_download: { filename: "round_3_resume.pt" },
    });

    // 4070tis (even if it still reports the old live_session) receives discard_sessions and shifts to actor!
    rtx4070.sessions = [{ run_id: run.id, epoch: 0, round: 3, session_id: r3.sessionId }];
    const shifted = await pollNode(ctx, rtx4070, ["learner", "actor"]);
    expect(shifted.discard_sessions).toEqual([run.id]);
    expect(shifted.lease.payload.kind).toBe("self_play_batch");
  });

  it("preempts immediately with zero rollback when resume is already synced, and signals discard_sessions", async () => {
    const { ctx, run, learner } = await setup({ milestone_interval: 16, samples_per_round: 65536, reuse: 4 });
    const rtx4070 = await registerWithHardware(
      ctx,
      learner.key,
      "4070tis",
      ["learner", "actor"],
      "NVIDIA GeForce RTX 4070 Ti SUPER",
      16375,
    );
    const l4Actor = await registerWithHardware(
      ctx,
      learner.key,
      "colab-l4-1",
      ["actor"],
      "NVIDIA L4",
      22563,
    );
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(oldOffline, learner.nodeId).run();

    // 4070tis completes round 1 (which always saves resume -> latest_resume_round == 1 == current_round).
    const r1 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    await prepareRound(ctx, rtx4070, r1);
    expect((await complete(ctx, rtx4070, r1.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: r1.sessionId, shard_verdicts: [] })).status).toBe(200);
    await ctx.env.DB.prepare("UPDATE node_run_speeds SET learner_seconds=55 WHERE run_id=? AND node_id=?").bind(run.id, rtx4070.nodeId).run();

    await playShard(ctx, l4Actor, 16384);

    // Fresh A100 comes online (hardware prior 33s vs 4070tis 55s).
    const freshA100 = await registerWithHardware(
      ctx,
      learner.key,
      "colab-a100-new",
      ["learner", "actor"],
      "NVIDIA A100-SXM4-40GB",
      40441,
    );
    const r2 = (await pollNode(ctx, freshA100, ["learner", "actor"])).lease;
    expect(r2.payload).toMatchObject({
      kind: "learn_round",
      run: { epoch: 0 },
      target_round: 2,
      resume_download: { filename: "round_1_resume.pt" },
    });
    await prepareRound(ctx, freshA100, r2);
    expect((await complete(ctx, freshA100, r2.lease_id, { kind: "learn_done", rows_added: 16384, samples_trained: 65536, session_id: r2.sessionId, shard_verdicts: r2.payload.shards.map((s: any) => verdict(s.shard_id)) })).status).toBe(200);

    // 4070tis polls with its stale live_session -> told to discard it and assigned self_play_batch.
    const nextFor4070 = await pollNode(ctx, rtx4070, ["learner", "actor"]);
    expect(nextFor4070.discard_sessions).toEqual([run.id]);
    expect(nextFor4070.lease.payload.kind).toBe("self_play_batch");
  });

  it("caps active milestone evaluations and prefers lower-opportunity-cost idle evaluators, then shifts them to actor when idle", async () => {
    const { ctx, run, learner } = await setup({ milestone_interval: 1, samples_per_round: 65536, reuse: 4 });
    const fast = await registerWithHardware(
      ctx,
      learner.key,
      "4070tis",
      ["actor", "evaluator"],
      "NVIDIA GeForce RTX 4070 Ti SUPER",
      16375,
      ["katago"],
    );
    const slow = await registerWithHardware(
      ctx,
      learner.key,
      "colab-l4-2",
      ["actor", "evaluator"],
      "NVIDIA L4",
      22563,
      ["katago"],
    );
    // Advance two milestones (round 1 & round 2) so 2 pending eval_results exist.
    await learnRound(ctx, learner);
    await playShard(ctx, fast, 16384);
    await learnRound(ctx, learner);

    // Record real actor speeds and ensure both nodes have dispatch_json active.
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE worker_nodes SET dispatch_json=? WHERE id=?").bind(
        JSON.stringify({ roles: ["actor", "evaluator"], games: ["go9"], run_id: null, driver: "pytorch" }),
        slow.nodeId,
      ),
      ctx.env.DB.prepare("UPDATE worker_nodes SET dispatch_json=? WHERE id=?").bind(
        JSON.stringify({ roles: ["actor", "evaluator"], games: ["go9"], run_id: null, driver: "pytorch" }),
        fast.nodeId,
      ),
      ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,actor_seconds,actor_evals,actor_rows) VALUES(?,?,50,260000,8000)").bind(run.id, fast.nodeId),
      ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,actor_seconds,actor_evals,actor_rows) VALUES(?,?,80,260000,8000)").bind(run.id, slow.nodeId),
    ]);

    // 4070tis polls first while L4 is idle -> yields eval to cheaper L4 and takes self_play_batch!
    const fastJob = (await pollNode(ctx, fast, ["actor", "evaluator"])).lease;
    expect(fastJob.payload.kind).toBe("self_play_batch");

    // L4 polls -> picks up milestone 1 eval.
    const slowEval1 = (await pollNode(ctx, slow, ["actor", "evaluator"])).lease;
    expect(slowEval1.payload).toMatchObject({ kind: "eval_milestone", milestone: 1 });

    // While L4 is running milestone 1, another evaluator (2080ti) polls -> concurrency capped at 1, so it plays actor instead!
    const peer2080 = await registerWithHardware(
      ctx,
      learner.key,
      "2080ti-0",
      ["actor", "evaluator"],
      "NVIDIA GeForce RTX 2080 Ti",
      22000,
      ["katago"],
    );
    const peerJob = (await pollNode(ctx, peer2080, ["actor", "evaluator"])).lease;
    expect(peerJob.payload.kind).toBe("self_play_batch");

    // Complete both pending evals, then verify L4 automatically falls back to self_play_batch!
    await ctx.env.DB.prepare("UPDATE eval_results SET status='completed' WHERE run_id=?").bind(run.id).run();
    await ctx.env.DB.prepare("UPDATE task_leases SET status='completed', completed_at=? WHERE id=?").bind(new Date().toISOString(), slowEval1.lease_id).run();
    const l4Fallback = (await pollNode(ctx, slow, ["actor", "evaluator"])).lease;
    expect(l4Fallback.payload.kind).toBe("self_play_batch");
  });
});
