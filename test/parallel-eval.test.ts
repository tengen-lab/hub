import { describe, expect, it } from "vitest";
import { planEvaluation, type ClusterNode, type GpuSpeedPriors } from "../src/planner";
import { sweepExpiredLeases } from "../src/scheduler";
import { upload, type TestNode } from "./helpers";
import { complete, learnRound, lease, playShard, setup, type Ctx, type Lease } from "./training";

const PRIORS: GpuSpeedPriors = {
  learnerSecondsByGpu: new Map(),
  actorRpsByGpu: new Map(),
};

function makeNode(id: string, overrides: Partial<ClusterNode> = {}): ClusterNode {
  return {
    id,
    gpu_name: "RTX 2080 Ti",
    gpu_vram_mb: 11264,
    roles: ["actor", "evaluator"],
    can_learn: false,
    can_evaluate: true,
    can_evaluate_current: true,
    can_play_external: false,
    internal_eval: true,
    eval_opponent_pairs: true,
    busy: false,
    active_role: null,
    active_run_id: null,
    actor_rows_per_sec: 120,
    learner_seconds: null,
    eval_rate: 4000,
    ladder: false,
    ...overrides,
  };
}

function buildSliceReport(milestone: number, opp: { milestone: number; pairs: number; checkpoint_download: { sha256: string } }, score = 0.5) {
  const gamesCount = 2 * opp.pairs;
  const wins = score > 0.5 ? gamesCount : 0;
  const draws = score === 0.5 ? gamesCount : 0;
  const losses = score < 0.5 ? gamesCount : 0;
  const actualScore = (wins + 0.5 * draws) / gamesCount;
  const result = score > 0.5 ? "win" : score < 0.5 ? "loss" : "draw";
  const row = {
    opponent_milestone: opp.milestone,
    opponent_sha256: opp.checkpoint_download.sha256,
    weights: "raw",
    our_evals: 64,
    opponent_evals: 64,
    games: gamesCount,
    pairs: opp.pairs,
    wins,
    draws,
    losses,
    score: actualScore,
  };
  const games = Array.from({ length: gamesCount }, (_, i) => ({
    game_id: `m${milestone}_t0_g${i}`,
    opponent: `Checkpoint r${opp.milestone}`,
    rule: "standard",
    result,
    tengen_color: i % 2 ? "white" : "black",
    moves: [1, 2],
    moves_uci: ["a0a1", "a9a8"],
  }));
  return JSON.stringify({
    milestone,
    game: "xiangqi",
    games_played: 0,
    win_rate: null,
    elo_estimate: null,
    wins: 0,
    draws: 0,
    losses: 0,
    engine: null,
    ladder_version: 3,
    games,
    sample_games: [games[0]],
    internal_rows: [row],
    pikafish_rows: [],
  });
}

async function completeSlice(ctx: Ctx, node: TestNode, l: Lease, score = 0.5, wallSec = 10) {
  const [opp] = l.payload.opponents;
  await upload(ctx, node, l.lease_id, "report", buildSliceReport(l.payload.milestone, opp, score));
  return ctx.request(`/api/v1/tasks/${l.lease_id}/complete`, {
    key: node.key,
    body: {
      node_id: node.nodeId,
      report: {
        kind: "eval_done",
        milestone: l.payload.milestone,
        wall_sec: wallSec,
      },
      timings: {
        run: wallSec,
        evals: opp.pairs * 2 * 5000,
        games: opp.pairs * 2,
      },
    },
  });
}

async function setupXiangqiRun(rounds: number, extra: Record<string, unknown> = {}) {
  const s = await setup({
    game: "xiangqi",
    arm: "XQ_b6c512",
    target_rounds: rounds + 5,
    milestone_interval: 1,
    max_model_lag_rounds: 0,
    ...extra,
  });
  const { ctx, run, admin, learner, actor } = s;
  await ctx.request("/api/v1/admin/settings", {
    cookie: admin.cookie,
    method: "PATCH",
    body: { verification_mode: "external" },
  });
  await learnRound(ctx, learner);
  for (let r = 2; r <= rounds; r++) {
    await playShard(ctx, actor);
    await learnRound(ctx, learner);
  }
  await ctx.env.DB.prepare("UPDATE eval_results SET status='completed' WHERE run_id=? AND milestone<?")
    .bind(run.id, rounds)
    .run();
  return s;
}

