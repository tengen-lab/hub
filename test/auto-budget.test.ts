import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONSECUTIVE_SATURATED_K,
  budgetRowsScaleFactor,
  checkLongitudinalSaturation,
  defaultProbePairs,
  effectiveEvalsFast,
  effectiveEvalsFull,
  GUMBEL_SH_GRID_K16,
  nextBudgetOnGrid,
  shouldPromoteHorizontal,
  summarizeInternalMilestone,
  wilsonOneSidedLcb95,
} from "../src/auto-budget";
import { maybeBudgetProbeStatement } from "../src/eval-slices";
import { planEvaluation, type ClusterNode, type GpuSpeedPriors } from "../src/planner";
import { upload } from "./helpers";
import { complete, learnRound, lease, playShard, setup } from "./training";

describe("auto-budget pure logic", () => {
  it("steps cleanly along K=16 Gumbel SH grid and computes exact supply rescale factor", () => {
    const seq: number[] = [];
    let cur: number | null = 17;
    while (cur !== null) {
      seq.push(cur);
      cur = nextBudgetOnGrid(cur, 257);
    }
    expect(seq).toEqual([...GUMBEL_SH_GRID_K16]);
    expect(nextBudgetOnGrid(257, 257)).toBeNull();
    expect(nextBudgetOnGrid(20, 257)).toBe(32);

    expect(effectiveEvalsFull(null)).toBe(32);
    expect(effectiveEvalsFull("{}")).toBe(32);
    expect(effectiveEvalsFull('{"n_evals_full":65}')).toBe(65);
    expect(effectiveEvalsFast(null)).toBe(1);
    expect(effectiveEvalsFast("{}")).toBe(1);
    expect(effectiveEvalsFast('{"n_evals_fast":4}')).toBe(4);
    expect(budgetRowsScaleFactor(32, 65)).toBeCloseTo(35 / 68, 9);
    expect(budgetRowsScaleFactor(129, 129, 0.25, 1, 4)).toBeCloseTo(132 / 141, 9);
    expect(budgetRowsScaleFactor(129, 193, 0.25, 4, 4)).toBeCloseTo(141 / 205, 9);
    expect(() => budgetRowsScaleFactor(129, 129, 0.25, 0, 1)).toThrow();
    expect(DEFAULT_CONSECUTIVE_SATURATED_K).toBe(3);
    expect(defaultProbePairs("go9")).toBe(50);
    expect(defaultProbePairs("gomoku15_multirule")).toBe(60);
    expect(defaultProbePairs("xiangqi")).toBe(64);
  });

  it("matches live XQ_b6c512 r3504..r4032 longitudinal saturation signal", () => {
    const history: [number, number][] = [
      [3504, 0.556],
      [3552, 0.544],
      [3600, 0.603],
      [3648, 0.566],
      [3696, 0.597],
      [3744, 0.588],
      [3792, 0.597],
      [3840, 0.544],
      [3888, 0.650],
      [3936, 0.572],
      [3984, 0.541],
      [4032, 0.525],
    ];
    const climbing = history.slice(0, 9).map(([milestone, score]) => ({ milestone, games: 160, score }));
    expect(checkLongitudinalSaturation(climbing, 2).saturated).toBe(false);

    const full = history.map(([milestone, score]) => ({ milestone, games: 160, score }));
    const now = checkLongitudinalSaturation(full, 2);
    expect(now.saturated).toBe(true);
    expect(now.evaluatedMilestones).toEqual([3984, 4032]);
    expect(now.recentLcb95.every((v) => v <= 0.5)).toBe(true);

    expect(checkLongitudinalSaturation(full, 3).saturated).toBe(false);
    expect(wilsonOneSidedLcb95(80, 160)).toBeLessThan(0.5);
    expect(
      summarizeInternalMilestone(100, [
        { kind: "internal", anchor: "r50", opponent_milestone: 50, games: 16, score: 0.5 } as any,
      ])?.games,
    ).toBe(16);
    // Internal match without explicit opponent_milestone (e.g., othello untrained_init) must be ignored.
    expect(
      summarizeInternalMilestone(16, [
        { kind: "internal", anchor: "untrained_init", games: 16, score: 0.5 } as any,
      ]),
    ).toBeNull();
    // External-only gap breaks consecutive saturation streak (r16 + r48 are not consecutive when r32 has 0 internal games).
    expect(
      checkLongitudinalSaturation(
        [
          { milestone: 16, games: 160, score: 0.5 },
          { milestone: 32, games: 0, score: 0 },
          { milestone: 48, games: 160, score: 0.5 },
        ],
        2,
      ).saturated,
    ).toBe(false);
  });

  it("gates longitudinal saturation on pooled K=3 Wilson LCB95 <= 0.50", () => {
    // Three consecutive milestones at 54.0% (160g each): each individual Wilson LCB95 is 0.474 <= 0.50,
    // but pooled over 480 games Wilson LCB95 = 0.5024 > 0.50 -> still improving, NOT saturated.
    const slowClimb = [
      { milestone: 5696, games: 160, score: 0.54 },
      { milestone: 5728, games: 160, score: 0.54 },
      { milestone: 5760, games: 160, score: 0.54 },
    ];
    const pooledHold = checkLongitudinalSaturation(slowClimb);
    expect(pooledHold.saturated).toBe(false);
    expect(pooledHold.consecutiveSaturated).toBe(3);
    expect(pooledHold.pooledLcb95).toBeGreaterThan(0.5);
    expect(pooledHold.reason).toBe("pooled_still_improving");

    // Actual XQ_b6c512 Dec 10 sequence around r5696..r5760 must NOT falsely trigger under pooled K=3.
    const dec10 = [
      { milestone: 5664, games: 160, score: 0.56875 },
      { milestone: 5696, games: 160, score: 0.534375 },
      { milestone: 5728, games: 160, score: 0.55625 },
      { milestone: 5760, games: 160, score: 0.53125 },
    ];
    expect(checkLongitudinalSaturation(dec10).saturated).toBe(false);
    expect(checkLongitudinalSaturation(dec10).pooledLcb95).toBeGreaterThan(0.5);

    // Genuine plateau (e.g., XQ_b6c512 r4384 / r4448 / r5152 style ~50-52% over 3 milestones): triggers cleanly.
    const plateau = [
      { milestone: 5088, games: 160, score: 0.51875 },
      { milestone: 5120, games: 160, score: 0.50625 },
      { milestone: 5152, games: 160, score: 0.525 },
    ];
    const sat = checkLongitudinalSaturation(plateau);
    expect(sat.saturated).toBe(true);
    expect(sat.pooledLcb95).toBeLessThanOrEqual(0.5);
    expect(sat.reason).toBe("saturated");
  });

  it("gates horizontal promotion strictly on paired LCB95 > 0.50", () => {
    expect(shouldPromoteHorizontal(64, 0.5)).toBe(false);
    expect(shouldPromoteHorizontal(64, 0.5001)).toBe(true);
    expect(shouldPromoteHorizontal(8, 0.99)).toBe(false);
    expect(shouldPromoteHorizontal(64, null)).toBe(false);
  });
});

