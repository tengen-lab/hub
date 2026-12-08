import { describe, expect, it } from "vitest";
import { learnerCanPlay, learnerGapEvals } from "../src/dispatch";
import {
  CO_RUN_NATIVE_ACTOR_MIN_VRAM_MB,
  canCoRunActorWithSession,
  computeGpuSpeedPriors,
  estimateGpuModelPrior,
  estimateLearnerSpeed,
  planEvaluation,
  planLearner,
  supportsNativeCudaSelfPlay,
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
  extraCaps: Record<string, unknown> = {},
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
        ...extraCaps,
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

  it("recognizes Colab G4 (RTX PRO 6000 Blackwell) with model_relative evidence for learner handover", () => {
    const priorsEmpty = computeGpuSpeedPriors([]);
    expect(estimateGpuModelPrior("NVIDIA RTX PRO 6000 Blackwell Server Edition")).toEqual({
      learnerSec: 24,
      actorRps: 360,
    });
    expect(estimateGpuModelPrior("NVIDIA RTX 6000 Ada Generation")).toEqual({
      learnerSec: 36,
      actorRps: 280,
    });

    const rtx4070 = makeNode({
      id: "4070tis",
      gpu_name: "NVIDIA GeForce RTX 4070 Ti SUPER",
      gpu_vram_mb: 16375,
      roles: ["learner", "actor"],
      learner_seconds: 79,
      actor_rows_per_sec: 150,
    });
    const peers = [
      rtx4070,
      makeNode({ id: "2080-0", gpu_name: "NVIDIA GeForce RTX 2080 Ti", gpu_vram_mb: 22563, roles: ["actor"], actor_rows_per_sec: 85 }),
      makeNode({ id: "2080-1", gpu_name: "NVIDIA GeForce RTX 2080 Ti", gpu_vram_mb: 22563, roles: ["actor"], actor_rows_per_sec: 85 }),
    ];

    const unknownBig = makeNode({
      id: "unknown-big",
      gpu_name: "Custom Accelerator X",
      gpu_vram_mb: 97887,
      roles: ["learner"],
      learner_seconds: null,
    });
    expect(estimateLearnerSpeed(unknownBig, priorsEmpty, rtx4070).evidence).toBe("cold_prior");
    const blockedCold = planLearner({
      nodes: [...peers, unknownBig],
      sessionNodeId: "4070tis",
      resumeSynced: true,
      rowsPerRound: 16384,
      priors: priorsEmpty,
      hasPendingEval: false,
    });
    expect(blockedCold.shouldHandover).toBe(false);
    expect(blockedCold.bestNodeId).toBe("4070tis");

    const colabG4 = makeNode({
      id: "colab-g4",
      gpu_name: "NVIDIA RTX PRO 6000 Blackwell Server Edition",
      gpu_vram_mb: 97887,
      roles: ["learner"],
      learner_seconds: null,
    });
    const estG4 = estimateLearnerSpeed(colabG4, priorsEmpty, rtx4070);
    expect(estG4.evidence).toBe("model_relative");
    expect(estG4.seconds).toBeCloseTo(79 * (24 / 52), 4);

    const handoverG4 = planLearner({
      nodes: [...peers, colabG4],
      sessionNodeId: "4070tis",
      resumeSynced: true,
      rowsPerRound: 16384,
      priors: priorsEmpty,
      hasPendingEval: false,
    });
    expect(handoverG4.shouldHandover).toBe(true);
    expect(handoverG4.canPreemptNow).toBe(true);
    expect(handoverG4.bestNodeId).toBe("colab-g4");
  });

  it("guards 16 GiB GPUs from co-running actor with a resident CUDAGraph learner session unless solo or native-cuda", () => {
    expect(CO_RUN_NATIVE_ACTOR_MIN_VRAM_MB).toBe(15.5 * 1024);
    expect(canCoRunActorWithSession(16375, true)).toBe(false);
    expect(canCoRunActorWithSession(16375, true, false)).toBe(false);
    expect(canCoRunActorWithSession(16375, true, true)).toBe(true);
    expect(canCoRunActorWithSession(15109, true, true)).toBe(false);
    expect(canCoRunActorWithSession(16375, false)).toBe(true);
    expect(canCoRunActorWithSession(22563, true)).toBe(true);
    expect(canCoRunActorWithSession(40441, true)).toBe(true);

    expect(supportsNativeCudaSelfPlay("native-cuda", "xiangqi", "0.31.0")).toBe(true);
    expect(supportsNativeCudaSelfPlay("native-cuda", "gomoku15_multirule", "0.31.0")).toBe(false);
    expect(supportsNativeCudaSelfPlay("native-cuda", "gomoku15_multirule", "0.32.0")).toBe(true);
    expect(supportsNativeCudaSelfPlay("native-cuda", "gomoku15_multirule", "0.32.1")).toBe(true);
    expect(supportsNativeCudaSelfPlay("native-cuda", "go9", "0.32.1")).toBe(false);
    expect(supportsNativeCudaSelfPlay("pytorch", "xiangqi", "0.32.1")).toBe(false);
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

    // When actor supply has >= 25% surplus (e.g. 4070tis measured at 64s/round, 4 actors ~374 r/s vs 256 r/s demand)
    // and >= 3 pending, concurrency expands to 2.
    const expanded = planEvaluation({
      requestingNode: nodes.find((n) => n.id === "2080-0")!,
      allNodes: nodes
        .filter((n) => n.id !== "a100")
        .map((n) => (n.id === "4070tis" ? { ...n, learner_seconds: 64 } : n)),
      runStatus: "active",
      activeEvalCount: 1,
      pendingEvalCount: 3,
      rowsPerRound: 16384,
      roundSeconds: 64,
      priors,
      reservedLearnerId: "4070tis",
    });
    expect(expanded.maxConcurrency).toBe(2);

    // Even if training_runs.round_seconds was inflated to 150s by a network spike, planEvaluation
    // uses the reserved A100's real speed (~32.7s) and keeps eval concurrency capped at 1!
    const immuneToSpike = planEvaluation({
      requestingNode: nodes.find((n) => n.id === "2080-0")!,
      allNodes: nodes,
      runStatus: "active",
      activeEvalCount: 0,
      pendingEvalCount: 4,
      rowsPerRound: 16384,
      roundSeconds: 150,
      priors,
      reservedLearnerId: "a100",
    });
    expect(immuneToSpike.maxConcurrency).toBe(1);
  });

  it("gives an evaluation to the machine that loses the least other work for the shortest time", () => {
    // A slow 1080 Ti that only evaluates and plays the public ladder, next to L4s doing self-play and evaluating 3x faster.
    const ladder = makeNode({ id: "1080ti", gpu_name: "NVIDIA GeForce GTX 1080 Ti", roles: ["evaluator"], can_play_external: true, eval_rate: 600, ladder: true });
    const l4 = (id: string) => makeNode({ id, gpu_name: "NVIDIA L4", roles: ["actor", "evaluator"], can_play_external: true,
      actor_rows_per_sec: 104.2, eval_rate: 1900, busy: true, active_role: "actor" });
    const learnerNode = makeNode({ id: "4070tis", gpu_name: "NVIDIA GeForce RTX 4070 Ti SUPER", roles: ["learner", "actor"], learner_seconds: 52 });
    const plan = (requesting: ClusterNode, nodes: ClusterNode[], pendingSec = 0) => planEvaluation({
      requestingNode: requesting, allNodes: nodes, runStatus: "active", activeEvalCount: 0, pendingEvalCount: 1,
      rowsPerRound: 16384, roundSeconds: 92, priors, reservedLearnerId: "4070tis", pendingSec, ladderNodeCount: 1,
    });
    const cluster = [ladder, l4("l4-1"), l4("l4-2"), learnerNode];
    // Half of the ladder for 3x as long costs more than a quarter of self-play: the ladder machine yields, the L4 does not.
    expect(plan(ladder, cluster).shouldYield).toBe(true);
    expect(plan({ ...cluster[1], busy: false, active_role: null }, cluster).shouldYield).toBe(false);
    // Without an L4 the ladder machine evaluates itself.
    expect(plan(ladder, [ladder, learnerNode]).shouldYield).toBe(false);
    // An evaluation nobody took for 15 minutes goes to whoever asks.
    expect(plan(ladder, cluster, 900).shouldYield).toBe(false);
    // Two machines with nothing else to do: the clearly faster idle one takes it.
    const spare = makeNode({ id: "spare-l4", gpu_name: "NVIDIA L4", roles: ["evaluator"], can_play_external: true, eval_rate: 1900 });
    const plain = { ...ladder, ladder: false };
    expect(plan(plain, [plain, spare, learnerNode]).shouldYield).toBe(true);
    expect(plan(spare, [plain, spare, learnerNode]).shouldYield).toBe(false);

    // Even past the 15-minute timeout, a slow evaluator still yields to a >=2x faster zero-cost idle evaluator.
    expect(plan(ladder, [ladder, spare, learnerNode], 900).shouldYield).toBe(true);

    // Pure evaluators do not consume self-play capacity and expand concurrency when >=2 evals are pending,
    // even if actor supplyRatio < 1.25; actor+evaluator nodes still stay capped at 1.
    const actorEval = makeNode({ id: "actor-eval", gpu_name: "NVIDIA RTX 2080 Ti", roles: ["actor", "evaluator"], can_play_external: true, actor_rows_per_sec: 120, eval_rate: 1200 });
    const pureCluster = [learnerNode, actorEval, spare];
    const purePlan = planEvaluation({
      requestingNode: spare, allNodes: pureCluster, runStatus: "active", activeEvalCount: 1, pendingEvalCount: 2,
      rowsPerRound: 16384, roundSeconds: 52, priors, reservedLearnerId: "4070tis", ladderNodeCount: 0,
    });
    expect(purePlan.maxConcurrency).toBe(2);
    expect(purePlan.shouldYield).toBe(false);
    const actorEvalPlan = planEvaluation({
      requestingNode: actorEval, allNodes: pureCluster, runStatus: "active", activeEvalCount: 1, pendingEvalCount: 2,
      rowsPerRound: 16384, roundSeconds: 52, priors, reservedLearnerId: "4070tis", ladderNodeCount: 0,
    });
    expect(actorEvalPlan.maxConcurrency).toBe(1);
    expect(actorEvalPlan.shouldYield).toBe(true);

    // Adding 3-4 extra GPUs (supplyRatio >= 1.75) with >= 4 pending evals scales mixed actor+evaluator concurrency up to 4.
    const extraGpus = [
      learnerNode,
      makeNode({ id: "g1", gpu_name: "NVIDIA L4", roles: ["actor", "evaluator"], can_play_external: true, actor_rows_per_sec: 200 }),
      makeNode({ id: "g2", gpu_name: "NVIDIA L4", roles: ["actor", "evaluator"], can_play_external: true, actor_rows_per_sec: 200 }),
      makeNode({ id: "g3", gpu_name: "NVIDIA L4", roles: ["actor", "evaluator"], can_play_external: true, actor_rows_per_sec: 200 }),
    ];
    const scaledPlan = planEvaluation({
      requestingNode: extraGpus[1], allNodes: extraGpus, runStatus: "active", activeEvalCount: 2, pendingEvalCount: 4,
      rowsPerRound: 16384, roundSeconds: 52, priors, reservedLearnerId: "4070tis", ladderNodeCount: 0,
    });
    expect(scaledPlan.maxConcurrency).toBe(4);
    expect(scaledPlan.shouldYield).toBe(false);
  });

  it("sizes big-VRAM learner gap shards cleanly without wasteful 3s micro-shards", () => {
    // A100: targetEvals = 262144 in 27.3s (~9602 evals/s).
    const targetEvals = 262144;
    const ownSec = 27.3;
    // Short 10s wait with 0 unassigned deficit -> minUsefulEvals (~12s) -> learnerCanPlay(10, 12) = false (wait cleanly!).
    const shortGap = learnerGapEvals(targetEvals, ownSec, 10, 0, 32);
    const shortSec = (ownSec * shortGap) / targetEvals;
    expect(shortSec).toBeGreaterThanOrEqual(11.9);
    expect(learnerCanPlay(10, shortSec)).toBe(false);

    // 25s wait with 0 unassigned deficit -> fills ~65% (~16.25s = ~156k evals) -> fits comfortably!
    const midGap = learnerGapEvals(targetEvals, ownSec, 25, 0, 32);
    const midSec = (ownSec * midGap) / targetEvals;
    expect(midSec).toBeGreaterThan(15);
    expect(midSec).toBeLessThan(18);
    expect(learnerCanPlay(25, midSec)).toBe(true);
  });
});