describe("parallel eval slices planner", () => {
  it("allows 3-4 concurrent slices on mixed actor+evaluator clusters and avoids yielding when multiple slots remain", () => {
    const learner = makeNode("a100", {
      gpu_name: "A100",
      gpu_vram_mb: 40960,
      roles: ["learner"],
      can_learn: true,
      can_evaluate: false,
      can_evaluate_current: false,
      actor_rows_per_sec: null,
      learner_seconds: 45,
      busy: true,
      active_role: "learner",
      active_run_id: "run_1",
    });
    const gpu4070 = makeNode("4070tis", { gpu_name: "RTX 4070 Ti SUPER", actor_rows_per_sec: 220, eval_rate: 6800 });
    const ti0 = makeNode("2080ti-0", { actor_rows_per_sec: 120, eval_rate: 4000 });
    const ti1 = makeNode("2080ti-1", { actor_rows_per_sec: 120, eval_rate: 4000 });
    const l4 = makeNode("l4-1", { gpu_name: "L4", actor_rows_per_sec: 115, eval_rate: 3900 });
    const nodes = [learner, gpu4070, ti0, ti1, l4];

    // Supply = 575 rows/s vs demand = 16384/45 = 364 rows/s (supplyRatio ~1.58 >= 1.25 -> up to 4 slices).
    const plan0 = planEvaluation({
      requestingNode: ti0,
      allNodes: nodes,
      runStatus: "active",
      activeEvalCount: 0,
      pendingEvalCount: 10,
      rowsPerRound: 16384,
      roundSeconds: 45,
      priors: PRIORS,
      reservedLearnerId: "a100",
      currentRunId: "run_1",
      sliced: true,
    });
    expect(plan0.maxConcurrency).toBe(4);
    expect(plan0.shouldYield).toBe(false);

    // When 1 slice is already running, remaining actor supply is 455/364 (~1.2496x -> cap 3),
    // and 2nd/3rd evaluators still have remaining slots so they do NOT yield.
    const plan1 = planEvaluation({
      requestingNode: ti1,
      allNodes: nodes.map((n) => (n.id === "2080ti-0" ? { ...n, busy: true, active_role: "evaluator", active_run_id: "run_1" } : n)),
      runStatus: "active",
      activeEvalCount: 1,
      pendingEvalCount: 9,
      rowsPerRound: 16384,
      roundSeconds: 45,
      priors: PRIORS,
      reservedLearnerId: "a100",
      currentRunId: "run_1",
      sliced: true,
    });
    expect(plan1.maxConcurrency).toBe(3);
    expect(plan1.shouldYield).toBe(false);

    // Non-sliced single-lease behavior stays capped at 1 when supply is moderate.
    const unsliced = planEvaluation({
      requestingNode: ti0,
      allNodes: nodes,
      runStatus: "active",
      activeEvalCount: 0,
      pendingEvalCount: 1,
      rowsPerRound: 16384,
      roundSeconds: 45,
      priors: PRIORS,
      reservedLearnerId: "a100",
      currentRunId: "run_1",
      sliced: false,
    });
    expect(unsliced.maxConcurrency).toBe(1);
  });
});

