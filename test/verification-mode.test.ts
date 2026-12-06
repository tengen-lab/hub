import { describe, expect, it } from "vitest";
import { upload, type TestNode } from "./helpers";
import { complete, lease, learnReport, learnRound, playShard, prepareRound, setup, verdict, type Ctx } from "./training";

const V14 = { client_version: 14 };
const AUDITOR = { client_version: 14, python_available: true };

async function approvedContributor(ctx: Ctx, adminCookie: string, email: string, canEvaluate = false) {
  const u = await ctx.signupAndLogin(email);
  await ctx.request(`/api/v1/admin/users/${u.user.id}/approve`, {
    cookie: adminCookie,
    body: { approval_status: "approved", can_evaluate: canEvaluate },
  });
  const keyRes = await ctx.request("/api/v1/account/keys", { cookie: u.cookie, body: { name: "worker" } });
  const { key } = (await keyRes.json()) as { key: string };
  return { user: u, key };
}

function go9EvalReport(milestone: number) {
  return {
    milestone,
    game: "go9",
    games_played: 2,
    wins: 1,
    draws: 0,
    losses: 1,
    win_rate: 0.5,
    elo_estimate: 1500,
    katago_rows: [{ opponent: "KataGo", games: 2, wins: 1, draws: 0, losses: 1, score: 0.5 }],
    internal_rows: [],
    sample_games: [],
    games: [
      { game_id: "g1", opponent: "KataGo", rule: "standard", result: "win", tengen_color: "black", moves: [0, 1] },
      { game_id: "g2", opponent: "KataGo", rule: "standard", result: "loss", tengen_color: "white", moves: [0, 1] },
    ],
  };
}