describe("auto-budget D1 orchestration and EMA rescaling", () => {
  it("rescales node_run_speeds.actor_rows and records budget_changed_round on manual n_evals_full patch", async () => {
    const s = await setup({ milestone_interval: 16 });
    const { ctx, admin, run } = s;
    const db = ctx.env.DB;
    const actor = await s.node("actor-1", ["actor"], [], undefined, undefined, undefined, { client_version: 16 });

    await db.prepare(
      `INSERT INTO node_run_speeds (run_id, node_id, actor_seconds, actor_play_seconds, actor_evals, actor_rows)
       VALUES (?, ?, 100, 90, 350000, 10000)`,
    ).bind(run.id, actor.nodeId).run();
    await db.prepare("UPDATE training_runs SET current_round = 48 WHERE id = ?").bind(run.id).run();

    const patch = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { config_overrides: { n_evals_full: 65 }, auto_scale_budget: true },
    });
    expect(patch.status).toBe(200);

    const runRow = await db.prepare(
      "SELECT auto_scale_budget, budget_changed_round, config_overrides_json FROM training_runs WHERE id = ?",
    ).bind(run.id).first<{ auto_scale_budget: number; budget_changed_round: number; config_overrides_json: string }>();
    expect(runRow?.auto_scale_budget).toBe(1);
    expect(runRow?.budget_changed_round).toBe(48);
    expect(JSON.parse(runRow!.config_overrides_json).n_evals_full).toBe(65);

    const speedRow = await db.prepare(
      "SELECT actor_evals, actor_rows FROM node_run_speeds WHERE run_id = ? AND node_id = ?",
    ).bind(run.id, actor.nodeId).first<{ actor_evals: number; actor_rows: number }>();
    expect(speedRow?.actor_evals).toBe(350000);
    expect(speedRow?.actor_rows).toBeCloseTo(10000 * (35 / 68), 3);
  });

  it("leases eval_budget_probe, returns probe on failure, holds on LCB95<=0.50, and promotes on LCB95>0.50", async () => {
    const s = await setup({ milestone_interval: 16 });
    const { ctx, admin, run } = s;
    const db = ctx.env.DB;
    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "external" },
    });
    const enableRes = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { auto_scale_budget: true },
    });
    expect(enableRes.status).toBe(200);

    const evalNode = await s.node("eval-admin", ["evaluator"], [], undefined, undefined, undefined, {
      client_version: 17,
      budget_probe: true,
    });
    const actor = await s.node("actor-1", ["actor"], [], undefined, undefined, undefined, { client_version: 16 });
    await db.prepare(
      `INSERT INTO node_run_speeds (run_id, node_id, actor_seconds, actor_play_seconds, actor_evals, actor_rows)
       VALUES (?, ?, 100, 90, 350000, 10000)`,
    ).bind(run.id, actor.nodeId).run();

    const learner = await s.node("learner-1", ["learner"], [], undefined, undefined, undefined, { client_version: 16 });
    await learnRound(ctx, learner);
    const modelUpload = await db.prepare(
      "SELECT id, sha256, size_bytes FROM uploads WHERE run_id = ? AND status = 'committed' LIMIT 1",
    ).bind(run.id).first<{ id: string; sha256: string; size_bytes: number }>();
    expect(modelUpload).toBeTruthy();
    const ckKey = modelUpload!.id;
    const ckSha = modelUpload!.sha256;
    const ckSize = modelUpload!.size_bytes;
    const nowIso = new Date().toISOString();
    await db.prepare("UPDATE training_runs SET current_round = 32 WHERE id = ?").bind(run.id).run();

    // Insert a pending probe and verify lease -> fail -> trigger returns to pending.
    await db.prepare(
      `INSERT INTO budget_probes (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
       VALUES (?, 32, ?, ?, ?, 32, 49, 64, ?)`,
    ).bind(run.id, ckKey, ckSha, ckSize, nowIso).run();

    const firstLease = await lease(ctx, evalNode, "evaluator");
    expect(firstLease?.payload.kind).toBe("eval_budget_probe");
    expect(firstLease?.payload.from_evals).toBe(32);
    expect(firstLease?.payload.to_evals).toBe(49);

    const failRes = await ctx.request(`/api/v1/tasks/${firstLease!.lease_id}/fail`, {
      key: evalNode.key,
      body: { node_id: evalNode.nodeId, error: "transient_oom" },
    });
    expect(failRes.status).toBe(200);
    const returned = await db.prepare("SELECT status, node_id FROM budget_probes WHERE run_id = ? AND milestone = 32")
      .bind(run.id)
      .first<{ status: string; node_id: string | null }>();
    expect(returned?.status).toBe("pending");
    expect(returned?.node_id).toBeNull();

    // Re-lease and submit a negative probe (LCB95 <= 0.50) -> no promotion.
    const secondLease = await lease(ctx, evalNode, "evaluator");
    expect(secondLease?.payload.kind).toBe("eval_budget_probe");
    const negHttp = await complete(ctx, evalNode, secondLease!.lease_id, {
      kind: "budget_probe_done",
      games: 128,
      pairs: 64,
      wins: 64,
      draws: 0,
      losses: 64,
      score: 0.5,
      paired_se: 0.04,
      paired_lcb95: 0.434,
      wilson_lcb95: 0.427,
      wall_sec: 12.5,
    });
    expect(negHttp.status).toBe(200);
    const negRes = (await negHttp.json()) as { promoted: boolean; to_evals: number };
    expect(negRes.promoted).toBe(false);
    expect(negRes.to_evals).toBe(32);

    // Insert a second probe at r64 and submit a positive probe (LCB95 > 0.50) -> promotes 32 -> 49!
    await db.prepare("UPDATE training_runs SET current_round = 64 WHERE id = ?").bind(run.id).run();
    await db.prepare(
      `INSERT INTO budget_probes (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
       VALUES (?, 64, ?, ?, ?, 32, 49, 64, ?)`,
    ).bind(run.id, ckKey, ckSha, ckSize, nowIso).run();

    const thirdLease = await lease(ctx, evalNode, "evaluator");
    expect(thirdLease?.payload.kind).toBe("eval_budget_probe");
    const posHttp = await complete(ctx, evalNode, thirdLease!.lease_id, {
      kind: "budget_probe_done",
      games: 128,
      pairs: 64,
      wins: 84,
      draws: 4,
      losses: 40,
      score: 86 / 128,
      paired_se: 0.035,
      paired_lcb95: 0.614,
      wilson_lcb95: 0.598,
      wall_sec: 15.0,
    });
    expect(posHttp.status).toBe(200);
    const posRes = (await posHttp.json()) as { promoted: boolean; to_evals: number };
    expect(posRes.promoted).toBe(true);
    expect(posRes.to_evals).toBe(49);

    const promotedRun = await db.prepare(
      "SELECT config_overrides_json, budget_changed_round FROM training_runs WHERE id = ?",
    ).bind(run.id).first<{ config_overrides_json: string; budget_changed_round: number }>();
    expect(JSON.parse(promotedRun!.config_overrides_json).n_evals_full).toBe(49);
    expect(promotedRun?.budget_changed_round).toBe(64);

    // Verify actor_rows rescaled by 35 / 52 instantaneously.
    const rescaledSpeed = await db.prepare(
      "SELECT actor_rows FROM node_run_speeds WHERE run_id = ? AND node_id = ?",
    ).bind(run.id, actor.nodeId).first<{ actor_rows: number }>();
    expect(rescaledSpeed?.actor_rows).toBeCloseTo(10000 * (35 / 52), 3);

    // Verify public run notice was published.
    const notice = await db.prepare(
      "SELECT kind, round, body FROM run_notices WHERE run_id = ? ORDER BY id DESC LIMIT 1",
    ).bind(run.id).first<{ kind: string; round: number; body: string }>();
    expect(notice?.kind).toBe("hyperparam");
    expect(notice?.round).toBe(64);
    expect(notice?.body).toContain("32");
    expect(notice?.body).toContain("49");
  });

  it("rescales actor_rows exactly once under repeated PATCH, allows admin probe under verification_mode=all, invalidates on rollback, and rejects contradictory stats", async () => {
    const s = await setup({ milestone_interval: 16 });
    const { ctx, admin, run } = s;
    const db = ctx.env.DB;

    // 1) Duplicate/repeated n_evals_full PATCH must rescale actor_rows only once (SQLite trigger is atomic on OLD != NEW).
    const actor = await s.node("actor-dup", ["actor"], [], undefined, undefined, undefined, { client_version: 17 });
    await db.prepare(
      `INSERT INTO node_run_speeds (run_id, node_id, actor_seconds, actor_play_seconds, actor_evals, actor_rows)
       VALUES (?, ?, 100, 90, 350000, 10000)`,
    ).bind(run.id, actor.nodeId).run();

    const [p1, p2] = await Promise.all([
      ctx.request(`/api/v1/admin/runs/${run.id}`, {
        cookie: admin.cookie,
        method: "PATCH",
        body: { config_overrides: { n_evals_full: 49 }, auto_scale_budget: true },
      }),
      ctx.request(`/api/v1/admin/runs/${run.id}`, {
        cookie: admin.cookie,
        method: "PATCH",
        body: { config_overrides: { n_evals_full: 49 }, auto_scale_budget: true },
      }),
    ]);
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);
    const speedAfter = await db.prepare(
      "SELECT actor_rows FROM node_run_speeds WHERE run_id = ? AND node_id = ?",
    ).bind(run.id, actor.nodeId).first<{ actor_rows: number }>();
    expect(speedAfter?.actor_rows).toBeCloseTo(10000 * (35 / 52), 3);

    // 2) Under verification_mode = "all", admin evaluator CAN still lease eval_budget_probe.
    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "all" },
    });
    const learner = await s.node("learner-1", ["learner"], [], undefined, undefined, undefined, { client_version: 17 });
    await learnRound(ctx, learner);
    const modelUpload = await db.prepare(
      "SELECT id, sha256, size_bytes FROM uploads WHERE run_id = ? AND status = 'committed' LIMIT 1",
    ).bind(run.id).first<{ id: string; sha256: string; size_bytes: number }>();
    expect(modelUpload).toBeTruthy();

    const adminEval = await s.node("eval-admin-all", ["evaluator"], [], undefined, undefined, undefined, {
      client_version: 17,
      budget_probe: true,
    });
    const nowIso = new Date().toISOString();
    await db.prepare("UPDATE training_runs SET current_round = 32 WHERE id = ?").bind(run.id).run();
    await db.prepare(
      `INSERT INTO budget_probes (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
       VALUES (?, 32, ?, ?, ?, 49, 65, 64, ?)`,
    ).bind(run.id, modelUpload!.id, modelUpload!.sha256, modelUpload!.size_bytes, nowIso).run();

    const allModeLease = await lease(ctx, adminEval, "evaluator");
    expect(allModeLease?.payload.kind).toBe("eval_budget_probe");

    // 3) Contradictory stats (score != (wins + 0.5*draws)/games or paired_lcb95 > score) -> 400.
    const badStats = await complete(ctx, adminEval, allModeLease!.lease_id, {
      kind: "budget_probe_done",
      games: 128,
      pairs: 64,
      wins: 64,
      draws: 0,
      losses: 64,
      score: 0.9,
      paired_se: 0.01,
      paired_lcb95: 0.88,
      wilson_lcb95: 0.85,
      wall_sec: 5.0,
    });
    expect(badStats.status).toBe(400);

    // 4) Rollback (epoch bump) invalidates running probe & cancels its lease via trigger.
    await db.prepare("UPDATE training_runs SET epoch = epoch + 1 WHERE id = ?").bind(run.id).run();
    const probeAfterRb = await db.prepare("SELECT status FROM budget_probes WHERE run_id = ? AND milestone = 32")
      .bind(run.id)
      .first<{ status: string }>();
    const leaseAfterRb = await db.prepare("SELECT status FROM task_leases WHERE id = ?")
      .bind(allModeLease!.lease_id)
      .first<{ status: string }>();
    expect(probeAfterRb?.status).toBe("failed");
    expect(leaseAfterRb?.status).toBe("cancelled");

    // 5) Hot-patch per-run auto-budget tuning knobs via Admin API, validate game bounds, and reset with null.
    const setParams = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: {
        auto_budget_consecutive_k: 3,
        auto_budget_max_evals: 129,
        auto_budget_probe_pairs: 48,
      },
    });
    expect(setParams.status).toBe(200);
    const tuned = await db.prepare(
      "SELECT auto_budget_consecutive_k, auto_budget_max_evals, auto_budget_probe_pairs FROM training_runs WHERE id = ?",
    ).bind(run.id).first<{
      auto_budget_consecutive_k: number | null;
      auto_budget_max_evals: number | null;
      auto_budget_probe_pairs: number | null;
    }>();
    expect(tuned).toEqual({
      auto_budget_consecutive_k: 3,
      auto_budget_max_evals: 129,
      auto_budget_probe_pairs: 48,
    });

    const tooManyPairs = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { auto_budget_probe_pairs: 125 },
    });
    expect(tooManyPairs.status).toBe(400);

    const resetParams = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: {
        auto_budget_consecutive_k: null,
        auto_budget_max_evals: null,
        auto_budget_probe_pairs: null,
      },
    });
    expect(resetParams.status).toBe(200);
    const cleared = await db.prepare(
      "SELECT auto_budget_consecutive_k, auto_budget_max_evals, auto_budget_probe_pairs FROM training_runs WHERE id = ?",
    ).bind(run.id).first<{
      auto_budget_consecutive_k: number | null;
      auto_budget_max_evals: number | null;
      auto_budget_probe_pairs: number | null;
    }>();
    expect(cleared).toEqual({
      auto_budget_consecutive_k: null,
      auto_budget_max_evals: null,
      auto_budget_probe_pairs: null,
    });
  });

  it("handles duplicate probe completion atomically, rejects forged paired_lcb95, cancels running probes on manual budget bounce, isolates rollback epochs, and blocks unsupported othello8", async () => {
    const s = await setup({ milestone_interval: 16 });
    const { ctx, admin, run } = s;
    const db = ctx.env.DB;
    await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { auto_scale_budget: true },
    });
    const learner = await s.node("learner-r2", ["learner"], [], undefined, undefined, undefined, { client_version: 17 });
    await learnRound(ctx, learner);
    const up = await db.prepare(
      "SELECT id, sha256, size_bytes FROM uploads WHERE run_id = ? AND status = 'committed' LIMIT 1",
    ).bind(run.id).first<{ id: string; sha256: string; size_bytes: number }>();
    const ev = await s.node("eval-r2", ["evaluator"], [], undefined, undefined, undefined, {
      client_version: 17,
      budget_probe: true,
    });
    const nowIso = new Date().toISOString();
    await db.prepare("UPDATE training_runs SET current_round = 16 WHERE id = ?").bind(run.id).run();

    // 1) Duplicate concurrent completion on the same lease: exactly one 200 (with promoted=1, audit, notice) and one 409.
    await db.prepare(
      `INSERT INTO budget_probes (run_id, epoch, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
       VALUES (?, 0, 16, ?, ?, ?, 32, 49, 16, ?)`,
    ).bind(run.id, up!.id, up!.sha256, up!.size_bytes, nowIso).run();
    const l1 = await lease(ctx, ev, "evaluator");
    expect(l1?.payload.kind).toBe("eval_budget_probe");

    // First verify forged paired_lcb95 inconsistent with score - 1.64485 * paired_se is rejected with 400.
    const forged = await complete(ctx, ev, l1!.lease_id, {
      kind: "budget_probe_done",
      games: 32,
      pairs: 16,
      wins: 20,
      draws: 0,
      losses: 12,
      score: 0.625,
      paired_se: 0.125,
      paired_lcb95: 0.61,
      wilson_lcb95: 0.478,
      wall_sec: 4.0,
    });
    expect(forged.status).toBe(400);

    const validReport = {
      kind: "budget_probe_done",
      games: 32,
      pairs: 16,
      wins: 26,
      draws: 0,
      losses: 6,
      score: 26 / 32,
      paired_se: 0.06,
      paired_lcb95: 26 / 32 - 1.6448536269514722 * 0.06,
      wilson_lcb95: wilsonOneSidedLcb95(26, 32),
      wall_sec: 5.0,
    };
    const [rA, rB] = await Promise.all([
      complete(ctx, ev, l1!.lease_id, validReport),
      complete(ctx, ev, l1!.lease_id, validReport),
    ]);
    // /complete returns idempotent 200 for competing completions of the same lease;
    // the atomic finishLease batch must record promoted=1, 1 audit entry, and 1 notice.
    expect([rA.status, rB.status]).toEqual([200, 200]);
    const runAfterDup = await db.prepare("SELECT config_overrides_json FROM training_runs WHERE id = ?")
      .bind(run.id).first<{ config_overrides_json: string }>();
    expect(JSON.parse(runAfterDup!.config_overrides_json).n_evals_full).toBe(49);
    const probeRow = await db.prepare("SELECT promoted FROM budget_probes WHERE run_id = ? AND epoch = 0 AND milestone = 16")
      .bind(run.id).first<{ promoted: number }>();
    const auditCnt = await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'system.budget.escalate' AND target_id = ?")
      .bind(run.id).first<{ n: number }>();
    const noticeCnt = await db.prepare("SELECT COUNT(*) AS n FROM run_notices WHERE run_id = ? AND kind = 'hyperparam'")
      .bind(run.id).first<{ n: number }>();
    expect(probeRow?.promoted).toBe(1);
    expect(auditCnt?.n).toBe(1);
    expect(noticeCnt?.n).toBe(1);

    // 2) Manual budget bounce (49 -> 65 -> 49) cancels an in-flight running probe so it cannot re-promote.
    await db.prepare("UPDATE training_runs SET current_round = 32 WHERE id = ?").bind(run.id).run();
    await db.prepare(
      `INSERT INTO budget_probes (run_id, epoch, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
       VALUES (?, 0, 32, ?, ?, ?, 49, 65, 16, ?)`,
    ).bind(run.id, up!.id, up!.sha256, up!.size_bytes, nowIso).run();
    const l2 = await lease(ctx, ev, "evaluator");
    expect(l2?.payload.kind).toBe("eval_budget_probe");
    await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { config_overrides: { n_evals_full: 65 } },
    });
    await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { config_overrides: { n_evals_full: 49 } },
    });
    const staleSubmit = await complete(ctx, ev, l2!.lease_id, validReport);
    expect(staleSubmit.status).toBe(409);

    // 3) Rollback epoch increment clamps budget_changed_round to current_round and isolates unique key.
    await db.prepare("UPDATE training_runs SET epoch = 1, current_round = 16 WHERE id = ?").bind(run.id).run();
    const afterRbRun = await db.prepare("SELECT budget_changed_round FROM training_runs WHERE id = ?")
      .bind(run.id).first<{ budget_changed_round: number }>();
    expect(afterRbRun?.budget_changed_round).toBe(16);
    await db.prepare(
      `INSERT INTO budget_probes (run_id, epoch, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
       VALUES (?, 1, 32, ?, ?, ?, 49, 65, 50, ?)`,
    ).bind(run.id, up!.id, up!.sha256, up!.size_bytes, nowIso).run();
    const freshRow = await db.prepare("SELECT status FROM budget_probes WHERE run_id = ? AND epoch = 1 AND milestone = 32")
      .bind(run.id).first<{ status: string }>();
    expect(freshRow?.status).toBe("pending");

    // 3b) Recomputed LCB95 (not client-rounded 0.501) governs the 50% promotion boundary.
    const l3 = await lease(ctx, ev, "evaluator");
    expect(l3?.payload.kind).toBe("eval_budget_probe");
    const edgeResp = await complete(ctx, ev, l3!.lease_id, {
      kind: "budget_probe_done",
      games: 100,
      pairs: 50,
      wins: 20,
      draws: 72,
      losses: 8,
      score: 0.56,
      paired_se: 0.03681171,
      paired_lcb95: 0.501, // within 2e-3 of 0.49945, but recomputed LCB95 <= 0.50 must NOT promote
      wilson_lcb95: wilsonOneSidedLcb95(56, 100),
      wall_sec: 4.0,
    });
    expect(edgeResp.status).toBe(200);
    const edgeJson = (await edgeResp.json()) as { promoted: boolean; to_evals: number };
    expect(edgeJson.promoted).toBe(false);
    expect(edgeJson.to_evals).toBe(49);

    // 4) Unsupported game (othello8) rejects auto_scale_budget=true with 400.
    const oth = await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      method: "POST",
      body: { title: "othello-test", game: "othello8", arm: "mini", seed: 17, milestone_interval: 16 },
    });
    expect(oth.status).toBe(201);
    const othJson = (await oth.json()) as { run?: { id: string }; id?: string };
    const othId = othJson.run?.id ?? othJson.id;
    expect(othId).toBeTruthy();
    const enableOth = await ctx.request(`/api/v1/admin/runs/${othId}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { auto_scale_budget: true },
    });
    expect(enableOth.status).toBe(400);
  });
});

describe("unified budget probe planner and priority scheduling", () => {
  const emptyPriors: GpuSpeedPriors = {
    learnerSecondsByGpu: new Map(),
    actorRpsByGpu: new Map(),
  };

  function plannerNode(id: string, overrides: Partial<ClusterNode> = {}): ClusterNode {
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
      budget_probe: true,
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

  it("allocates a concurrent probe slot only when supply >= 0.80x and honors probe capability for learner reservation", () => {
    const learner = plannerNode("a100", {
      gpu_name: "A100",
      gpu_vram_mb: 40960,
      roles: ["learner", "evaluator"],
      can_learn: true,
      can_evaluate_current: false,
      budget_probe: false,
      actor_rows_per_sec: null,
      learner_seconds: 40,
      busy: false,
    });
    const evProbe = plannerNode("ev-probe", { actor_rows_per_sec: 400, eval_rate: 4000, budget_probe: true });
    const evActive = plannerNode("ev-active", {
      actor_rows_per_sec: 120,
      eval_rate: 4000,
      busy: true,
      active_role: "evaluator",
      active_run_id: "run_1",
      can_evaluate_current: false,
      budget_probe: false,
    });

    // Healthy remaining actor supply (400 vs 16384/40 = 409.6 -> ~0.98x >= 0.80x) permits running a
    // budget probe alongside one active milestone evaluation.
    const healthyPlan = planEvaluation({
      requestingNode: evProbe,
      allNodes: [learner, evProbe, evActive],
      runStatus: "active",
      activeEvalCount: 1,
      pendingEvalCount: 1,
      rowsPerRound: 16384,
      roundSeconds: 40,
      priors: emptyPriors,
      reservedLearnerId: "a100",
      currentRunId: "run_1",
      probe: true,
    });
    expect(healthyPlan.maxConcurrency).toBe(2);
    expect(healthyPlan.shouldYield).toBe(false);

    // Tight supply (< 0.80x) caps concurrency back to 1 so activeEvalCount=1 waits.
    const tightPlan = planEvaluation({
      requestingNode: evProbe,
      allNodes: [learner, { ...evProbe, actor_rows_per_sec: 100 }, evActive],
      runStatus: "active",
      activeEvalCount: 1,
      pendingEvalCount: 1,
      rowsPerRound: 16384,
      roundSeconds: 40,
      priors: emptyPriors,
      reservedLearnerId: "a100",
      currentRunId: "run_1",
      probe: true,
    });
    expect(tightPlan.maxConcurrency).toBe(1);
    expect(tightPlan.shouldYield).toBe(true);

    // Reserved learner yields probe iff another node can actually run probes (can_evaluate_current=true).
    const learnerYields = planEvaluation({
      requestingNode: { ...learner, can_evaluate_current: true, budget_probe: true },
      allNodes: [{ ...learner, can_evaluate_current: true, budget_probe: true }, evProbe],
      runStatus: "active",
      activeEvalCount: 0,
      pendingEvalCount: 1,
      rowsPerRound: 16384,
      roundSeconds: 40,
      priors: emptyPriors,
      reservedLearnerId: "a100",
      currentRunId: "run_1",
      probe: true,
    });
    expect(learnerYields.shouldYield).toBe(true);

    const learnerAlone = planEvaluation({
      requestingNode: { ...learner, can_evaluate_current: true, budget_probe: true },
      allNodes: [
        { ...learner, can_evaluate_current: true, budget_probe: true },
        { ...evActive, busy: false, active_role: null, can_evaluate_current: false },
      ],
      runStatus: "active",
      activeEvalCount: 0,
      pendingEvalCount: 1,
      rowsPerRound: 16384,
      roundSeconds: 40,
      priors: emptyPriors,
      reservedLearnerId: "a100",
      currentRunId: "run_1",
      probe: true,
    });
    expect(learnerAlone.shouldYield).toBe(false);

    // Holds other session peer cannot accept this run's probe, so learner must not yield to it.
    const learnerWithBusyPeerSession = planEvaluation({
      requestingNode: { ...learner, can_evaluate_current: true, budget_probe: true },
      allNodes: [
        { ...learner, can_evaluate_current: true, budget_probe: true },
        { ...evProbe, holds_other_session: true },
      ],
      runStatus: "active",
      activeEvalCount: 0,
      pendingEvalCount: 1,
      rowsPerRound: 16384,
      roundSeconds: 40,
      priors: emptyPriors,
      reservedLearnerId: "a100",
      currentRunId: "run_1",
      probe: true,
    });
    expect(learnerWithBusyPeerSession.shouldYield).toBe(false);
  });

  it("prioritizes pending budget_probe ahead of queued milestones/slices, reserves tight slots, runs concurrently when healthy, falls back when probe nodes go offline, and exposes budget_probes in admin/state", async () => {
    const s = await setup({
      game: "xiangqi",
      arm: "XQ_b6c512",
      target_rounds: 12,
      milestone_interval: 1,
      max_model_lag_rounds: 0,
    });
    const { ctx, admin, run, learner, actor } = s;
    const db = ctx.env.DB;

    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "external" },
    });
    await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { auto_scale_budget: true },
    });

    // Restrict setup's default actor to actor-only so test evaluators control eval scheduling cleanly.
    await db.prepare(`UPDATE worker_nodes SET roles_json = '["actor"]' WHERE id = ?`).bind(actor.nodeId).run();

    // Generate 4 milestones with real committed actor_model uploads (r1..r4).
    await learnRound(ctx, learner);
    for (let r = 2; r <= 4; r++) {
      await playShard(ctx, actor, 1024);
      await learnRound(ctx, learner);
    }
    await db.prepare("UPDATE eval_results SET status = 'completed' WHERE run_id = ? AND milestone <= 2").bind(run.id).run();
    // Mark r3/r4 completed momentarily while ev-probe completes one self-play batch with ["actor","evaluator"] so it is registered in online node_presence.
    await db.prepare("UPDATE eval_results SET status = 'completed' WHERE run_id = ? AND milestone IN (3, 4)").bind(run.id).run();
    const evProbe = await s.node("ev-probe", ["actor", "evaluator"], [], undefined, true, true, {
      client_version: 17,
      budget_probe: true,
    });
    const evPlain1 = await s.node("ev-plain-1", ["actor", "evaluator"], [], undefined, true, true, {
      client_version: 17,
      budget_probe: false,
    });
    const evPlain2 = await s.node("ev-plain-2", ["actor", "evaluator"], [], undefined, true, true, {
      client_version: 17,
      budget_probe: false,
    });

    const leaseRoles = async (n: typeof evProbe, roles: string[]) => {
      const res = await ctx.request("/api/v1/tasks/lease", {
        key: n.key,
        body: { node_id: n.nodeId, roles, games: [], driver: "pytorch", live_sessions: n.sessions ?? [] },
      });
      return ((await res.json()) as { lease: { lease_id: string; payload: Record<string, any> } | null }).lease;
    };

    for (const n of [evProbe, evPlain1, evPlain2]) {
      const sp = await leaseRoles(n, ["actor", "evaluator"]);
      expect(sp?.payload.kind).toBe("self_play_batch");
      await upload(ctx, n, sp!.lease_id, "shard", `warm_${n.nodeId}`);
      expect((await complete(ctx, n, sp!.lease_id, {
        kind: "self_play_done",
        epoch: 0,
        model_rounds: [sp!.payload.model_round],
        evals_spent: sp!.payload.target_evals,
        rows_count: 256,
      })).status).toBe(200);
    }

    // Re-open r3 and r4 as pending milestones.
    await db.prepare("UPDATE eval_results SET status = 'pending' WHERE run_id = ? AND milestone IN (3, 4)").bind(run.id).run();

    // Seed node_run_speeds so actor supply is tight (< 0.80x demand: learner demand = 1024/30 = 34.13 rps vs 10 rps total actors -> maxConcurrency = 1).
    for (const [id, lSec, aSec, aRows] of [
      [learner.nodeId, 30, 0, 0],
      [actor.nodeId, null, 100, 300],
      [evProbe.nodeId, null, 100, 300],
      [evPlain1.nodeId, null, 100, 200],
      [evPlain2.nodeId, null, 100, 200],
    ] as const) {
      await db.prepare(
        `INSERT INTO node_run_speeds (run_id, node_id, learner_seconds, actor_seconds, actor_rows)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(run_id, node_id) DO UPDATE SET learner_seconds=excluded.learner_seconds, actor_seconds=excluded.actor_seconds, actor_rows=excluded.actor_rows`,
      ).bind(run.id, id, lSec, aSec, aRows).run();
    }

    // 1) evPlain1 starts r3 -> materializes r3 slices (slice_0 running, slice_1 pending, r4 pending).
    const r3Slice0 = await lease(ctx, evPlain1, "evaluator");
    expect(r3Slice0?.payload.kind).toBe("eval_milestone");
    expect(r3Slice0?.payload.milestone).toBe(3);

    // 2) Enqueue Gate 1 budget_probe for milestone r2 (32 -> 49) while r3 has pending slices and r4 is pending.
    const r2Row = await db.prepare("SELECT checkpoint_key, checkpoint_sha256, checkpoint_size FROM eval_results WHERE run_id = ? AND milestone = 2")
      .bind(run.id).first<{ checkpoint_key: string; checkpoint_sha256: string; checkpoint_size: number }>();
    await db.prepare(
      `INSERT INTO budget_probes (run_id, epoch, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
       VALUES (?, 0, 2, ?, ?, ?, 32, 49, 64, ?)`,
    ).bind(run.id, r2Row!.checkpoint_key, r2Row!.checkpoint_sha256, r2Row!.checkpoint_size, new Date().toISOString()).run();

    // 3) Under tight supply (maxConcurrency=1) and active r3Slice0, neither evPlain2 nor evProbe can start a 2nd concurrent evaluation
    // (evProbe yields/caps in evaluate and falls through to self_play_batch instead of running concurrently).
    expect(await lease(ctx, evPlain2, "evaluator")).toBeNull();
    const tightProbePlay = await leaseRoles(evProbe, ["actor", "evaluator"]);
    expect(tightProbePlay?.payload.kind).toBe("self_play_batch");
    expect((await ctx.request(`/api/v1/tasks/${tightProbePlay!.lease_id}/fail`, {
      key: evProbe.key,
      body: { node_id: evProbe.nodeId, error: "abort_play" },
    })).status).toBe(200);

    // 4) Fail evPlain1's slice so activeEvalCount returns to 0.
    // Even with r3 slices & r4 still pending, evPlain2 cannot take r3 ahead of the online evProbe's probe reservation,
    // and evProbe immediately gets eval_budget_probe (NOT r3 slice_1 or r4)!
    expect((await ctx.request(`/api/v1/tasks/${r3Slice0!.lease_id}/fail`, {
      key: evPlain1.key,
      body: { node_id: evPlain1.nodeId, error: "abort" },
    })).status).toBe(200);
    expect(await lease(ctx, evPlain2, "evaluator")).toBeNull();

    // If the pending probe has already waited >= 900s (EVAL_YIELD_MAX_WAIT_SEC) without starting, release reservation so milestones cannot starve forever.
    const timedOutIso = new Date(Date.now() - 950_000).toISOString();
    await db.prepare("UPDATE budget_probes SET created_at = ? WHERE run_id = ? AND status = 'pending'").bind(timedOutIso, run.id).run();
    const unblockedAfterTimeout = await lease(ctx, evPlain2, "evaluator");
    expect(unblockedAfterTimeout?.payload.kind).toBe("eval_milestone");
    expect((await ctx.request(`/api/v1/tasks/${unblockedAfterTimeout!.lease_id}/fail`, {
      key: evPlain2.key,
      body: { node_id: evPlain2.nodeId, error: "abort" },
    })).status).toBe(200);
    await db.prepare("UPDATE budget_probes SET created_at = ? WHERE run_id = ? AND status = 'pending'").bind(new Date().toISOString(), run.id).run();
    expect(await lease(ctx, evPlain2, "evaluator")).toBeNull();

    const probeLease1 = await leaseRoles(evProbe, ["actor", "evaluator"]);
    expect(probeLease1?.payload.kind).toBe("eval_budget_probe");
    expect(probeLease1?.payload.milestone).toBe(2);

    // Verify admin/state surfaces the running budget probe.
    const adminRunning = (await (await ctx.request("/api/v1/admin/state", { cookie: admin.cookie })).json()) as any;
    expect(adminRunning.budget_probes.some((p: any) => p.run_id === run.id && p.milestone === 2 && p.status === "running")).toBe(true);

    // Return the probe via fail, raise actor supply well above 0.80x demand, let evPlain1 grab r3 slice when evProbe is offline,
    // then bring evProbe back online and verify evProbe STILL leases the pending probe CONCURRENTLY alongside running r3!
    expect((await ctx.request(`/api/v1/tasks/${probeLease1!.lease_id}/fail`, {
      key: evProbe.key,
      body: { node_id: evProbe.nodeId, error: "transient" },
    })).status).toBe(200);
    await db.prepare("UPDATE node_run_speeds SET actor_rows = 20000 WHERE run_id = ? AND node_id = ?").bind(run.id, actor.nodeId).run();

    // First test non-blocking fallback when no probe-capable node is online; hide evProbe briefly (clearing current_lease_id so node_presence.last_seen_at expires) then restore it.
    await db.prepare("UPDATE worker_nodes SET last_seen_at = '2000-01-01T00:00:00.000Z', current_lease_id = NULL WHERE id = ?").bind(evProbe.nodeId).run();
    const sliceWhileProbeOffline = await lease(ctx, evPlain1, "evaluator");
    expect(sliceWhileProbeOffline?.payload.kind).toBe("eval_milestone");
    expect(sliceWhileProbeOffline?.payload.milestone).toBe(3);

    // Restore evProbe online while evPlain1 is running r3 -> evProbe concurrently takes eval_budget_probe!
    await db.prepare("UPDATE worker_nodes SET last_seen_at = ? WHERE id = ?").bind(new Date().toISOString(), evProbe.nodeId).run();
    const probeLease2 = await leaseRoles(evProbe, ["actor", "evaluator"]);
    expect(probeLease2?.payload.kind).toBe("eval_budget_probe");
    expect(probeLease2?.payload.milestone).toBe(2);

    // Complete probe positively -> promotes 32 -> 49 and admin/state reflects promoted = 1.
    const promoRes = await complete(ctx, evProbe, probeLease2!.lease_id, {
      kind: "budget_probe_done",
      games: 128,
      pairs: 64,
      wins: 88,
      draws: 4,
      losses: 36,
      score: 90 / 128,
      paired_se: 0.032,
      paired_lcb95: 0.65,
      wilson_lcb95: wilsonOneSidedLcb95(90, 128),
      wall_sec: 8.5,
    });
    expect(promoRes.status).toBe(200);
    expect(((await promoRes.json()) as { promoted: boolean; to_evals: number }).promoted).toBe(true);

    const adminDone = (await (await ctx.request("/api/v1/admin/state", { cookie: admin.cookie })).json()) as any;
    expect(adminDone.budget_probes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ run_id: run.id, milestone: 2, status: "completed", promoted: 1, from_evals: 32, to_evals: 49 }),
      ]),
    );

    // Subsequent leases continue draining pending r3 slices cleanly.
    const nextSlice = await lease(ctx, evPlain2, "evaluator");
    expect(nextSlice?.payload.kind).toBe("eval_milestone");
    expect(nextSlice?.payload.milestone).toBe(3);
  });

  it("honors yieldAsLearner, evalCosts opportunity-cost yield, and 900s max-wait fallback for budget probes", async () => {
    const s = await setup({ milestone_interval: 1 });
    const { ctx, admin, run, learner, actor } = s;
    const db = ctx.env.DB;

    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "external" },
    });
    await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { auto_scale_budget: true },
    });

    await learnRound(ctx, learner);
    const up = await db.prepare("SELECT id, sha256, size_bytes FROM uploads WHERE run_id = ? AND kind = 'actor_model' AND status = 'committed' LIMIT 1")
      .bind(run.id).first<{ id: string; sha256: string; size_bytes: number }>();
    // Pause r1 milestone evaluation momentarily while warming nodes' dispatch_json.
    await db.prepare("UPDATE eval_results SET status = 'completed' WHERE run_id = ? AND milestone = 1").bind(run.id).run();

    // Register dual-role learner and two evaluators: expensive/fast actor (cost > 0) vs pure cheap evaluator (cost = 0).
    await db.prepare(`UPDATE worker_nodes SET roles_json = '["actor"]' WHERE id = ?`).bind(actor.nodeId).run();
    await db.prepare(
      `UPDATE worker_nodes
       SET roles_json = '["learner","evaluator"]',
           capabilities_json = json_set(capabilities_json, '$.budget_probe', json('true'))
       WHERE id = ?`,
    ).bind(learner.nodeId).run();
    const expensiveEv = await s.node("ev-expensive", ["actor", "evaluator"], [], undefined, true, true, {
      client_version: 17,
      budget_probe: true,
    });
    const cheapEv = await s.node("ev-cheap", ["evaluator"], [], undefined, true, true, {
      client_version: 17,
      budget_probe: true,
    });

    const leaseRoles = async (n: typeof expensiveEv, roles: string[]) => {
      const res = await ctx.request("/api/v1/tasks/lease", {
        key: n.key,
        body: { node_id: n.nodeId, roles, games: [], driver: "pytorch", live_sessions: n.sessions ?? [] },
      });
      return ((await res.json()) as { lease: { lease_id: string; payload: Record<string, any> } | null }).lease;
    };

    // Warm dispatch_json on all nodes before opening probe & pending milestone (256 rows < needed_rows=1024).
    const spExp = await leaseRoles(expensiveEv, ["actor", "evaluator"]);
    expect(spExp?.payload.kind).toBe("self_play_batch");
    await upload(ctx, expensiveEv, spExp!.lease_id, "shard", "warm_exp");
    expect((await complete(ctx, expensiveEv, spExp!.lease_id, {
      kind: "self_play_done",
      epoch: 0,
      model_rounds: [1],
      evals_spent: 64,
      rows_count: 256,
    })).status).toBe(200);
    expect(await leaseRoles(cheapEv, ["evaluator"])).toBeNull();
    expect(await leaseRoles(learner, ["learner", "evaluator"])).toBeNull();

    // Seed speeds: supplyRatio < 0.80 (learner demand 1024/10=102.4 rps vs 51 rps) so maxConcurrency=1 and expensiveEv has cost > 0 while cheapEv has cost = 0.
    await db.prepare(
      `INSERT INTO node_run_speeds (run_id, node_id, learner_seconds, actor_seconds, actor_rows)
       VALUES (?, ?, 10, 0, 0), (?, ?, NULL, 100, 100), (?, ?, NULL, 100, 5000)
       ON CONFLICT(run_id, node_id) DO UPDATE SET learner_seconds=excluded.learner_seconds, actor_seconds=excluded.actor_seconds, actor_rows=excluded.actor_rows`,
    ).bind(run.id, learner.nodeId, run.id, actor.nodeId, run.id, expensiveEv.nodeId).run();

    // Enqueue pending milestone (r1) + pending probe (r1) simultaneously while current_round = latest_resume_round = 1.
    await db.prepare("UPDATE eval_results SET status = 'pending' WHERE run_id = ? AND milestone = 1").bind(run.id).run();
    await db.prepare(
      `INSERT INTO budget_probes (run_id, epoch, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
       VALUES (?, 0, 1, ?, ?, ?, 32, 49, 64, ?)`,
    ).bind(run.id, up!.id, up!.sha256, up!.size_bytes, new Date().toISOString()).run();

    // 1) Reserved learner polling ["learner", "evaluator"] yields both probe AND pending r1 milestone to evaluators.
    expect(await leaseRoles(learner, ["learner", "evaluator"])).toBeNull();

    // 2) Actor+evaluator yields fresh probe (< 900s wait) to idle cheap pure evaluator and falls through to self_play_batch (never bypasses probe for r1 milestone).
    const expFresh = await leaseRoles(expensiveEv, ["actor", "evaluator"]);
    expect(expFresh?.payload.kind).toBe("self_play_batch");
    expect((await ctx.request(`/api/v1/tasks/${expFresh!.lease_id}/fail`, {
      key: expensiveEv.key,
      body: { node_id: expensiveEv.nodeId, error: "free_node" },
    })).status).toBe(200);

    const cheapLease = await leaseRoles(cheapEv, ["evaluator"]);
    expect(cheapLease?.payload.kind).toBe("eval_budget_probe");

    // 3) Return probe, push created_at past EVAL_YIELD_MAX_WAIT_SEC (900s), and equalize eval_rate so EVAL_FAST_IDLE_RATIO (2x) is not triggered.
    expect((await ctx.request(`/api/v1/tasks/${cheapLease!.lease_id}/fail`, {
      key: cheapEv.key,
      body: { node_id: cheapEv.nodeId, error: "busy" },
    })).status).toBe(200);
    const agedIso = new Date(Date.now() - 950_000).toISOString();
    await db.prepare("UPDATE budget_probes SET created_at = ? WHERE run_id = ?").bind(agedIso, run.id).run();
    await db.prepare(
      `INSERT INTO eval_results (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, status, node_id, completed_at, created_at, eval_telemetry)
       VALUES (?, 101, ?, ?, ?, 'completed', ?, ?, ?, ?)`,
    ).bind(run.id, up!.id, up!.sha256, up!.size_bytes, cheapEv.nodeId, new Date().toISOString(), agedIso, JSON.stringify({ timings: { evals: 4000, run: 1 } })).run();
    await db.prepare(
      `INSERT INTO eval_results (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, status, node_id, completed_at, created_at, eval_telemetry)
       VALUES (?, 102, ?, ?, ?, 'completed', ?, ?, ?, ?)`,
    ).bind(run.id, up!.id, up!.sha256, up!.size_bytes, expensiveEv.nodeId, new Date().toISOString(), agedIso, JSON.stringify({ timings: { evals: 4000, run: 1 } })).run();

    const agedLease = await leaseRoles(expensiveEv, ["actor", "evaluator"]);
    expect(agedLease?.payload.kind).toBe("eval_budget_probe");
  });

  it("gates Gate 1 on causal replay-window turnover and rescales actor_rows on n_evals_fast without cancelling probes", async () => {
    const s = await setup({ milestone_interval: 16 });
    const { ctx, admin, run, learner } = s;
    const db = ctx.env.DB;
    await db
      .prepare(`UPDATE worker_nodes SET capabilities_json = json_set(capabilities_json, '$.client_version', 22) WHERE id = ?`)
      .bind(learner.nodeId)
      .run();
    const actor = await s.node("actor-fast", ["actor"], [], undefined, undefined, undefined, { client_version: 22 });
    const ev = await s.node("ev-fast", ["evaluator"], [], undefined, undefined, undefined, {
      client_version: 22,
      budget_probe: true,
    });
    await learnRound(ctx, learner);
    const up = await db
      .prepare("SELECT id, sha256, size_bytes FROM uploads WHERE run_id = ? AND kind = 'actor_model' AND status = 'committed' LIMIT 1")
      .bind(run.id)
      .first<{ id: string; sha256: string; size_bytes: number }>();

    // Set run to M=129, K=8, auto_scale_budget=1, K=2 for compact turnover test.
    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { min_client_version: 22 },
    });
    await db.prepare("UPDATE training_runs SET current_round = 100 WHERE id = ?").bind(run.id).run();
    const initPatch = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: {
        config_overrides: { n_evals_full: 129, max_considered_actions: 8 },
        auto_scale_budget: true,
        auto_budget_consecutive_k: 2,
      },
    });
    expect(initPatch.status).toBe(200);

    // Seed actor speed + a pending probe; verify n_evals_fast 1 -> 4 rescales actor_rows by 132/141
    // WITHOUT cancelling the pending probe, and that leased probe carries config_overrides in task_leases.
    await db
      .prepare(
        `INSERT INTO node_run_speeds (run_id, node_id, actor_seconds, actor_play_seconds, actor_evals, actor_rows)
         VALUES (?, ?, 100, 90, 1320000, 10000)`,
      )
      .bind(run.id, actor.nodeId)
      .run();
    await db
      .prepare(
        `INSERT INTO budget_probes (run_id, epoch, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
         VALUES (?, 0, 116, ?, ?, ?, 129, 193, 64, ?)`,
      )
      .bind(run.id, up!.id, up!.sha256, up!.size_bytes, new Date().toISOString())
      .run();

    const fastPatch = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { config_overrides: { n_evals_fast: 4 } },
    });
    expect(fastPatch.status).toBe(200);

    const speedAfterFast = await db
      .prepare("SELECT actor_rows FROM node_run_speeds WHERE run_id = ? AND node_id = ?")
      .bind(run.id, actor.nodeId)
      .first<{ actor_rows: number }>();
    expect(speedAfterFast?.actor_rows).toBeCloseTo(10000 * (132 / 141), 3);

    const probeAfterFast = await db
      .prepare("SELECT status FROM budget_probes WHERE run_id = ? AND milestone = 116")
      .bind(run.id)
      .first<{ status: string }>();
    expect(probeAfterFast?.status).toBe("pending");

    const probeLease = await lease(ctx, ev, "evaluator");
    expect(probeLease?.payload.kind).toBe("eval_budget_probe");
    expect(probeLease?.payload.config_overrides).toMatchObject({
      n_evals_full: 129,
      n_evals_fast: 4,
      max_considered_actions: 8,
    });
    const storedLease = await db
      .prepare("SELECT payload_json FROM task_leases WHERE id = ?")
      .bind(probeLease!.lease_id)
      .first<{ payload_json: string }>();
    expect(JSON.parse(storedLease!.payload_json).config_overrides).toMatchObject({
      n_evals_full: 129,
      n_evals_fast: 4,
      max_considered_actions: 8,
    });
    // Cancel probe & lease so we can test Gate 1 turnover cleanly.
    await db.prepare("UPDATE task_leases SET status = 'cancelled' WHERE id = ?").bind(probeLease!.lease_id).run();
    await db.prepare("UPDATE budget_probes SET status = 'failed', reason = 'test_cleanup' WHERE run_id = ?").bind(run.id).run();

    // Seed round_metrics with replay_window = 100000 after budget_changed_round = 100.
    // r116 has 40k cumulative rows (< 100k), r132 has 80k (< 100k), r148 has 120k (>= 100k), r164 has 160k (>= 100k).
    const rwTelemetry = JSON.stringify({ learning: { replay_window: 100000 } });
    for (const [r, added] of [
      [116, 40000],
      [132, 40000],
      [148, 40000],
      [164, 40000],
    ]) {
      await db
        .prepare(
          `INSERT INTO round_metrics (
             run_id, round, evals_added, total_evals, games_added, rows_added,
             flops_added, total_flops, loss_total, loss_policy, loss_value, wall_sec,
             shards_ingested, created_at, telemetry_json
           )
           VALUES (?, ?, 100000, 100000, 100, ?, 1e12, 1e12, 1.0, 0.5, 0.5, 10.0, 1, ?, ?)`,
        )
        .bind(run.id, r, added, new Date().toISOString(), rwTelemetry)
        .run();
    }
    const satMatches = [
      {
        kind: "internal" as const,
        anchor: "r100",
        our_budget: 129,
        anchor_budget: 129,
        rule: "standard",
        opponent_milestone: 100,
        games: 160,
        wins: 72,
        draws: 0,
        losses: 88,
        score: 0.45,
      },
    ];
    const satMatchesJson = JSON.stringify(satMatches);
    const runRow = (await db.prepare("SELECT * FROM training_runs WHERE id = ?").bind(run.id).first()) as any;
    const nowIso = new Date().toISOString();

    // Completed r116 and r132 are both saturated, but eraRows (80k) < replay_window (100k) -> blocked!
    await db
      .prepare(
        `INSERT INTO eval_results (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, status, matches_json, completed_at, created_at)
         VALUES (?, 116, ?, ?, ?, 'completed', ?, ?, ?)`,
      )
      .bind(run.id, up!.id, up!.sha256, up!.size_bytes, satMatchesJson, nowIso, nowIso)
      .run();
    expect(
      await maybeBudgetProbeStatement(db, runRow, 132, up!.id, up!.sha256, up!.size_bytes, satMatches, nowIso),
    ).toBeNull();

    // Mark r132 completed; r148 reaches 120k >= 100k, but only 1 post-turnover milestone so far (< K=2) -> blocked!
    await db
      .prepare(
        `INSERT INTO eval_results (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, status, matches_json, completed_at, created_at)
         VALUES (?, 132, ?, ?, ?, 'completed', ?, ?, ?)`,
      )
      .bind(run.id, up!.id, up!.sha256, up!.size_bytes, satMatchesJson, nowIso, nowIso)
      .run();
    expect(
      await maybeBudgetProbeStatement(db, runRow, 148, up!.id, up!.sha256, up!.size_bytes, satMatches, nowIso),
    ).toBeNull();

    // Mark r148 completed; r164 is the 2nd post-turnover saturated milestone -> enqueues probe!
    await db
      .prepare(
        `INSERT INTO eval_results (run_id, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, status, matches_json, completed_at, created_at)
         VALUES (?, 148, ?, ?, ?, 'completed', ?, ?, ?)`,
      )
      .bind(run.id, up!.id, up!.sha256, up!.size_bytes, satMatchesJson, nowIso, nowIso)
      .run();
    const stmt = await maybeBudgetProbeStatement(db, runRow, 164, up!.id, up!.sha256, up!.size_bytes, satMatches, nowIso);
    expect(stmt).not.toBeNull();
  });
});