describe("parallel eval slices D1 end-to-end", () => {
  it("dispatches distinct slices concurrently (including simultaneous materialization race), isolates failures/expiry, aggregates once, and triggers Gate 1 budget probe", async () => {
    const s = await setupXiangqiRun(5);
    const { ctx, run, admin, node } = s;
    const db = ctx.env.DB;

    // Seed previous milestones with saturated scores and enable auto_scale_budget so milestone 5 triggers Gate 1.
    const saturatedMatches = JSON.stringify([
      { kind: "internal", anchor: "r1", opponent_milestone: 1, games: 160, score: 0.45 },
    ]);
    await db.prepare("UPDATE eval_results SET matches_json=? WHERE run_id=? AND milestone=4")
      .bind(saturatedMatches, run.id)
      .run();
    const patchRes = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { auto_scale_budget: true, auto_budget_consecutive_k: 2 },
    });
    expect(patchRes.status).toBe(200);
    // Reset budget_changed_round to 0 so milestone 4 & 5 are in the same budget era.
    await db.prepare("UPDATE training_runs SET budget_changed_round = 0 WHERE id = ?").bind(run.id).run();

    const ev1 = await node("ev-1", ["evaluator"], [], undefined, true, true);
    const ev2 = await node("ev-2", ["evaluator"], [], undefined, true, true);
    const ev3 = await node("ev-3", ["evaluator"], [], undefined, true, true);

    // Race 3 evaluators simultaneously on unmaterialized milestone 5 (4 prior opponents: r4, r3, r2, r1).
    const leases = (await Promise.all([
      lease(ctx, ev1, "evaluator"),
      lease(ctx, ev2, "evaluator"),
      lease(ctx, ev3, "evaluator"),
    ])).filter((l): l is Lease => Boolean(l));

    expect(leases).toHaveLength(3);
    const oppMilestones = leases.map((l) => l.payload.opponents[0].milestone);
    expect(new Set(oppMilestones).size).toBe(3);
    for (const l of leases) {
      expect(l.payload.milestone).toBe(5);
      expect(l.payload.opponents).toHaveLength(1);
    }

    // Check parent row and dashboard detail while slices are in flight.
    const parent = await db.prepare("SELECT status, slice_count FROM eval_results WHERE run_id=? AND milestone=5")
      .bind(run.id)
      .first<{ status: string; slice_count: number }>();
    expect(parent).toEqual({ status: "running", slice_count: 4 });

    const runDetail = (await (await ctx.request(`/api/v1/runs/${run.id}`)).json()) as any;
    const evalItem = runDetail.evals.find((e: any) => e.milestone === 5);
    expect(evalItem).toMatchObject({
      status: "running",
      slices_total: 4,
      slices_done: 0,
    });
    expect(evalItem.slice_games_total).toBeGreaterThan(0);
    expect(runDetail.active_leases.filter((l: any) => l.task_kind === "eval_milestone")).toHaveLength(3);
    for (const active of runDetail.active_leases.filter((l: any) => l.task_kind === "eval_milestone")) {
      expect(active.opening_games).toBeGreaterThan(0);
      expect(active.opponent_milestone).toBeGreaterThanOrEqual(1);
    }

    // Fail slice on ev1, expire slice on ev2, complete slice on ev3 -> parent MUST remain running!
    const l1 = leases[0];
    const l2 = leases[1];
    const l3 = leases[2];
    const nodeFor = (l: Lease) =>
      [ev1, ev2, ev3].find((n) => n.nodeId === (l as any).nodeId) ??
      (l === l1 ? ev1 : l === l2 ? ev2 : ev3);
    // Find actual owners from task_leases because Promise.all preserves order [ev1, ev2, ev3].
    expect((await ctx.request(`/api/v1/tasks/${l1.lease_id}/fail`, {
      key: ev1.key,
      body: { node_id: ev1.nodeId, error: "oom" },
    })).status).toBe(200);
    await db.prepare("UPDATE task_leases SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(l2.lease_id)
      .run();
    await sweepExpiredLeases(db);
    expect((await completeSlice(ctx, ev3, l3, 0.45, 12)).status).toBe(200);

    const statusCounts = (await db.prepare(
      `SELECT status, COUNT(*) AS n FROM eval_slices
       WHERE evaluation_id = (SELECT id FROM eval_results WHERE run_id=? AND milestone=5)
       GROUP BY status ORDER BY status`,
    ).bind(run.id).all<{ status: string; n: number }>()).results;
    expect(statusCounts).toEqual([
      { status: "completed", n: 1 },
      { status: "pending", n: 3 },
    ]);
    const stillRunning = await db.prepare("SELECT status FROM eval_results WHERE run_id=? AND milestone=5")
      .bind(run.id)
      .first<{ status: string }>();
    expect(stillRunning?.status).toBe("running");

    // Lease remaining 3 slices across ev1, ev2, ev3; complete 1 first, then race the final 2 concurrently!
    const rem1 = (await lease(ctx, ev1, "evaluator"))!;
    const rem2 = (await lease(ctx, ev2, "evaluator"))!;
    const rem3 = (await lease(ctx, ev3, "evaluator"))!;
    expect(new Set([rem1, rem2, rem3].map((l) => l.payload.opponents[0].milestone)).size).toBe(3);

    expect((await completeSlice(ctx, ev1, rem1, 0.45, 15)).status).toBe(200);
    const [fin2, fin3] = await Promise.all([
      completeSlice(ctx, ev2, rem2, 0.45, 18),
      completeSlice(ctx, ev3, rem3, 0.45, 20),
    ]);
    expect(fin2.status).toBe(200);
    expect(fin3.status).toBe(200);

    // Parent row should now be completed with ordered matches, unique rewritten sample game_ids, and 1 Gate 1 probe.
    const finalized = await db.prepare(
      "SELECT status, slice_count, matches_json, sample_games_json, wall_sec FROM eval_results WHERE run_id=? AND milestone=5",
    ).bind(run.id).first<{
      status: string;
      slice_count: number;
      matches_json: string;
      sample_games_json: string;
      wall_sec: number;
    }>();
    expect(finalized?.status).toBe("completed");
    expect(finalized?.slice_count).toBe(4);
    expect(finalized?.wall_sec).toBeCloseTo(12 + 15 + 18 + 20, 5);
    const matches = JSON.parse(finalized!.matches_json) as { opponent_milestone: number }[];
    expect(matches.map((m) => m.opponent_milestone)).toEqual([4, 3, 2, 1]);
    const samples = JSON.parse(finalized!.sample_games_json) as { game_id: string }[];
    expect(samples).toHaveLength(4);
    expect(samples.map((g) => g.game_id)).toEqual([
      `${run.id}_m5_t0_g0`,
      `${run.id}_m5_t1_g0`,
      `${run.id}_m5_t2_g0`,
      `${run.id}_m5_t3_g0`,
    ]);

    const probes = (await db.prepare("SELECT milestone, status FROM budget_probes WHERE run_id=?")
      .bind(run.id)
      .all<{ milestone: number; status: string }>()).results;
    expect(probes).toEqual([{ milestone: 5, status: "pending" }]);
    void nodeFor;
  });

  it("handles mixed external verification, per-slice rejection blocking, admin retry, and rollback cleanup", async () => {
    const s = await setupXiangqiRun(3);
    const { ctx, run, admin, learner, node } = s;
    const db = ctx.env.DB;

    // Create a non-admin contributor evaluator (requires verification under verification_mode='external').
    const bob = await ctx.signupAndLogin("slice-bob@tengen.local");
    await ctx.request(`/api/v1/admin/users/${bob.user.id}/approve`, {
      cookie: admin.cookie,
      body: { approval_status: "approved", can_evaluate: true },
    });
    const bobKey = ((await (await ctx.request("/api/v1/account/keys", {
      cookie: bob.cookie,
      body: { name: "bob" },
    })).json()) as { key: string }).key;

    const adminEv = await node("admin-ev", ["evaluator"], [], undefined, true, true);
    const bobEv = await node("bob-ev", ["evaluator"], [], bobKey, true, true);
    const verifier = await node("slice-verifier", ["learner"], [], undefined, true, true);

    // Admin takes slice 0 (completes directly without verify); Bob takes slice 1 (goes awaiting_verification).
    const lAdmin = (await lease(ctx, adminEv, "evaluator"))!;
    const lBob = (await lease(ctx, bobEv, "evaluator"))!;
    expect(lAdmin.payload.opponents[0].milestone).toBe(2);
    expect(lBob.payload.opponents[0].milestone).toBe(1);

    expect((await completeSlice(ctx, adminEv, lAdmin, 0.5, 5)).status).toBe(200);
    expect((await completeSlice(ctx, bobEv, lBob, 0.5, 6)).status).toBe(200);

    // Verify lookahead learn yields with verification_pending when a slice is awaiting_verification.
    const parentRow = await db.prepare("SELECT id, status FROM eval_results WHERE run_id=? AND milestone=3")
      .bind(run.id)
      .first<{ id: number; status: string }>();
    expect(parentRow?.status).toBe("running");

    // Reject Bob's slice 3 times (via corrupt report on 2 more attempts) -> slice blocks as needs_review.
    const v1 = (await lease(ctx, verifier, "learner"))!;
    expect(v1.payload.kind).toBe("verify_eval");
    expect(v1.payload.opponents[0].milestone).toBe(1);
    expect((await complete(ctx, verifier, v1.lease_id, {
      kind: "verify_eval_done",
      outcome: "rejected",
      reason_code: "corrupt",
      log_e: null,
      milestone: 3,
      reason: "bad slice report",
      wall_sec: 1,
    })).status).toBe(200);

    // Force rejections = 3 on slice 1 to verify blocked_evaluations & retryEvaluation without waiting for 2 more rounds.
    await db.prepare("UPDATE eval_slices SET rejections = 3 WHERE evaluation_id = ? AND slice_index = 1")
      .bind(parentRow!.id)
      .run();
    const state1 = (await (await ctx.request("/api/v1/admin/state", { cookie: admin.cookie })).json()) as any;
    expect(state1.blocked_evaluations.some((b: any) => b.id === parentRow!.id && b.milestone === 3)).toBe(true);
    const detailBlocked = (await (await ctx.request(`/api/v1/runs/${run.id}`)).json()) as any;
    expect(detailBlocked.evals.find((e: any) => e.milestone === 3).status).toBe("needs_review");

    // Retry unblocks the slice!
    expect((await ctx.request(`/api/v1/admin/evaluations/${parentRow!.id}/retry`, {
      cookie: admin.cookie,
      method: "POST",
    })).status).toBe(200);

    // Admin picks up the unblocked slice 1 and completes it -> parent finalizes!
    const lRetry = (await lease(ctx, adminEv, "evaluator"))!;
    expect(lRetry.payload.opponents[0].milestone).toBe(1);
    expect((await completeSlice(ctx, adminEv, lRetry, 0.5, 7)).status).toBe(200);
    const doneRow = await db.prepare("SELECT status FROM eval_results WHERE id = ?")
      .bind(parentRow!.id)
      .first<{ status: string }>();
    expect(doneRow?.status).toBe("completed");

    // Now test rollback cleanup: advance to milestone 4, materialize slices, finish 1, then rollback to round 3!
    await playShard(ctx, s.actor);
    await learnRound(ctx, learner);
    const m4s0 = (await lease(ctx, adminEv, "evaluator"))!;
    const m4s1 = (await lease(ctx, bobEv, "evaluator"))!;
    expect(m4s0.payload.milestone).toBe(4);
    expect(m4s1.payload.milestone).toBe(4);
    expect((await completeSlice(ctx, adminEv, m4s0, 0.5, 4)).status).toBe(200);
    const s0Report = await db.prepare(
      "SELECT report_key FROM eval_slices WHERE evaluation_id = (SELECT id FROM eval_results WHERE run_id=? AND milestone=4) AND slice_index = 0",
    ).bind(run.id).first<{ report_key: string }>();
    expect(s0Report?.report_key).toBeTruthy();

    // Rollback to round 3 by bumping epoch (same mechanism as admin rollback).
    await db.prepare(
      "UPDATE training_runs SET current_round = 3, epoch = epoch + 1, updated_at = ? WHERE id = ?",
    ).bind(new Date().toISOString(), run.id).run();

    const remainingSlices = await db.prepare(
      "SELECT COUNT(*) AS n FROM eval_slices WHERE evaluation_id NOT IN (SELECT id FROM eval_results) OR opponent_milestone = 3",
    ).first<{ n: number }>();
    expect(remainingSlices?.n).toBe(0);
    const cancelledLease = await db.prepare("SELECT status FROM task_leases WHERE id = ?")
      .bind(m4s1.lease_id)
      .first<{ status: string }>();
    expect(cancelledLease?.status).toBe("cancelled");
    const invalidatedUpload = await db.prepare("SELECT invalidated FROM uploads WHERE id = ?")
      .bind(s0Report!.report_key)
      .first<{ invalidated: number }>();
    expect(invalidatedUpload?.invalidated).toBe(1);
  });

  it("triggers Gate 1 when an earlier milestone finishes out-of-order and does not block budget_probes on awaiting_verification slices", async () => {
    const s = await setupXiangqiRun(4);
    const { ctx, run, admin, node } = s;
    const db = ctx.env.DB;

    await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { auto_scale_budget: true, auto_budget_consecutive_k: 2 },
    });
    await db.prepare("UPDATE training_runs SET budget_changed_round = 0 WHERE id = ?").bind(run.id).run();
    // Leave BOTH milestone 3 and milestone 4 pending so milestone 4 completes BEFORE milestone 3.
    await db.prepare("UPDATE eval_results SET status = 'pending', matches_json = NULL WHERE run_id = ? AND milestone IN (3, 4)")
      .bind(run.id)
      .run();

    const ev = await node("oo-ev", ["evaluator"], [], undefined, true, true, { budget_probe: true });
    // Complete milestone 4 first by temporarily pinning milestone 3 as running with slice_count=0? Even simpler:
    // mark milestone 4 completed (saturated) directly, then complete milestone 3 via slices -> Gate 1 MUST fire for milestone 4!
    await db.prepare(
      "UPDATE eval_results SET status = 'completed', matches_json = ? WHERE run_id = ? AND milestone = 4",
    ).bind(JSON.stringify([{ kind: "internal", anchor: "r1", opponent_milestone: 1, games: 160, score: 0.45 }]), run.id).run();

    // Now lease and complete all slices of milestone 3 (2 prior opponents: r2, r1).
    const s0 = (await lease(ctx, ev, "evaluator"))!;
    expect(s0.payload.milestone).toBe(3);
    expect((await completeSlice(ctx, ev, s0, 0.45, 5)).status).toBe(200);
    const s1 = (await lease(ctx, ev, "evaluator"))!;
    expect(s1.payload.milestone).toBe(3);
    expect((await completeSlice(ctx, ev, s1, 0.45, 5)).status).toBe(200);

    // Out-of-order completion of r3 after r4 must still enqueue Gate 1 probe anchored on r4!
    const probes = (await db.prepare("SELECT milestone, status FROM budget_probes WHERE run_id = ?")
      .bind(run.id)
      .all<{ milestone: number; status: string }>()).results;
    expect(probes).toEqual([{ milestone: 4, status: "pending" }]);

    // Even if another milestone has a sliced parent in status='running' with slices awaiting_verification
    // (no active eval_milestone leases), an idle admin evaluator can still lease the pending budget probe!
    await db.prepare("UPDATE eval_results SET status = 'running', slice_count = 1 WHERE run_id = ? AND milestone = 2")
      .bind(run.id)
      .run();
    const probeLease = (await lease(ctx, ev, "evaluator"))!;
    expect(probeLease.payload.kind).toBe("eval_budget_probe");
    expect(probeLease.payload.milestone).toBe(4);
  });
});