describe("verification_mode setting", () => {
  it("validates settings patches and releases pending_audit locks according to mode", async () => {
    const s = await setup({ milestone_interval: 100 });
    const { ctx, admin } = s;
    const learner = await s.node("learner", ["learner"], [], undefined, undefined, undefined, V14);
    const adminActor = await s.node("admin-actor", ["actor"], [], undefined, undefined, undefined, V14);
    const auditor = await s.node("auditor", ["evaluator"], [], undefined, undefined, undefined, AUDITOR);
    const ext = await approvedContributor(ctx, admin.cookie, "ext1@tengen.local");
    const extActor = await s.node("ext-actor", ["actor"], [], ext.key, undefined, undefined, V14);

    const bad = await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "bogus" },
    });
    expect(bad.status).toBe(400);

    await learnRound(ctx, learner);
    await playShard(ctx, adminActor);
    const l = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, l);
    expect((await complete(ctx, learner, l.lease_id, learnReport(l))).status).toBe(200);
    const [adminShard] = l.payload.shards;
    const before = await ctx.env.DB.prepare("SELECT object_key, audit_status FROM selfplay_shards WHERE id = ?")
      .bind(adminShard.shard_id)
      .first<{ object_key: string; audit_status: string | null }>();
    expect(before?.audit_status).toBe("pending");
    expect(await ctx.env.DB.prepare("SELECT protection FROM storage_files WHERE id = ?").bind(before!.object_key).first("protection")).toBe("pending_audit");

    // Seed a hypothetical pending external shard to confirm 'external' only clears admin pending audits.
    await playShard(ctx, extActor);
    const extShardRow = await ctx.env.DB.prepare("SELECT id FROM selfplay_shards WHERE user_id = ?").bind(ext.user.user.id).first<{ id: string }>();
    await ctx.env.DB.prepare("UPDATE selfplay_shards SET status = 'consumed', consumed_in_round = 2, audit_status = 'pending' WHERE id = ?")
      .bind(extShardRow!.id)
      .run();

    const setExternal = await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "external" },
    });
    expect(setExternal.status).toBe(200);
    expect((await setExternal.json()) as any).toMatchObject({ verification_mode: "external" });
    expect(await ctx.env.DB.prepare("SELECT audit_status FROM selfplay_shards WHERE id = ?").bind(adminShard.shard_id).first("audit_status")).toBeNull();
    expect(await ctx.env.DB.prepare("SELECT protection FROM storage_files WHERE id = ?").bind(before!.object_key).first("protection")).not.toBe("pending_audit");
    expect(await ctx.env.DB.prepare("SELECT audit_status FROM selfplay_shards WHERE id = ?").bind(extShardRow!.id).first("audit_status")).toBe("pending");

    const setOff = await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "off" },
    });
    expect(setOff.status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT audit_status FROM selfplay_shards WHERE id = ?").bind(extShardRow!.id).first("audit_status")).toBeNull();
    expect(await lease(ctx, auditor, "evaluator")).toBeNull();
  });

  it("handles mode switches mid-flight for learn_round, verify_shards and verify_eval without stranding locks", async () => {
    const s = await setup({ milestone_interval: 1 });
    const { ctx, admin, run } = s;
    const learner = await s.node("learner", ["learner"], ["katago"], undefined, true, true, V14);
    const adminActor = await s.node("admin-actor", ["actor"], [], undefined, undefined, undefined, V14);
    const auditor = await s.node("auditor", ["evaluator"], ["katago"], undefined, true, true, AUDITOR);

    await learnRound(ctx, learner);
    // 1. Admin evaluation completes in 'all' mode -> awaiting_verification; switch to 'off' with spot_check_prob=1 before verify_eval completes -> no attempt=2 spawned.
    const ev1 = (await lease(ctx, auditor, "evaluator"))!;
    await upload(ctx, auditor, ev1.lease_id, "report", JSON.stringify(go9EvalReport(1)));
    expect((await complete(ctx, auditor, ev1.lease_id, { kind: "eval_done", milestone: 1, wall_sec: 2 })).status).toBe(200);
    const ver1 = (await lease(ctx, learner, "learner"))!;
    expect(ver1.payload.kind).toBe("verify_eval");

    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "off" },
    });
    // Concurrent single-field PATCH must NOT clobber verification_mode back to 'all'.
    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { spot_check_prob: 1 },
    });
    expect(await (await ctx.request("/api/v1/admin/state", { cookie: admin.cookie })).json()).toMatchObject({
      settings: { verification_mode: "off", spot_check_prob: 1 },
    });
    expect((await complete(ctx, learner, ver1.lease_id, {
      kind: "verify_eval_done", outcome: "accepted", reason_code: null, log_e: null, milestone: 1, reason: null, wall_sec: 1,
    })).status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM eval_results WHERE run_id = ? AND milestone = 1").bind(run.id).first("n")).toBe(1);

    // 2. Lease learn_round in 'all' mode (offered carries audit='deferred'), switch to 'off' mid-round -> settles as 'passed' with no stranded pending_audit.
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { verification_mode: "all" } });
    await playShard(ctx, adminActor);
    const learn2 = (await lease(ctx, learner, "learner"))!;
    expect(learn2.payload.shards[0].audit).toBe("deferred");
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { verification_mode: "off" } });
    await prepareRound(ctx, learner, learn2);
    expect((await complete(ctx, learner, learn2.lease_id, learnReport(learn2))).status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT audit_status FROM selfplay_shards WHERE id = ?").bind(learn2.payload.shards[0].shard_id).first("audit_status"))
      .toBe("passed");

    // 3. In-flight verify_shards lease is preserved when switching mode, so quarantine & evidence stay consistent.
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { verification_mode: "all" } });
    await playShard(ctx, adminActor);
    const learn3 = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, learn3);
    expect((await complete(ctx, learner, learn3.lease_id, learnReport(learn3))).status).toBe(200);
    // Clear milestone evals so auditor leases verify_shards directly.
    await ctx.env.DB.prepare("UPDATE eval_results SET status = 'completed' WHERE run_id = ?").bind(run.id).run();
    const auditLease = (await lease(ctx, auditor, "evaluator"))!;
    expect(auditLease.payload.kind).toBe("verify_shards");
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { verification_mode: "external" } });
    const [sh3] = learn3.payload.shards;
    expect(await ctx.env.DB.prepare("SELECT audit_status FROM selfplay_shards WHERE id = ?").bind(sh3.shard_id).first("audit_status")).toBe("pending");
    const doneAudit = await complete(ctx, auditor, auditLease.lease_id, {
      kind: "verify_shards_done",
      epoch: 0,
      wall_sec: 1,
      shard_verdicts: [verdict(sh3.shard_id, { outcome: "rejected", reason_code: "violation", reason: "illegal move", log_e: null })],
    });
    expect(doneAudit.status).toBe(200);
    expect(await doneAudit.json()).toMatchObject({ quarantined_shards: [sh3.shard_id] });
    expect(await ctx.env.DB.prepare("SELECT status, audit_status FROM selfplay_shards WHERE id = ?").bind(sh3.shard_id).first())
      .toEqual({ status: "quarantined", audit_status: "rejected" });
  });

  it("exempts admin shards and evaluations in 'external' mode while still verifying external contributors", async () => {
    const s = await setup({ milestone_interval: 1, max_model_lag_rounds: 8 });
    const { ctx, admin, run } = s;
    const learner = await s.node("learner", ["learner"], ["katago"], undefined, true, true, V14);
    const adminActor = await s.node("admin-actor", ["actor"], [], undefined, undefined, undefined, V14);
    const adminEval = await s.node("admin-eval", ["evaluator"], ["katago"], undefined, true, true, AUDITOR);
    const ext = await approvedContributor(ctx, admin.cookie, "ext2@tengen.local", true);
    const extActor = await s.node("ext-actor", ["actor"], [], ext.key, undefined, undefined, V14);
    const extEval = await s.node("ext-eval", ["evaluator"], ["katago"], ext.key, true, true, AUDITOR);

    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "external", spot_check_prob: 1 },
    });

    // Round 1 bootstrap -> milestone 1 evaluated by adminEval: should settle directly to 'completed' with no verify_eval or spot-check repeat.
    await learnRound(ctx, learner);
    const ev1 = (await lease(ctx, adminEval, "evaluator"))!;
    expect(ev1.payload.kind).toBe("eval_milestone");
    expect(ev1.payload.milestone).toBe(1);
    await upload(ctx, adminEval, ev1.lease_id, "report", JSON.stringify(go9EvalReport(1)));
    expect((await complete(ctx, adminEval, ev1.lease_id, { kind: "eval_done", milestone: 1, wall_sec: 2 })).status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT status, games_played FROM eval_results WHERE run_id = ? AND milestone = 1").bind(run.id).first())
      .toEqual({ status: "completed", games_played: 2 });
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM eval_results WHERE run_id = ? AND milestone = 1").bind(run.id).first("n")).toBe(1);
    expect(await lease(ctx, learner, "learner")).toBeNull();

    // Round 2: mix one admin shard and one external contributor shard.
    await playShard(ctx, adminActor);
    await playShard(ctx, extActor);
    const learn2 = (await lease(ctx, learner, "learner"))!;
    const adminOffered = learn2.payload.shards.find((sh: any) => sh.node_id === adminActor.nodeId)!;
    const extOffered = learn2.payload.shards.find((sh: any) => sh.node_id === extActor.nodeId)!;
    expect(adminOffered.audit).toBe("deferred");
    expect(extOffered.audit).toBeUndefined();

    await prepareRound(ctx, learner, learn2);
    expect((await complete(ctx, learner, learn2.lease_id, {
      kind: "learn_done",
      session_id: learn2.sessionId,
      evals_added: 200,
      games_added: 2,
      rows_added: 1024,
      samples_trained: 1024,
      wall_sec: 2,
      shard_verdicts: [
        verdict(adminOffered.shard_id, { log_e: null }),
        verdict(extOffered.shard_id, { log_e: 0.25 }),
      ],
    })).status).toBe(200);

    expect(await ctx.env.DB.prepare("SELECT status, audit_status FROM selfplay_shards WHERE id = ?").bind(adminOffered.shard_id).first())
      .toEqual({ status: "consumed", audit_status: "passed" });
    expect(await ctx.env.DB.prepare("SELECT status, audit_status, log_e FROM selfplay_shards WHERE id = ?").bind(extOffered.shard_id).first())
      .toEqual({ status: "consumed", audit_status: "passed", log_e: 0.25 });

    // Milestone 2 evaluated by external contributor: MUST enter awaiting_verification and dispatch verify_eval!
    const ev2 = (await lease(ctx, extEval, "evaluator"))!;
    expect(ev2.payload.kind).toBe("eval_milestone");
    expect(ev2.payload.milestone).toBe(2);
    await upload(ctx, extEval, ev2.lease_id, "report", JSON.stringify(go9EvalReport(2)));
    expect((await complete(ctx, extEval, ev2.lease_id, { kind: "eval_done", milestone: 2, wall_sec: 2 })).status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT status FROM eval_results WHERE run_id = ? AND milestone = 2").bind(run.id).first("status"))
      .toBe("awaiting_verification");
    const ver2 = (await lease(ctx, learner, "learner"))!;
    expect(ver2.payload.kind).toBe("verify_eval");
    expect(ver2.payload.milestone).toBe(2);
  });

  it("exempts external contributor shards and evaluations when verification_mode is 'off'", async () => {
    const s = await setup({ milestone_interval: 1 });
    const { ctx, admin, run } = s;
    const learner = await s.node("learner", ["learner"], ["katago"], undefined, true, true, V14);
    const ext = await approvedContributor(ctx, admin.cookie, "ext3@tengen.local", true);
    const extActor = await s.node("ext-actor", ["actor"], [], ext.key, undefined, undefined, V14);
    const extEval = await s.node("ext-eval", ["evaluator"], ["katago"], ext.key, true, true, AUDITOR);

    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { verification_mode: "off", spot_check_prob: 1 },
    });

    await learnRound(ctx, learner);
    const ev1 = (await lease(ctx, extEval, "evaluator"))!;
    await upload(ctx, extEval, ev1.lease_id, "report", JSON.stringify(go9EvalReport(1)));
    expect((await complete(ctx, extEval, ev1.lease_id, { kind: "eval_done", milestone: 1, wall_sec: 2 })).status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT status FROM eval_results WHERE run_id = ? AND milestone = 1").bind(run.id).first("status"))
      .toBe("completed");

    await playShard(ctx, extActor);
    const learn2 = (await lease(ctx, learner, "learner"))!;
    expect(learn2.payload.shards[0].audit).toBe("deferred");
    await prepareRound(ctx, learner, learn2);
    expect((await complete(ctx, learner, learn2.lease_id, learnReport(learn2))).status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT status, audit_status FROM selfplay_shards WHERE id = ?").bind(learn2.payload.shards[0].shard_id).first())
      .toEqual({ status: "consumed", audit_status: "passed" });
    expect(await lease(ctx, extEval, "evaluator")).toMatchObject({ payload: { kind: "eval_milestone", milestone: 2 } });
  });
});