describe("dynamic scheduling end-to-end (D1)", () => {
  it("recovers within SESSION_TTL_SEC (3.5 min) after a v12 learner hard-drops without waiting 10 minutes", async () => {
    const { ctx, learner, actor } = await setup({ milestone_interval: 16 });
    const primary = await registerWithHardware(
      ctx,
      learner.key,
      "colab-a100",
      ["learner", "actor"],
      "NVIDIA A100-SXM4-40GB",
      40441,
    );
    const standby = await registerWithHardware(
      ctx,
      learner.key,
      "4070tis",
      ["learner", "actor"],
      "NVIDIA GeForce RTX 4070 Ti SUPER",
      16375,
    );

    // Primary v12 learner runs round 1 (archived) and round 2 (unarchived).
    await learnRound(ctx, primary);
    await playShard(ctx, actor);
    const r2 = await learnRound(ctx, primary);
    expect(r2.payload.upload_resume).toBe(false);

    // Primary learner disappears for 4 minutes (> SESSION_TTL_SEC=210s, < old 600s CONTACT_TTL_SEC).
    const fourMinAgo = new Date(Date.now() - (SESSION_TTL_SEC + 30) * 1000).toISOString();
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(fourMinAgo, primary.nodeId),
      ctx.env.DB.prepare("UPDATE task_leases SET completed_at=?, heartbeat_at=? WHERE node_id=?").bind(fourMinAgo, fourMinAgo, primary.nodeId),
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

  it("takes over immediately when a synced-round session owner goes offline (Codex H1)", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 16 });
    const primary = await registerWithHardware(
      ctx,
      learner.key,
      "colab-a100",
      ["learner", "actor"],
      "NVIDIA A100-SXM4-40GB",
      40441,
    );
    const standby = await registerWithHardware(
      ctx,
      learner.key,
      "4070tis",
      ["learner", "actor"],
      "NVIDIA GeForce RTX 4070 Ti SUPER",
      16375,
    );

    // Round 1 always saves resume, so current_round === latest_resume_round === 1.
    await learnRound(ctx, primary);
    await playShard(ctx, actor);

    const fourMinAgo = new Date(Date.now() - (SESSION_TTL_SEC + 30) * 1000).toISOString();
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(fourMinAgo, primary.nodeId),
      ctx.env.DB.prepare("UPDATE task_leases SET completed_at=?, heartbeat_at=? WHERE node_id=?").bind(fourMinAgo, fourMinAgo, primary.nodeId),
    ]);

    const takeover = (await pollNode(ctx, standby, ["learner", "actor"])).lease;
    expect(takeover).toBeTruthy();
    expect(takeover.payload).toMatchObject({
      kind: "learn_round",
      run: { id: run.id, epoch: 0 },
      target_round: 2,
      resume_download: { filename: "round_1_resume.pt" },
    });
  });

  it("protects slow handover resume uploads from premature session clearing and rollback (Claude C1 / Codex H2)", async () => {
    const { ctx, run, learner } = await setup({ milestone_interval: 16, samples_per_round: 65536, reuse: 4 });
    const rtx4070 = await registerWithHardware(ctx, learner.key, "4070tis", ["learner", "actor"], "NVIDIA GeForce RTX 4070 Ti SUPER", 16375);
    const l4Actor = await registerWithHardware(ctx, learner.key, "colab-l4-1", ["actor"], "NVIDIA L4", 22563);
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(oldOffline, learner.nodeId).run();

    const r1 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    await prepareRound(ctx, rtx4070, r1);
    expect((await complete(ctx, rtx4070, r1.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: r1.sessionId, shard_verdicts: [] })).status).toBe(200);
    await playShard(ctx, l4Actor, 16384);
    const r2 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    await prepareRound(ctx, rtx4070, r2);
    expect((await complete(ctx, rtx4070, r2.lease_id, { kind: "learn_done", rows_added: 16384, samples_trained: 65536, session_id: r2.sessionId, shard_verdicts: r2.payload.shards.map((s: any) => verdict(s.shard_id)) })).status).toBe(200);
    await ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,learner_seconds) VALUES(?,?,55)").bind(run.id, rtx4070.nodeId).run();

    const a100 = await registerWithHardware(ctx, learner.key, "a100-new", ["learner"], "NVIDIA A100-SXM4-40GB", 40441);
    await pollNode(ctx, a100, ["learner"]);
    await playShard(ctx, l4Actor, 16384);

    const r3 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    expect(r3.payload).toMatchObject({ target_round: 3, upload_resume: true, release_session: true });
    r3.sessionId = r2.sessionId;
    await upload(ctx, rtx4070, r3.lease_id, "actor_model", "actor_model_3");
    expect((await complete(ctx, rtx4070, r3.lease_id, { kind: "learn_done", rows_added: 16384, samples_trained: 65536, session_id: r3.sessionId, shard_verdicts: r3.payload.shards.map((s: any) => verdict(s.shard_id)) })).status).toBe(200);

    // Issue the resume upload (simulating slow R2 PUT in flight).
    const grant = await requestUpload(ctx, rtx4070, r3.lease_id, "resume", "slow_resume_3");
    expect(grant.status).toBe(201);

    // Even if rtx4070 polls with empty live_sessions during the grace window, Hub must NOT clear session_node.
    rtx4070.sessions = [];
    await pollNode(ctx, rtx4070, ["learner", "actor"]);
    // And even if a100 polls right now, Hub must NOT roll back round 3 -> round 1!
    await pollNode(ctx, a100, ["learner"]);
    const mid = await ctx.env.DB.prepare("SELECT epoch, current_round, session_node FROM training_runs WHERE id=?").bind(run.id).first<any>();
    expect(mid).toEqual({ epoch: 0, current_round: 3, session_node: rtx4070.nodeId });

    // Once the slow resume upload finishes and commits, session clears cleanly with epoch=0.
    await putBlob(ctx, (await grant.json()) as any, "slow_resume_3");
    const committed = await ctx.request(`/api/v1/tasks/${r3.lease_id}/resume`, {
      key: rtx4070.key,
      body: { node_id: rtx4070.nodeId },
    });
    expect(committed.status).toBe(200);
    const post = await ctx.env.DB.prepare("SELECT epoch, current_round, latest_resume_round, session_node FROM training_runs WHERE id=?").bind(run.id).first<any>();
    expect(post).toEqual({ epoch: 0, current_round: 3, latest_resume_round: 3, session_node: null });
  });

  it("handles interleaved multi-run tasks during handover and guards late commitResume (Codex H3)", async () => {
    const { ctx, run: runA, learner, admin } = await setup({ milestone_interval: 16, samples_per_round: 65536, reuse: 4 });
    const runBRes = await ctx.request("/api/v1/admin/runs", { cookie: admin.cookie, body: { game: "go9", arm: "mini", priority: 1, samples_per_round: 4096, reuse: 4 } });
    const runB = ((await runBRes.json()) as any).run;
    const rtx4070 = await registerWithHardware(ctx, learner.key, "4070tis", ["learner", "actor"], "NVIDIA GeForce RTX 4070 Ti SUPER", 16375);
    const l4Actor = await registerWithHardware(ctx, learner.key, "colab-l4-1", ["actor"], "NVIDIA L4", 22563);
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(oldOffline, learner.nodeId).run();

    // Advance runA to round 2 (unsaved), then trigger handover on round 3.
    const a1 = (await pollNode(ctx, rtx4070, ["learner"], ["go9"])).lease;
    await prepareRound(ctx, rtx4070, a1);
    expect((await complete(ctx, rtx4070, a1.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: a1.sessionId, shard_verdicts: [] })).status).toBe(200);
    await playShard(ctx, l4Actor, 16384);
    const a2 = (await pollNode(ctx, rtx4070, ["learner"])).lease;
    await prepareRound(ctx, rtx4070, a2);
    expect((await complete(ctx, rtx4070, a2.lease_id, { kind: "learn_done", rows_added: 16384, samples_trained: 65536, session_id: a2.sessionId, shard_verdicts: a2.payload.shards.map((s: any) => verdict(s.shard_id)) })).status).toBe(200);
    await ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,learner_seconds) VALUES(?,?,55)").bind(runA.id, rtx4070.nodeId).run();

    const a100 = await registerWithHardware(ctx, learner.key, "a100-new", ["learner"], "NVIDIA A100-SXM4-40GB", 40441);
    await ctx.request("/api/v1/tasks/lease", {
      key: a100.key,
      body: { node_id: a100.nodeId, roles: ["learner"], games: ["go9"], run_id: runA.id, live_sessions: [], driver: "pytorch" },
    });
    await playShard(ctx, l4Actor, 16384);

    const a3 = (await (await ctx.request("/api/v1/tasks/lease", {
      key: rtx4070.key,
      body: { node_id: rtx4070.nodeId, roles: ["learner"], games: ["go9"], run_id: runA.id, live_sessions: rtx4070.sessions, driver: "pytorch" },
    })).json() as any).lease;
    expect(a3.payload).toMatchObject({ run: { id: runA.id }, target_round: 3, release_session: true });
    a3.sessionId = a2.sessionId;
    await upload(ctx, rtx4070, a3.lease_id, "actor_model", "a_model_3");
    expect((await complete(ctx, rtx4070, a3.lease_id, { kind: "learn_done", rows_added: 16384, samples_trained: 65536, session_id: a3.sessionId, shard_verdicts: a3.payload.shards.map((s: any) => verdict(s.shard_id)) })).status).toBe(200);
    rtx4070.sessions = [{ run_id: runA.id, epoch: 0, round: 3, session_id: a3.sessionId }];

    // Interleaved task on runB overwrites worker_nodes.current_lease_id on rtx4070.
    const b1 = (await (await ctx.request("/api/v1/tasks/lease", {
      key: rtx4070.key,
      body: { node_id: rtx4070.nodeId, roles: ["learner"], games: ["go9"], run_id: runB.id, live_sessions: rtx4070.sessions, driver: "pytorch" },
    })).json() as any).lease;
    expect(b1.payload.run.id).toBe(runB.id);
    await prepareRound(ctx, rtx4070, b1);
    expect((await complete(ctx, rtx4070, b1.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: b1.sessionId, shard_verdicts: [] })).status).toBe(200);
    const bothSessions = [{ run_id: runA.id, epoch: 0, round: 3, session_id: a3.sessionId }, ...(rtx4070.sessions ?? [])];

    // Now poll specifically for runA: even though current_lease_id points to runB, runA must STILL report handover_pending!
    await playShard(ctx, l4Actor, 16384);
    const pollA = await (await ctx.request("/api/v1/tasks/lease", {
      key: rtx4070.key,
      body: { node_id: rtx4070.nodeId, roles: ["learner"], games: ["go9"], run_id: runA.id, live_sessions: bothSessions, driver: "pytorch" },
    })).json() as any;
    expect(pollA).toMatchObject({ lease: null, reason: "handover_pending" });

    // If runA later advances to round 4 (e.g. after handover grace expires), a late commitResume for round 3 must NOT clear round 4's session!
    const oldCompleted = new Date(Date.now() - 180_000).toISOString();
    await ctx.env.DB.prepare("UPDATE task_leases SET completed_at=? WHERE id=?").bind(oldCompleted, a3.lease_id).run();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(oldOffline, a100.nodeId).run();
    const a4 = (await (await ctx.request("/api/v1/tasks/lease", {
      key: rtx4070.key,
      body: { node_id: rtx4070.nodeId, roles: ["learner"], games: ["go9"], run_id: runA.id, live_sessions: bothSessions, driver: "pytorch" },
    })).json() as any).lease;
    expect(a4.payload.target_round).toBe(4);
    a4.sessionId = a3.sessionId;
    await upload(ctx, rtx4070, a4.lease_id, "actor_model", "a_model_4");
    expect((await complete(ctx, rtx4070, a4.lease_id, { kind: "learn_done", rows_added: 16384, samples_trained: 65536, session_id: a4.sessionId, shard_verdicts: a4.payload.shards.map((s: any) => verdict(s.shard_id)) })).status).toBe(200);

    const g3 = await requestUpload(ctx, rtx4070, a3.lease_id, "resume", "late_resume_3");
    expect(g3.status).toBe(201);
    await putBlob(ctx, (await g3.json()) as any, "late_resume_3");
    expect((await ctx.request(`/api/v1/tasks/${a3.lease_id}/resume`, { key: rtx4070.key, body: { node_id: rtx4070.nodeId } })).status).toBe(200);

    const stateA = await ctx.env.DB.prepare("SELECT current_round, latest_resume_round, session_node, session_id FROM training_runs WHERE id=?").bind(runA.id).first<any>();
    expect(stateA).toEqual({ current_round: 4, latest_resume_round: 3, session_node: rtx4070.nodeId, session_id: a4.sessionId });
  });

  it("does not emit discard_sessions for a valid paused run's resident session (Codex H5 / Claude M2)", async () => {
    const { ctx, run, learner, admin } = await setup({ milestone_interval: 16 });
    const v12 = await registerWithHardware(ctx, learner.key, "v12-learner", ["learner"], "NVIDIA A100-SXM4-40GB", 40441);
    await learnRound(ctx, v12);
    expect((await ctx.request(`/api/v1/admin/runs/${run.id}`, { method: "PATCH", cookie: admin.cookie, body: { status: "paused" } })).status).toBe(200);

    const polled = await pollNode(ctx, v12, ["learner"]);
    expect(polled.lease).toBeNull();
    expect(polled.discard_sessions).toBeUndefined();
  });

  it("enforces worker auth, exact session match, synced-resume guard, and preserves dispatch_json on stale /sessions/release (Codex H6 / L3)", async () => {
    const { ctx, run, learner, actor, admin } = await setup({ milestone_interval: 16 });
    const v12 = await registerWithHardware(ctx, learner.key, "v12-learner", ["learner"], "NVIDIA A100-SXM4-40GB", 40441);
    await learnRound(ctx, v12);

    // Admin API key must be rejected by workerOnly middleware with 403.
    const adminKeyRes = await ctx.request("/api/v1/account/keys", {
      cookie: admin.cookie,
      body: { kind: "admin", name: "test-admin-key" },
    });
    expect(adminKeyRes.status).toBe(201);
    const adminKey = ((await adminKeyRes.json()) as { key: string }).key;
    const adminRes = await ctx.request("/api/v1/sessions/release", {
      key: adminKey,
      body: { node_id: v12.nodeId, sessions: v12.sessions },
    });
    expect(adminRes.status).toBe(403);

    // Advance to round 2 (unsaved: latest_resume_round=1 < current_round=2).
    await playShard(ctx, actor);
    const r2 = await learnRound(ctx, v12);
    expect(r2.payload.upload_resume).toBe(false);

    // Record dispatch_json via a poll.
    await pollNode(ctx, v12, ["learner"]);
    const beforeDispatch = await ctx.env.DB.prepare("SELECT dispatch_json FROM worker_nodes WHERE id=?").bind(v12.nodeId).first<string>("dispatch_json");
    expect(beforeDispatch).toBeTruthy();

    // Release attempt on unsaved round 2 must NOT clear session_node or wipe dispatch_json.
    const unsavedRel = await ctx.request("/api/v1/sessions/release", {
      key: v12.key,
      body: { node_id: v12.nodeId, sessions: v12.sessions },
    });
    expect(unsavedRel.status).toBe(200);
    expect(await unsavedRel.json()).toEqual({ ok: true, released: 0 });
    expect(await ctx.env.DB.prepare("SELECT session_node FROM training_runs WHERE id=?").bind(run.id).first("session_node")).toBe(v12.nodeId);
    expect(await ctx.env.DB.prepare("SELECT dispatch_json FROM worker_nodes WHERE id=?").bind(v12.nodeId).first("dispatch_json")).toBe(beforeDispatch);

    // Stale replay with wrong round/session_id against a synced run must also return released: 0 and keep dispatch_json!
    await ctx.env.DB.prepare("UPDATE training_runs SET latest_resume_round = current_round WHERE id=?").bind(run.id).run();
    const staleRel = await ctx.request("/api/v1/sessions/release", {
      key: v12.key,
      body: { node_id: v12.nodeId, sessions: [{ run_id: run.id, session_id: "stale-old-id", epoch: 0, round: 1 }] },
    });
    expect(await staleRel.json()).toEqual({ ok: true, released: 0 });
    expect(await ctx.env.DB.prepare("SELECT session_node FROM training_runs WHERE id=?").bind(run.id).first("session_node")).toBe(v12.nodeId);
    expect(await ctx.env.DB.prepare("SELECT dispatch_json FROM worker_nodes WHERE id=?").bind(v12.nodeId).first("dispatch_json")).toBe(beforeDispatch);

    // Exact match on synced session releases cleanly!
    const exactRel = await ctx.request("/api/v1/sessions/release", {
      key: v12.key,
      body: { node_id: v12.nodeId, sessions: v12.sessions },
    });
    expect(await exactRel.json()).toEqual({ ok: true, released: 1 });
    expect(await ctx.env.DB.prepare("SELECT session_node FROM training_runs WHERE id=?").bind(run.id).first("session_node")).toBeNull();
  });

  it("renews v12 learn_round heartbeats to 180s and legacy/actor leases to 600s (Codex M1 / Claude M6)", async () => {
    const { ctx, learner, actor } = await setup({ milestone_interval: 16 });
    const v12 = await registerWithHardware(ctx, learner.key, "v12-learner", ["learner"], "NVIDIA A100-SXM4-40GB", 40441);

    const lV12 = (await pollNode(ctx, v12, ["learner"])).lease;
    expect(lV12.heartbeat_interval_sec).toBe(45);
    const hbV12 = await (await ctx.request(`/api/v1/tasks/${lV12.lease_id}/heartbeat`, {
      key: v12.key,
      body: { node_id: v12.nodeId, evals_done: 10, games_done: 1, sps: 5 },
    })).json() as any;
    expect(hbV12.ok).toBe(true);
    expect(Math.abs(Date.parse(hbV12.expires_at) - Date.now() - 180_000)).toBeLessThan(3000);

    // Complete round 1 so actor can lease a self_play_batch.
    await prepareRound(ctx, v12, lV12);
    expect((await complete(ctx, v12, lV12.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: lV12.sessionId, shard_verdicts: [] })).status).toBe(200);

    const aLease = (await lease(ctx, actor, "actor"))!;
    const hbActor = await (await ctx.request(`/api/v1/tasks/${aLease.lease_id}/heartbeat`, {
      key: actor.key,
      body: { node_id: actor.nodeId, evals_done: 10, games_done: 1, sps: 5 },
    })).json() as any;
    expect(Math.abs(Date.parse(hbActor.expires_at) - Date.now() - 600_000)).toBeLessThan(3000);
  });

  it("does not trigger handover to a busy challenger or with uncalibrated cold priors, and keeps incoming A100 free during isLearning (Claude H1/H2)", async () => {
    const priorsEmpty = computeGpuSpeedPriors([]);
    // Heavy arm: 4070TiS measured at 110s; fresh L4 must estimate ~190s (relative), never steal!
    const armNodes: ClusterNode[] = [
      makeNode({ id: "4070tis", gpu_name: "NVIDIA GeForce RTX 4070 Ti SUPER", gpu_vram_mb: 16375, roles: ["learner", "actor"], learner_seconds: 110, actor_rows_per_sec: 150 }),
      makeNode({ id: "l4-fresh", gpu_name: "NVIDIA L4", gpu_vram_mb: 22563, roles: ["learner", "actor"], learner_seconds: null, actor_rows_per_sec: 100 }),
      makeNode({ id: "unknown-big", gpu_name: "Custom Accelerator X", gpu_vram_mb: 48000, roles: ["learner"], learner_seconds: null }),
    ];
    const noSteal = planLearner({
      nodes: armNodes,
      sessionNodeId: "4070tis",
      resumeSynced: false,
      rowsPerRound: 16384,
      priors: priorsEmpty,
      hasPendingEval: false,
    });
    expect(noSteal.shouldHandover).toBe(false);
    expect(noSteal.bestNodeId).toBe("4070tis");

    // Busy challenger must NOT trigger shouldHandover (prevents self-handover loop).
    const busyA100Nodes: ClusterNode[] = [
      makeNode({ id: "4070tis", gpu_name: "NVIDIA GeForce RTX 4070 Ti SUPER", gpu_vram_mb: 16375, roles: ["learner", "actor"], learner_seconds: 55, actor_rows_per_sec: 150 }),
      makeNode({ id: "a100", gpu_name: "NVIDIA A100-SXM4-40GB", gpu_vram_mb: 40441, roles: ["learner", "actor"], busy: true, learner_seconds: 33 }),
      makeNode({ id: "l4", gpu_name: "NVIDIA L4", gpu_vram_mb: 22563, roles: ["actor"], actor_rows_per_sec: 110 }),
    ];
    const busyPlan = planLearner({
      nodes: busyA100Nodes,
      sessionNodeId: "4070tis",
      resumeSynced: false,
      rowsPerRound: 16384,
      priors: priorsEmpty,
      hasPendingEval: false,
    });
    expect(busyPlan.shouldHandover).toBe(false);
    expect(busyPlan.preferredNodeId).toBe("a100");

    // End-to-end: while 4070tis is actively running a learn_round (isLearning=true) and supply covers next round,
    // incoming A100 stays free instead of grabbing a self_play_batch.
    const { ctx, run, learner } = await setup({ milestone_interval: 16, samples_per_round: 65536, reuse: 4 });
    const rtx4070 = await registerWithHardware(ctx, learner.key, "4070tis", ["learner", "actor"], "NVIDIA GeForce RTX 4070 Ti SUPER", 16375);
    const l4Actor = await registerWithHardware(ctx, learner.key, "l4-actor", ["actor"], "NVIDIA L4", 22563);
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(oldOffline, learner.nodeId).run();

    const r1 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    await prepareRound(ctx, rtx4070, r1);
    expect((await complete(ctx, rtx4070, r1.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: r1.sessionId, shard_verdicts: [] })).status).toBe(200);
    await ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,learner_seconds) VALUES(?,?,55)").bind(run.id, rtx4070.nodeId).run();
    await playShard(ctx, l4Actor, 16384);

    // 4070tis starts round 2 (now isLearning === true), and another shard is already pending for round 3.
    const r2 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    expect(r2.payload.kind).toBe("learn_round");
    await playShard(ctx, l4Actor, 16384);

    const a100 = await registerWithHardware(ctx, learner.key, "a100-incoming", ["learner", "actor"], "NVIDIA A100-SXM4-40GB", 40441);
    const a100Poll = await pollNode(ctx, a100, ["learner", "actor"]);
    expect(a100Poll.lease).toBeNull();
    expect(a100Poll.reason).toBe("waiting_for_work");
  });

  it("gates handover, preemption, and discard_sessions on client_version >= 12 (Claude H3 / Codex M5)", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 16, samples_per_round: 65536, reuse: 4 });
    // `learner` from setup() has client_version: 3 (legacy).
    await learnRound(ctx, learner);
    await ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,learner_seconds) VALUES(?,?,90)").bind(run.id, learner.nodeId).run();
    await playShard(ctx, actor, 16384);

    const a100 = await registerWithHardware(ctx, learner.key, "a100-v12", ["learner"], "NVIDIA A100-SXM4-40GB", 40441);
    // Even though resume is synced and A100 is faster, legacy holder must NOT be preempted.
    const a100Poll = await pollNode(ctx, a100, ["learner"]);
    expect(a100Poll.lease).toBeNull();

    // And legacy holder polling round 2 must NOT receive release_session: true.
    const r2 = (await pollNode(ctx, learner, ["learner"])).lease;
    expect(r2.payload.release_session).toBeUndefined();
    expect(r2.heartbeat_interval_sec).toBe(120);
  });

  it("does not yield external-only milestone eval to internal-only peer and enforces maxConcurrency atomically (Codex M2/M3)", async () => {
    const { ctx, run, learner } = await setup({ milestone_interval: 1, samples_per_round: 65536, reuse: 4 });
    const fastExt = await registerWithHardware(ctx, learner.key, "4070tis-katago", ["actor", "evaluator"], "NVIDIA GeForce RTX 4070 Ti SUPER", 16375, ["katago"]);
    const slowNoExt = await registerWithHardware(ctx, learner.key, "l4-no-katago", ["actor", "evaluator"], "NVIDIA L4", 22563, []);
    await learnRound(ctx, learner);

    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE worker_nodes SET dispatch_json=? WHERE id=?").bind(
        JSON.stringify({ roles: ["actor", "evaluator"], games: ["go9"], run_id: null, driver: "pytorch" }),
        slowNoExt.nodeId,
      ),
      ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,actor_seconds,actor_evals,actor_rows) VALUES(?,?,50,260000,8000)").bind(run.id, fastExt.nodeId),
      ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,actor_seconds,actor_evals,actor_rows) VALUES(?,?,80,260000,8000)").bind(run.id, slowNoExt.nodeId),
    ]);

    // fastExt must NOT yield go9/katago milestone to slowNoExt (which lacks katago)!
    const fastJob = (await pollNode(ctx, fastExt, ["actor", "evaluator"])).lease;
    expect(fastJob.payload).toMatchObject({ kind: "eval_milestone", milestone: 1 });

    // Now test atomic maxConcurrency=1 under concurrent polls with 2 pending milestones.
    await playShard(ctx, slowNoExt, 16384);
    await learnRound(ctx, learner); // milestone 2
    await playShard(ctx, slowNoExt, 16384);
    await learnRound(ctx, learner); // milestone 3
    await ctx.env.DB.prepare("UPDATE eval_results SET status='completed' WHERE run_id=? AND milestone=1").bind(run.id).run();
    const evalA = await registerWithHardware(ctx, learner.key, "eval-a", ["evaluator"], "NVIDIA L4", 22563, ["katago"]);
    const evalB = await registerWithHardware(ctx, learner.key, "eval-b", ["evaluator"], "NVIDIA L4", 22563, ["katago"]);
    const [resA, resB] = await Promise.all([
      pollNode(ctx, evalA, ["evaluator"]),
      pollNode(ctx, evalB, ["evaluator"]),
    ]);
    const grantedEvals = [resA.lease, resB.lease].filter((l) => l?.payload?.kind === "eval_milestone");
    expect(grantedEvals).toHaveLength(1);
  });

  it("holds 16 GiB VRAM guard even when an external actor is between leases (Codex M4) and preserves discard_sessions on replayHandoff (Codex M6)", async () => {
    const { ctx, run, learner } = await setup({ milestone_interval: 16, samples_per_round: 65536, reuse: 4 });
    const rtx4070 = await registerWithHardware(ctx, learner.key, "4070tis", ["learner", "actor"], "NVIDIA GeForce RTX 4070 Ti SUPER", 16375);
    const extActor = await registerWithHardware(ctx, learner.key, "ext-actor", ["actor"], "NVIDIA L4", 22563);
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(oldOffline, learner.nodeId).run();

    // 4070tis holds round 1 session; extActor is online with dispatch_json but 0 active actor leases right now.
    const r1 = (await pollNode(ctx, rtx4070, ["learner", "actor"])).lease;
    await prepareRound(ctx, rtx4070, r1);
    expect((await complete(ctx, rtx4070, r1.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: r1.sessionId, shard_verdicts: [] })).status).toBe(200);
    await ctx.env.DB.prepare("UPDATE worker_nodes SET dispatch_json=? WHERE id=?").bind(
      JSON.stringify({ roles: ["actor"], games: ["go9"], run_id: null, driver: "pytorch" }),
      extActor.nodeId,
    ).run();

    // 4070tis must NOT co-run self_play_batch while holding its 16 GiB resident session!
    const guarded = await pollNode(ctx, rtx4070, ["learner", "actor"]);
    expect(guarded.lease).toBeNull();

    // Verify replayHandoff preserves discard_sessions on retried /complete with next.
    const play = (await pollNode(ctx, extActor, ["actor"])).lease;
    await upload(ctx, extActor, play.lease_id, "shard", "replay-test-shard");
    const staleSession = [{ run_id: run.id, epoch: 0, round: 1, session_id: "stale-sess" }];
    const completeBody = {
      node_id: extActor.nodeId,
      report: { kind: "self_play_done", rows_count: 1024, epoch: 0, model_rounds: [1] },
      next: { node_id: extActor.nodeId, roles: ["actor"], games: ["go9"], live_sessions: staleSession, driver: "pytorch" },
    };
    const firstComplete = await (await ctx.request(`/api/v1/tasks/${play.lease_id}/complete`, { key: extActor.key, body: completeBody })).json() as any;
    expect(firstComplete.next.discard_sessions).toEqual([run.id]);
    expect(firstComplete.next.lease.payload.kind).toBe("self_play_batch");

    const replayed = await (await ctx.request(`/api/v1/tasks/${play.lease_id}/complete`, { key: extActor.key, body: completeBody })).json() as any;
    expect(replayed.next.discard_sessions).toEqual([run.id]);
    expect(replayed.next.lease.lease_id).toBe(firstComplete.next.lease.lease_id);
  });

  it("winsorizes single-round network stall spikes in learner_seconds and round_seconds EMA", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 16 });
    const v12 = await registerWithHardware(ctx, learner.key, "4070tis", ["learner"], "NVIDIA GeForce RTX 4070 Ti SUPER", 16375);
    await learnRound(ctx, v12);
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,learner_seconds) VALUES(?,?,60)").bind(run.id, v12.nodeId),
      ctx.env.DB.prepare("UPDATE training_runs SET round_seconds=60 WHERE id=?").bind(run.id),
    ]);

    // Simulate round 2 taking 720s due to an evening upload stall.
    await playShard(ctx, actor);
    const r2 = (await pollNode(ctx, v12, ["learner"])).lease;
    const stallStart = new Date(Date.now() - 720_000).toISOString();
    // 用时从 max(领取时间, 上一轮交单时间) 算起，上一轮交单要早于这次领取。
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE task_leases SET leased_at=? WHERE id=?").bind(stallStart, r2.lease_id),
      ctx.env.DB.prepare("UPDATE training_runs SET learned_at=? WHERE id=?").bind(new Date(Date.now() - 721_000).toISOString(), run.id),
    ]);
    await prepareRound(ctx, v12, r2);
    expect((await complete(ctx, v12, r2.lease_id, {
      kind: "learn_done",
      rows_added: 1024,
      samples_trained: 4096,
      session_id: r2.sessionId,
      shard_verdicts: r2.payload.shards.map((s: any) => verdict(s.shard_id)),
    })).status).toBe(200);

    // Without winsorization EMA would jump to 60*0.75 + 720*0.25 = 225s; with 2x cap it stays <= 75s!
    const sp = await ctx.env.DB.prepare("SELECT learner_seconds FROM node_run_speeds WHERE run_id=? AND node_id=?").bind(run.id, v12.nodeId).first<number>("learner_seconds");
    const rs = await ctx.env.DB.prepare("SELECT round_seconds FROM training_runs WHERE id=?").bind(run.id).first<number>("round_seconds");
    expect(sp!).toBeGreaterThan(70);
    expect(sp!).toBeLessThanOrEqual(76);
    expect(rs!).toBeGreaterThan(70);
    expect(rs!).toBeLessThanOrEqual(76);
  });

  it("allows 16 GiB learners to co-run native-cuda gap self-play on supported games while guarding Python fallbacks and multi-session", async () => {
    const { ctx, run: xqRun, learner, admin } = await setup({
      game: "xiangqi",
      arm: "XQ_b6c512",
      milestone_interval: 16,
      samples_per_round: 65536,
      reuse: 4,
    });
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at=? WHERE id=?").bind(oldOffline, learner.nodeId).run();

    const rtx4070 = await registerWithHardware(
      ctx,
      learner.key,
      "4070tis",
      ["learner", "actor"],
      "NVIDIA GeForce RTX 4070 Ti SUPER",
      16375,
      [],
      {
        client_version: 20,
        actor_backend: "native-cuda",
        worker_version: "0.32.1",
        supported_games: ["xiangqi", "gomoku15_multirule", "go9"],
      },
    );
    const ext2080 = await registerWithHardware(
      ctx,
      learner.key,
      "2080ti-0",
      ["actor"],
      "NVIDIA GeForce RTX 2080 Ti",
      22000,
      [],
      { client_version: 20, actor_backend: "native-cuda", worker_version: "0.32.1" },
    );

    // 4070tis completes round 1 on xiangqi and holds its live learner session.
    const r1 = (await pollNode(ctx, rtx4070, ["learner", "actor"], ["xiangqi"])).lease;
    expect(r1.payload.kind).toBe("learn_round");
    await prepareRound(ctx, rtx4070, r1);
    expect(
      (
        await complete(ctx, rtx4070, r1.lease_id, {
          kind: "learn_done",
          rows_added: 0,
          samples_trained: 0,
          session_id: r1.sessionId,
          shard_verdicts: [],
        })
      ).status,
    ).toBe(200);

    // Give both nodes realistic speeds and put ext2080 in-flight with a long ETA (~170s remaining for 16,384 rows).
    await ctx.env.DB.batch([
      ctx.env.DB.prepare(
        "INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,actor_seconds,actor_play_seconds,actor_evals,actor_rows) VALUES(?,?,90,88,430000,4400)",
      ).bind(xqRun.id, ext2080.nodeId),
      ctx.env.DB.prepare(
        "INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,learner_seconds,actor_seconds,actor_play_seconds,actor_evals,actor_rows) VALUES(?,?,45,65,64,750000,7700)",
      ).bind(xqRun.id, rtx4070.nodeId),
    ]);
    const extLease = (await pollNode(ctx, ext2080, ["actor"], ["xiangqi"])).lease;
    expect(extLease.payload.kind).toBe("self_play_batch");

    // 1. Holding a single xiangqi session with native-cuda: 4070tis claims a gap self_play_batch!
    const gapPlay = (await pollNode(ctx, rtx4070, ["learner", "actor"], ["xiangqi"])).lease;
    expect(gapPlay).toBeTruthy();
    expect(gapPlay.payload.kind).toBe("self_play_batch");
    expect(gapPlay.payload.run.id).toBe(xqRun.id);

    // Release 4070tis's actor lease so we can test guard rails cleanly.
    await ctx.env.DB.prepare("UPDATE task_leases SET status='cancelled' WHERE id=?").bind(gapPlay.lease_id).run();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id=NULL, current_role=NULL WHERE id=?").bind(rtx4070.nodeId).run();

    // 2. Holding >1 resident learning sessions simultaneously: guard stays active even on native-cuda xiangqi.
    const secondRunRes = await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { title: "gm", game: "gomoku15_multirule", arm: "GM15_b4c384", samples_per_round: 65536, reuse: 4, milestone_interval: 16 },
    });
    const gmRun = ((await secondRunRes.json()) as any).run;
    await ctx.env.DB.prepare("UPDATE training_runs SET status='paused', session_node=?, session_id='sess-gm', current_round=1 WHERE id=?")
      .bind(rtx4070.nodeId, gmRun.id)
      .run();
    const savedSessions = [...rtx4070.sessions!];
    rtx4070.sessions = [...savedSessions, { run_id: gmRun.id, epoch: 0, round: 1, session_id: "sess-gm" }];
    const multiSessionPoll = await pollNode(ctx, rtx4070, ["learner", "actor"], ["xiangqi"]);
    expect(multiSessionPoll.lease).toBeNull();
    rtx4070.sessions = savedSessions;

    // 3. On go9 (no native-cuda self-play), 4070tis still stays guarded while holding its session.
    const go9Res = await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { title: "go9", game: "go9", arm: "b3c128", samples_per_round: 65536, reuse: 4, milestone_interval: 16 },
    });
    const go9Run = ((await go9Res.json()) as any).run;
    await ctx.env.DB.prepare("UPDATE training_runs SET status='paused' WHERE id=?").bind(xqRun.id).run();
    const go9r1 = (await pollNode(ctx, rtx4070, ["learner", "actor"], ["go9"])).lease;
    expect(go9r1.payload.kind).toBe("learn_round");
    await prepareRound(ctx, rtx4070, go9r1);
    expect(
      (
        await complete(ctx, rtx4070, go9r1.lease_id, {
          kind: "learn_done",
          rows_added: 0,
          samples_trained: 0,
          session_id: go9r1.sessionId,
          shard_verdicts: [],
        })
      ).status,
    ).toBe(200);
    await pollNode(ctx, ext2080, ["actor"], ["go9"]);
    const go9Poll = await pollNode(ctx, rtx4070, ["learner", "actor"], ["go9"]);
    expect(go9Poll.lease).toBeNull();

    // 4. On gomoku15_multirule: worker_version 0.31.0 is guarded (Python fallback), 0.32.1 is allowed (native-cuda).
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE training_runs SET status='paused' WHERE id=?").bind(go9Run.id),
      ctx.env.DB.prepare("UPDATE training_runs SET status='active', session_node=NULL, session_id=NULL, current_round=0 WHERE id=?").bind(gmRun.id),
    ]);
    rtx4070.sessions = [];
    const gmR1 = (await pollNode(ctx, rtx4070, ["learner", "actor"], ["gomoku15_multirule"])).lease;
    expect(gmR1.payload.kind).toBe("learn_round");
    await prepareRound(ctx, rtx4070, gmR1);
    expect(
      (
        await complete(ctx, rtx4070, gmR1.lease_id, {
          kind: "learn_done",
          rows_added: 0,
          samples_trained: 0,
          session_id: gmR1.sessionId,
          shard_verdicts: [],
        })
      ).status,
    ).toBe(200);
    await ctx.env.DB.batch([
      ctx.env.DB.prepare(
        "INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,actor_seconds,actor_play_seconds,actor_evals,actor_rows) VALUES(?,?,90,88,430000,4400)",
      ).bind(gmRun.id, ext2080.nodeId),
      ctx.env.DB.prepare(
        "INSERT OR REPLACE INTO node_run_speeds(run_id,node_id,learner_seconds,actor_seconds,actor_play_seconds,actor_evals,actor_rows) VALUES(?,?,45,65,64,750000,7700)",
      ).bind(gmRun.id, rtx4070.nodeId),
    ]);
    const extGmLease = (await pollNode(ctx, ext2080, ["actor"], ["gomoku15_multirule"])).lease;
    expect(extGmLease.payload.kind).toBe("self_play_batch");

    // Downgrade capabilities worker_version to 0.31.0 -> must be guarded on gomoku15_multirule.
    await ctx.env.DB.prepare(
      "UPDATE worker_nodes SET capabilities_json=json_set(capabilities_json,'$.worker_version','0.31.0') WHERE id=?",
    )
      .bind(rtx4070.nodeId)
      .run();
    const gmOldPoll = await pollNode(ctx, rtx4070, ["learner", "actor"], ["gomoku15_multirule"]);
    expect(gmOldPoll.lease).toBeNull();

    // Restore 0.32.1 -> allowed to co-run native-cuda on gomoku15_multirule!
    await ctx.env.DB.prepare(
      "UPDATE worker_nodes SET capabilities_json=json_set(capabilities_json,'$.worker_version','0.32.1') WHERE id=?",
    )
      .bind(rtx4070.nodeId)
      .run();
    const gmNewPoll = await pollNode(ctx, rtx4070, ["learner", "actor"], ["gomoku15_multirule"]);
    expect(gmNewPoll.lease).toBeTruthy();
    expect(gmNewPoll.lease.payload.kind).toBe("self_play_batch");
    expect(gmNewPoll.lease.payload.run.id).toBe(gmRun.id);
  });
});
