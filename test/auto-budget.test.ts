import { describe, expect, it } from "vitest";
import {
  budgetRowsScaleFactor,
  checkLongitudinalSaturation,
  defaultProbePairs,
  effectiveEvalsFull,
  GUMBEL_SH_GRID_K16,
  nextBudgetOnGrid,
  shouldPromoteHorizontal,
  summarizeInternalMilestone,
  wilsonOneSidedLcb95,
} from "../src/auto-budget";
import { complete, learnRound, lease, setup } from "./training";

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
    expect(budgetRowsScaleFactor(32, 65)).toBeCloseTo(35 / 68, 9);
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
