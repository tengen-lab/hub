import { describe, expect, it, vi } from "vitest";
import { issueBlobUpload } from "../src/storage";
import { checkUploads, type LeaseRef, sweepArtifacts } from "../src/uploads";
import { putBlob, requestUpload, sha256, upload } from "./helpers";
import { complete, learnRound, lease, playShard, prepareRound, setup, verdict, type Ctx, type Lease } from "./training";

const day = 86400_000;
const state = (ctx: Ctx, id: string) => ctx.env.DB.prepare("SELECT * FROM training_runs WHERE id = ?").bind(id).first<any>();
const remaining = async (ctx: Ctx, kind: string) => (await ctx.env.DB.prepare(
  "SELECT round FROM uploads WHERE kind = ? AND status = 'committed' ORDER BY round",
).bind(kind).all<{ round: number }>()).results.map((r) => r.round);
function learned(l: Lease) {
  return { kind: "learn_done", samples_trained: l.payload.shards.length ? 120 : 0, session_id: l.sessionId, shard_verdicts: l.payload.shards.map((s: any) => verdict(s.shard_id)),
    evals_added: 60, games_added: 2, rows_added: l.payload.shards.length ? 30 : 0, flops_added: 100 };
}

describe("resident learning and artifact retention", () => {
  it("requests one resume at twenty minutes and retires timed saves by the same rules as milestones", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 4 });
    await learnRound(ctx, learner);
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
      const age = (round: number, ms: number) => {
        const at = new Date(now - ms).toISOString();
        return ctx.env.DB.batch([
          ctx.env.DB.prepare("UPDATE round_metrics SET created_at=? WHERE run_id=? AND round=?").bind(at, run.id, round),
          ctx.env.DB.prepare("UPDATE training_runs SET resume_requested_at=? WHERE id=?").bind(at, run.id),
        ]);
      };
      for (const [round, previous, ageMs, due] of [
        [2, 1, 1_199_999, false], [3, 1, 1_200_000, true], [4, 3, 1_200_000, true],
        [5, 4, 1_200_000, true], [6, 5, 1_200_000, true],
      ] as const) {
        await age(previous, ageMs);
        await playShard(ctx, actor);
        const job = await learnRound(ctx, learner);
        expect(job.payload).toMatchObject({ target_round: round, upload_resume: due, is_milestone: round === 4 });
      }
      expect(await remaining(ctx, "resume")).toEqual([1, 3, 4, 5, 6]);
      const old = (await ctx.env.DB.prepare("SELECT id,retired_at FROM uploads WHERE run_id=? AND kind='resume' AND round=3")
        .bind(run.id).first<{id:string; retired_at:string}>())!;
      const cutoff = Date.parse(old.retired_at) + 2 * 3_600_000;
      await sweepArtifacts(ctx.env, cutoff - 1);
      expect(await ctx.env.ARTIFACT_BUCKET.head(old.id)).toBeTruthy();
      await sweepArtifacts(ctx.env, cutoff + 1);
      expect(await ctx.env.ARTIFACT_BUCKET.head(old.id)).toBeNull();
      expect(await remaining(ctx, "resume")).toEqual([4, 5, 6]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("times a replayed round from the restored checkpoint and resets the interval after saving", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 32 });
    await learnRound(ctx, learner);
    await playShard(ctx, actor);
    expect((await learnRound(ctx, learner)).payload.upload_resume).toBe(false);
    await ctx.env.DB.prepare("UPDATE round_metrics SET created_at=? WHERE run_id=? AND round=1")
      .bind(new Date(Date.now() - 21 * 60_000).toISOString(), run.id).run();
    learner.sessions = [];
    const replay = await learnRound(ctx, learner);
    expect(replay.payload).toMatchObject({ run: { epoch: 1 }, target_round: 2, upload_resume: true, resume_download: { filename: "round_1_resume.pt" } });
    await playShard(ctx, actor);
    expect((await learnRound(ctx, learner)).payload).toMatchObject({ target_round: 3, upload_resume: false });
  });

  it("trains 40 rounds locally and prunes the actual R2 objects at each retention boundary", async () => {
    const { ctx, run, node, learner, actor, admin } = await setup({ target_rounds: 40, milestone_interval: 3, max_model_lag_rounds: 2 });
    const evaluator = await node("katago", ["evaluator"], ["katago"]);
    const archives = [], milestones = [];
    let previous: string | null = null;
    await ctx.request("/api/v1/admin/settings", { method: "PATCH", cookie: admin.cookie, body: { spot_check_prob: 0 } });
    for (let round = 1; round <= 40; round++) {
      if (round > 1) await playShard(ctx, actor);
      const l = (await lease(ctx, learner, "learner"))!;
      expect(l.payload).toMatchObject({ target_round: round, session_id: previous, resume_download: null, run: { epoch: 0 } });
      if (l.payload.upload_resume) archives.push(round);
      else expect((await requestUpload(ctx, learner, l.lease_id, "resume", "unneeded")).status).toBe(400);
      await prepareRound(ctx, learner, l);
      expect((await complete(ctx, learner, l.lease_id, learned(l))).status).toBe(200);
      previous = l.sessionId!;
      if (!l.payload.is_milestone) continue;
      milestones.push(round);
      const ev = (await lease(ctx, evaluator, "evaluator"))!;
      expect(ev.payload.checkpoint_download.sha256).toBe(await sha256(`actor_model_${round}`));
      expect(ev.payload).not.toHaveProperty("meta_download");
      const wins = ({ 3: 9, 9: 8, 15: 7 } as Record<number, number>)[round] ?? 3;
      const json = { game: "go9", milestone: round, elo_estimate: null, wins, draws: 0, losses: 10 - wins, win_rate: wins / 10,
        games_played: 10, opponent: "KataGo", games: Array.from({ length: 10 }, (_, i) => ({ moves: [1], result: i < wins ? "win" : "loss" })), sample_games: [] };
      await upload(ctx, evaluator, ev.lease_id, "report", JSON.stringify(json));
      expect((await complete(ctx, evaluator, ev.lease_id, { kind: "eval_done", milestone: round, wall_sec: 1 })).status).toBe(200);
      const verify = (await lease(ctx, learner, "learner"))!;
      expect(verify.payload.checkpoint_download.sha256).toBe(ev.payload.checkpoint_download.sha256);
      expect((await complete(ctx, learner, verify.lease_id, { kind: "verify_eval_done", milestone: round, outcome: "accepted", log_e: null, reason: null, wall_sec: 1 })).status).toBe(200);
    }
    expect(archives).toEqual([1, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 40]);
    expect(milestones).toHaveLength(14);
    expect((await ctx.env.ARTIFACT_BUCKET.list()).objects).toHaveLength(40 + 15 + 39 + 14);
    expect(await sweepArtifacts(ctx.env, Date.now() + 3600_000)).toBe(0);
    await sweepArtifacts(ctx.env, Date.now() + 3 * 3600_000);
    expect(await remaining(ctx, "resume")).toEqual([36, 39, 40]);
    expect(await remaining(ctx, "actor_model")).toEqual([...new Set([...milestones, 37, 38])].sort((a, b) => a - b));
    expect((await remaining(ctx, "shard")).length).toBe(39);
    await sweepArtifacts(ctx.env, Date.now() + 4 * day);
    expect(await remaining(ctx, "shard")).toEqual([]);
    await sweepArtifacts(ctx.env, Date.now() + 31 * day);
    expect(await remaining(ctx, "actor_model")).toEqual([3, 9, 15, 24, 37, 38, 39, 40]);
    expect(await remaining(ctx, "report")).toEqual(milestones);
    expect((await ctx.env.ARTIFACT_BUCKET.list()).objects).toHaveLength(25);
    const d = await (await ctx.request(`/api/v1/runs/${run.id}`)).json() as any;
    expect(d.evals).toHaveLength(14);
    expect(d.evals.find((e: any) => e.milestone === 6)).toMatchObject({ checkpoint_key: null, win_rate: 0.3 });
    expect(d.evals.every((e: any) => e.matches.length && e.status === "completed")).toBe(true);
  }, 30_000);

  it.each(["offline", "quarantined", "lost"])("recovers from an %s checkpoint holder without duplicating credit or affecting the milestone", async (mode) => {
    const { ctx, run, node, learner, actor, admin } = await setup({ milestone_interval: 3, max_model_lag_rounds: 1 });
    const peer = await node("other-learner", ["learner"]);
    await learnRound(ctx, learner);
    for (let round = 2; round <= 3; round++) { await playShard(ctx, actor); await learnRound(ctx, learner); }
    const durable = await state(ctx, run.id);
    const milestone = await ctx.env.DB.prepare("SELECT * FROM eval_results").first();
    for (let round = 4; round <= 5; round++) {
      await playShard(ctx, actor);
      const l = (await lease(ctx, learner, "learner"))!;
      await prepareRound(ctx, learner, l);
      expect((await complete(ctx, learner, l.lease_id, learned(l))).status).toBe(200);
    }
    const credits = await ctx.env.DB.prepare("SELECT evals_contributed FROM worker_nodes WHERE id = ?").bind(actor.nodeId).first("evals_contributed");
    expect(await lease(ctx, peer, "learner")).toBeNull();
    const outstanding = (await lease(ctx, actor, "actor"))!;
    await upload(ctx, actor, outstanding.lease_id, "shard", "old epoch");
    await playShard(ctx, await node("other-actor", ["actor"]));
    const staleLearn = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, staleLearn);
    await sweepArtifacts(ctx.env, Date.now() + 8 * day);
    expect(await remaining(ctx, "shard")).toContain(3);
    expect(await remaining(ctx, "actor_model")).toContain(3);
    if (mode === "offline") {
      await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id=NULL,last_seen_at = ? WHERE id = ?")
        .bind(new Date(Date.now() - 9 * 60_000).toISOString(), learner.nodeId).run();
      expect(await lease(ctx, peer, "learner")).toBeNull();
      await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id=NULL,last_seen_at = ? WHERE id = ?")
        .bind(new Date(Date.now() - 11 * 60_000).toISOString(), learner.nodeId).run();
    } else if (mode === "quarantined") {
      await ctx.request(`/api/v1/admin/nodes/${learner.nodeId}/quarantine`, { cookie: admin.cookie, body: { quarantined: true } });
    } else {
      await ctx.request(`/api/v1/tasks/${staleLearn.lease_id}/fail`, { key: learner.key,
        body: { node_id: learner.nodeId, error: "learning session interrupted" } });
      learner.sessions = [];
      await lease(ctx, learner, "learner"); // This worker may claim the recovered checkpoint.
    }
    const leases = await Promise.all([lease(ctx, peer, "learner"), lease(ctx, peer, "learner")]);
    const restored = await state(ctx, run.id);
    expect(restored).toMatchObject({ current_round: 3, epoch: 1, latest_actor_model_key: durable.latest_actor_model_key,
      latest_resume_sha256: durable.latest_resume_sha256, total_evals: durable.total_evals, total_games: durable.total_games,
      total_rows: durable.total_rows, total_flops: durable.total_flops });
    expect(await ctx.env.DB.prepare("SELECT * FROM eval_results").first()).toEqual(milestone);
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM round_metrics").first("n")).toBe(3);
    expect(await ctx.env.DB.prepare("SELECT body FROM run_notices WHERE kind='restart'").all()).toMatchObject({
      results: [{ body: "学习进程中断。训练回退 2 轮，从第 3 轮继续。" }],
    });
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='system.run.rollback'").first("n")).toBe(1);
    expect((await complete(ctx, learner, staleLearn.lease_id, learned(staleLearn))).status).toBe(409);
    const late = await complete(ctx, actor, outstanding.lease_id, { kind: "self_play_done", rows_count: 1024, epoch: 0, model_rounds: [5] });
    expect(late.status).toBe(200);
    expect((await late.json() as any).quarantined_shards).toHaveLength(1);
    expect(await ctx.env.DB.prepare("SELECT verification_reason FROM worker_nodes WHERE id = ?").bind(actor.nodeId).first("verification_reason")).toBeNull();
    if (mode === "lost") return;
    expect(leases.filter(Boolean)).toHaveLength(1);
    const restart = leases.find((l) => l)!;
    expect(restart.payload).toMatchObject({ run: { epoch: 1 }, target_round: 4, resume_download: { sha256: durable.latest_resume_sha256 },
      verify_models: [{ round: 3 }], shards: [{ model_round: 3, producer_epoch: 0 }] });
    expect(await ctx.env.DB.prepare("SELECT epoch, producer_epoch FROM selfplay_shards WHERE id=?")
      .bind(restart.payload.shards[0].shard_id).first()).toEqual({ epoch: 1, producer_epoch: 0 });
    await prepareRound(ctx, peer, restart);
    expect((await complete(ctx, peer, restart.lease_id, learned(restart))).status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT evals_contributed FROM worker_nodes WHERE id = ?").bind(actor.nodeId).first("evals_contributed")).toBe(credits);
    const active = await state(ctx, run.id);
    expect(active.current_round).toBe(4);
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM uploads WHERE kind='actor_model' AND round=4 AND invalidated=0 AND status='committed'").first("n")).toBe(1);
    const actorLease = (await lease(ctx, actor, "actor"))!;
    expect(actorLease.payload.run.epoch).toBe(1);
    expect(new URL(actorLease.payload.model_download.url).pathname).toContain(active.latest_actor_model_key);
    await upload(ctx, actor, actorLease.lease_id, "shard", "new branch");
    expect((await complete(ctx, actor, actorLease.lease_id, { kind: "self_play_done", rows_count: 1024, epoch: 1, model_rounds: [4] })).status).toBe(200);
    const next = (await lease(ctx, peer, "learner"))!;
    expect(next.payload.shards).toMatchObject([{ producer_epoch: 1, model_round: 4 }]);
  });

  it("reuses digest-specific keys, bills each grant and rejects a fifth distinct version atomically", async () => {
    const { ctx, learner } = await setup();
    const l = (await lease(ctx, learner, "learner"))!;
    const ask = async (v: string) => {
      const response = await requestUpload(ctx, learner, l.lease_id, "actor_model", v);
      return { code: response.status, grant: await response.json() as any };
    };
    const a = await ask("alpha");
    expect((await putBlob(ctx, a.grant, "alpha")).status).toBe(200);
    const b = await ask("beta");
    expect(new URL(a.grant.url).pathname).not.toBe(new URL(b.grant.url).pathname);
    const again = await ask("alpha");
    expect(new URL(again.grant.url).pathname).toBe(new URL(a.grant.url).pathname);
    expect((await putBlob(ctx, again.grant, "alpha")).status).toBe(412);
    for (const v of ["gamma", "delta"]) expect((await ask(v)).code).toBe(201);
    expect(await ask("epsilon")).toEqual({ code: 429, grant: { error: "too_many_upload_versions" } });
    expect(await ctx.env.DB.prepare("SELECT SUM(size_bytes*json_array_length(grant_times)) AS n FROM uploads").first("n")).toBe(24);
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM uploads").first("n")).toBe(4);
    expect(await ctx.env.DB.prepare("SELECT sha256 FROM uploads WHERE status='issued'").first("sha256")).toBe(await sha256("delta"));
  });

  it("rolls back a stale checked registration, preserves both files and publishes only the latest", async () => {
    const { ctx, run, learner } = await setup();
    const l = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, l);
    const ref = (await ctx.env.DB.prepare("SELECT * FROM task_leases WHERE id=?").bind(l.lease_id).first<LeaseRef>())!;
    const checked = await checkUploads(ctx.env, ref, ["actor_model", "resume"]);
    if ("error" in checked) throw new Error("initial files missing");
    await upload(ctx, learner, l.lease_id, "actor_model", "replacement");
    await expect(ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE task_leases SET status='completed', completed_at=heartbeat_at WHERE id=?").bind(l.lease_id),
      checked.commit,
    ])).rejects.toThrow(/artifact_registration_changed/);
    expect(await ctx.env.DB.prepare("SELECT status FROM task_leases WHERE id=?").bind(l.lease_id).first("status")).toBe("leased");
    expect(await ctx.env.ARTIFACT_BUCKET.head(checked.files.get("actor_model")!.object_key)).toBeTruthy();
    expect(await sweepArtifacts(ctx.env, Date.now() + 2 * day)).toBe(0);
    const [completed] = await Promise.all([complete(ctx, learner, l.lease_id, learned(l)), sweepArtifacts(ctx.env, Date.now() + 2 * day)]);
    expect(completed.status).toBe(200);
    const lateGrant = await requestUpload(ctx, learner, l.lease_id, "actor_model", "third");
    expect(lateGrant.status).toBe(409);
    const replay = await complete(ctx, learner, l.lease_id, learned(l));
    expect(replay.status).toBe(200); expect(await replay.json()).toEqual({ ok:true, next:null });
    await sweepArtifacts(ctx.env, Date.now() + 2 * day);
    const r = await state(ctx, run.id);
    expect(r.latest_actor_model_sha256).toBe(await sha256("replacement"));
    expect(await (await ctx.env.ARTIFACT_BUCKET.get(r.latest_actor_model_key))!.text()).toBe("replacement");
    expect(await ctx.env.ARTIFACT_BUCKET.head(checked.files.get("actor_model")!.object_key)).toBeNull();
  });

  it("fences a concurrent old actor submission during rollback and accepts new-epoch work", async () => {
    const { ctx, run, learner, actor, node } = await setup({ milestone_interval: 16 });
    await learnRound(ctx, learner);
    await playShard(ctx, actor); await learnRound(ctx, learner);
    const actorJob = (await lease(ctx, actor, "actor"))!;
    await upload(ctx, actor, actorJob.lease_id, "shard", "old branch");
    const replacement = await node("replacement", ["learner"]);
    await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id=NULL,last_seen_at = '2000-01-01T00:00:00.000Z' WHERE id=?").bind(learner.nodeId).run();
    const [restart, submitted] = await Promise.all([lease(ctx, replacement, "learner"), complete(ctx, actor, actorJob.lease_id,
      { kind: "self_play_done", rows_count: 1024, epoch: 0, model_rounds: [2] })]);
    expect(submitted.status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT status, verdict,quarantine_reason FROM selfplay_shards WHERE id=?").bind(actorJob.lease_id).first())
      .toEqual({ status: "quarantined", verdict: "rejected",quarantine_reason:"权重已回退" });
    expect(restart!.payload.run.epoch).toBe(1);
    await prepareRound(ctx, replacement, restart!);
    expect((await complete(ctx, replacement, restart!.lease_id, learned(restart!))).status).toBe(200);
    expect((await state(ctx, run.id)).current_round).toBe(2);
  });

  it("honors a proven rule violation found while replaying a previously credited shard", async () => {
    const { ctx, learner, actor, node } = await setup({ milestone_interval: 16 });
    await learnRound(ctx, learner); await playShard(ctx, actor); await learnRound(ctx, learner);
    const peer = await node("recovery", ["learner"]);
    await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id=NULL,last_seen_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(learner.nodeId).run();
    const replay = (await lease(ctx, peer, "learner"))!;
    expect(replay.payload.shards[0].producer_epoch).toBe(0);
    expect(replay.payload.run.epoch).toBe(1);
    await prepareRound(ctx, peer, replay);
    expect((await complete(ctx, peer, replay.lease_id, { ...learned(replay), rows_added: 0, samples_trained: 0, shard_verdicts: [
      verdict(replay.payload.shards[0].shard_id, { outcome: "rejected", reason_code: "violation", reason: "终局后仍有着法",
        evals_verified: 0, games_verified: 0, log_e: 2 }),
    ] })).status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT status, evidence, evals_contributed FROM worker_nodes WHERE id=?").bind(actor.nodeId).first())
      .toEqual({ status: "quarantined", evidence: 0, evals_contributed: 60 });
  });

  it("binds the base64 checksum in both upload paths and rejects changed or missing relay headers", async () => {
    const { ctx, learner } = await setup();
    const l = (await lease(ctx, learner, "learner"))!;
    const grant = await (await requestUpload(ctx, learner, l.lease_id, "actor_model", "abc")).json() as any;
    const b64 = "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=";
    expect(grant.headers["x-amz-checksum-sha256"]).toBe(b64);
    const direct = await issueBlobUpload({ ...ctx.env, R2_ACCESS_KEY_ID: "test", R2_SECRET_ACCESS_KEY: "fixture",
      R2_S3_ENDPOINT: "https://example.invalid" }, "http://localhost", { key: "fixture", size: 3, sha256: await sha256("abc") });
    expect(direct.headers["x-amz-checksum-sha256"]).toBe(b64);
    expect(new URL(direct.url).searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;host;if-none-match;x-amz-checksum-sha256");
    for (const value of [null, "wrong"]) {
      const headers = { ...grant.headers };
      if (value) headers["x-amz-checksum-sha256"] = value; else delete headers["x-amz-checksum-sha256"];
      expect((await putBlob(ctx, { ...grant, headers }, "abc")).status).toBe(403);
    }
    expect((await putBlob(ctx, grant, "xyz")).status).toBe(400);
    expect((await putBlob(ctx, grant, "abc")).status).toBe(200);
  });

  it("supports async learn_round completion, dedups resume_requested_at, commits idempotently and retires old resumes", async () => {
    const { ctx, run, learner, actor, admin } = await setup({ milestone_interval: 32 });
    const commitResumeReq = (leaseId: string, node = learner) =>
      ctx.request(`/api/v1/tasks/${leaseId}/resume`, { key: node.key, body: { node_id: node.nodeId } });
    const asyncRound = async (withNext = false) => {
      const l = (await lease(ctx, learner, "learner"))!;
      l.sessionId = l.payload.session_id ?? crypto.randomUUID();
      learner.sessions = [{ run_id: run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
      await upload(ctx, learner, l.lease_id, "actor_model", `actor_model_${l.payload.target_round}`);
      const next = withNext ? { node_id: learner.nodeId, roles: ["learner"], games: [], live_sessions: learner.sessions } : null;
      const res = await ctx.request(`/api/v1/tasks/${l.lease_id}/complete`, {
        key: learner.key,
        body: { node_id: learner.nodeId, report: learned(l), next },
      });
      return { l, res };
    };

    // Round 1 (upload_resume = true): complete without uploading resume yet, with piggybacked next request.
    const r1 = await asyncRound(true);
    expect(r1.l.payload.upload_resume).toBe(true);
    expect(r1.res.status).toBe(200);
    const r1Body = (await r1.res.json()) as any;
    expect(r1Body.ok).toBe(true);
    expect(r1Body.next).toMatchObject({ lease: null, reason: "waiting_for_work" });
    expect(r1Body.next.retry_after_sec).toBeGreaterThanOrEqual(2);
    expect(r1Body.next.retry_after_sec).toBeLessThanOrEqual(8);

    // Receipt preserves upload_resume + epoch without any signed download URLs.
    const r1ReceiptRaw = await ctx.env.DB.prepare("SELECT payload_json FROM task_leases WHERE id=?")
      .bind(r1.l.lease_id).first<string>("payload_json");
    expect(r1ReceiptRaw).not.toMatch(/https?:|sig=|X-Amz-/i);
    expect(JSON.parse(r1ReceiptRaw!)).toMatchObject({ upload_resume: true, epoch: 0 });

    // Round advanced while latest_resume_round stayed 0 and resume_requested_at was stamped.
    const afterR1 = await state(ctx, run.id);
    expect(afterR1).toMatchObject({ current_round: 1, latest_resume_round: 0, latest_resume_key: null });
    expect(afterR1.resume_requested_at).toBeTruthy();

    // Round 2 should NOT re-trigger upload_resume even though latest_resume_round is still 0.
    await playShard(ctx, actor);
    const r2 = await asyncRound();
    expect(r2.l.payload).toMatchObject({ target_round: 2, upload_resume: false });
    expect(r2.res.status).toBe(200);
    expect((await requestUpload(ctx, learner, r2.l.lease_id, "resume", "nope")).status).toBe(409);
    expect((await commitResumeReq(r2.l.lease_id)).status).toBe(400);

    // Non-resume upload on completed round 1 lease is still rejected.
    expect((await requestUpload(ctx, learner, r1.l.lease_id, "actor_model", "late")).status).toBe(409);
    // Calling /resume before uploading returns 400 missing_artifact.
    expect((await commitResumeReq(r1.l.lease_id)).status).toBe(400);
    // Admin key is blocked by workerOnly.
    const adminKeyRes = await ctx.request("/api/v1/account/keys", { cookie: admin.cookie, body: { kind: "admin", name: "adm" } });
    const adminKey = ((await adminKeyRes.json()) as { key: string }).key;
    expect((await ctx.request(`/api/v1/tasks/${r1.l.lease_id}/resume`, { key: adminKey, body: { node_id: learner.nodeId } })).status).toBe(403);

    // Delayed upload + PUT + /resume succeeds for completed round 1 even while current_round is 2.
    await upload(ctx, learner, r1.l.lease_id, "resume", "async_resume_1");
    const [commitA, commitB] = await Promise.all([commitResumeReq(r1.l.lease_id), commitResumeReq(r1.l.lease_id)]);
    expect(commitA.status).toBe(200);
    expect(commitB.status).toBe(200);
    expect(await commitA.json()).toEqual({ ok: true, latest_resume_round: 1 });
    expect(await commitB.json()).toEqual({ ok: true, latest_resume_round: 1 });
    // Subsequent idempotent retry also returns 200; late /uploads is rejected with 409 stale_resume_round.
    const retry = await commitResumeReq(r1.l.lease_id);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ok: true, latest_resume_round: 1 });
    const afterCommit = await state(ctx, run.id);
    expect(afterCommit).toMatchObject({ current_round: 2, latest_resume_round: 1, latest_resume_sha256: await sha256("async_resume_1") });
    const lateUpload = await requestUpload(ctx, learner, r1.l.lease_id, "resume", "late_again");
    expect(lateUpload.status).toBe(409);
    expect(await lateUpload.json()).toEqual({ error: "stale_resume_round" });

    // Commit 3 more async resumes (4 total) and verify the 4th oldest resume gets retired_at set.
    for (const round of [3, 4, 5]) {
      await ctx.env.DB.prepare("UPDATE training_runs SET resume_requested_at=? WHERE id=?")
        .bind(new Date(Date.now() - 21 * 60_000).toISOString(), run.id).run();
      await playShard(ctx, actor);
      const step = await asyncRound();
      expect(step.l.payload).toMatchObject({ target_round: round, upload_resume: true });
      expect(step.res.status).toBe(200);
      await upload(ctx, learner, step.l.lease_id, "resume", `async_resume_${round}`);
      const committed = await commitResumeReq(step.l.lease_id);
      expect(committed.status).toBe(200);
      expect(await committed.json()).toEqual({ ok: true, latest_resume_round: round });
    }
    const retired = await ctx.env.DB.prepare("SELECT retired_at FROM uploads WHERE run_id=? AND kind='resume' AND round=1")
      .bind(run.id).first<{ retired_at: string | null }>();
    expect(retired?.retired_at).toBeTruthy();
    await sweepArtifacts(ctx.env, Date.parse(retired!.retired_at!) + 2 * 3_600_000 + 1);
    expect(await remaining(ctx, "resume")).toEqual([3, 4, 5]);
  });

  it("rejects delayed resume upload and commit after rollback or when a newer resume commits first", async () => {
    const { ctx, run, learner, actor, node } = await setup({ milestone_interval: 2 });
    const commitResumeReq = (leaseId: string) =>
      ctx.request(`/api/v1/tasks/${leaseId}/resume`, { key: learner.key, body: { node_id: learner.nodeId } });
    const asyncStep = async () => {
      const l = (await lease(ctx, learner, "learner"))!;
      l.sessionId = l.payload.session_id ?? crypto.randomUUID();
      learner.sessions = [{ run_id: run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
      await upload(ctx, learner, l.lease_id, "actor_model", `actor_model_${l.payload.target_round}`);
      expect((await complete(ctx, learner, l.lease_id, learned(l))).status).toBe(200);
      return l;
    };

    // Case 1: Higher round resume commits first -> older round's /uploads and /resume are both rejected with 409.
    const r1 = await asyncStep(); // round 1 (upload_resume = true), no resume uploaded yet
    await playShard(ctx, actor);
    const r2 = await asyncStep(); // round 2 (milestone, upload_resume = true)
    // Pre-upload round 2's resume to R2 (issued, not committed yet).
    await upload(ctx, learner, r2.lease_id, "resume", "resume_r2");
    await playShard(ctx, actor);
    await asyncStep(); // round 3 (upload_resume = false)
    await playShard(ctx, actor);
    const r4 = await asyncStep(); // round 4 (milestone, upload_resume = true)
    await upload(ctx, learner, r4.lease_id, "resume", "resume_r4");
    expect((await commitResumeReq(r4.lease_id)).status).toBe(200);
    expect((await state(ctx, run.id)).latest_resume_round).toBe(4);

    // Round 1 (never uploaded) gets 409 stale_resume_round on /uploads.
    const staleGrant = await requestUpload(ctx, learner, r1.lease_id, "resume", "resume_r1");
    expect(staleGrant.status).toBe(409);
    expect(await staleGrant.json()).toEqual({ error: "stale_resume_round" });
    // Round 2 (already uploaded to R2) gets 409 stale_resume_round on /resume and leaves no committed upload.
    const staleCommit = await commitResumeReq(r2.lease_id);
    expect(staleCommit.status).toBe(409);
    expect(await staleCommit.json()).toEqual({ error: "stale_resume_round" });
    expect(await ctx.env.DB.prepare("SELECT status FROM uploads WHERE lease_id=? AND kind='resume'")
      .bind(r2.lease_id).first("status")).toBe("issued");
    expect((await state(ctx, run.id)).latest_resume_round).toBe(4);

    // Case 2: Rollback bumps epoch -> old epoch's /uploads and /resume are both rejected with 409.
    await playShard(ctx, actor);
    await asyncStep(); // round 5
    await playShard(ctx, actor);
    const r6 = await asyncStep(); // round 6 (milestone, upload_resume = true)
    // Upload r6 resume to R2 before rollback happens.
    await upload(ctx, learner, r6.lease_id, "resume", "resume_r6_old_epoch");
    await playShard(ctx, actor);
    await asyncStep(); // round 7
    await playShard(ctx, actor);
    const r8 = await asyncStep(); // round 8 (milestone, upload_resume = true), NOT uploaded before rollback

    // Trigger rollback via another learner after original learner goes offline.
    const peer = await node("peer-learner", ["learner"]);
    await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id=NULL,last_seen_at=? WHERE id=?")
      .bind(new Date(Date.now() - 11 * 60_000).toISOString(), learner.nodeId).run();
    const rolled = (await lease(ctx, peer, "learner"))!;
    expect(rolled.payload.run).toMatchObject({ epoch: 1, current_round: 4 });
    expect((await state(ctx, run.id)).resume_requested_at).toBeNull();

    // Old epoch r8 /uploads -> 409; old epoch r6 /resume -> 409; neither pollutes epoch 1 state.
    const postRollbackGrant = await requestUpload(ctx, learner, r8.lease_id, "resume", "resume_r8_old_epoch");
    expect(postRollbackGrant.status).toBe(409);
    expect(await postRollbackGrant.json()).toEqual({ error: "stale_resume_round" });
    const postRollbackCommit = await commitResumeReq(r6.lease_id);
    expect(postRollbackCommit.status).toBe(409);
    expect(await postRollbackCommit.json()).toEqual({ error: "stale_resume_round" });
    expect(await ctx.env.DB.prepare("SELECT status FROM uploads WHERE lease_id=? AND kind='resume'")
      .bind(r6.lease_id).first("status")).toBe("issued");
    expect(await state(ctx, run.id)).toMatchObject({ epoch: 1, current_round: 4, latest_resume_round: 4 });
    // Verify the grant_active_upload DB trigger itself fences direct inserts on stale completed leases.
    await expect(ctx.env.DB.prepare(
      `INSERT INTO uploads (id, lease_id, run_id, user_id, kind, round, sha256, size_bytes, created_at, grant_times, last_grant_at)
       VALUES (?, ?, ?, (SELECT user_id FROM task_leases WHERE id=?), 'resume', 8, ?, 10, ?, json_array(?), ?)`,
    ).bind(`runs/${run.id}/checkpoints/r8_${r8.lease_id}/${"a".repeat(64)}.pt.zst`, r8.lease_id, run.id, r8.lease_id, "a".repeat(64),
      new Date().toISOString(), Date.now(), new Date().toISOString()).run()).rejects.toThrow(/lease_not_active/);
  });

  it("allows delayed final resume upload and commit after a bounded run completes and session_node becomes NULL", async () => {
    const { ctx, run, learner, actor } = await setup({ target_rounds: 2, milestone_interval: 2 });
    const commitResumeReq = (leaseId: string) =>
      ctx.request(`/api/v1/tasks/${leaseId}/resume`, { key: learner.key, body: { node_id: learner.nodeId } });

    // Round 1 completes synchronously; play a shard and complete final round 2 asynchronously.
    await learnRound(ctx, learner);
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    expect(r2.payload).toMatchObject({ target_round: 2, upload_resume: true, is_milestone: true });
    r2.sessionId = r2.payload.session_id ?? crypto.randomUUID();
    await upload(ctx, learner, r2.lease_id, "actor_model", "final_actor_model_2");
    expect((await complete(ctx, learner, r2.lease_id, learned(r2))).status).toBe(200);
    expect(await state(ctx, run.id)).toMatchObject({
      status: "completed", current_round: 2, latest_resume_round: 1, session_node: learner.nodeId,
    });

    // Learner closes its in-memory session and polls /tasks/lease with empty live_sessions -> session_node becomes NULL.
    learner.sessions = [];
    expect(await lease(ctx, learner, "learner")).toBeNull();
    expect(await state(ctx, run.id)).toMatchObject({
      status: "completed", current_round: 2, latest_resume_round: 1, session_node: null, session_id: null,
    });

    // Simulate extreme low-lag retirement marking on round 2's committed actor_model before delayed resume commits.
    const retiredAt = new Date().toISOString();
    await ctx.env.DB.prepare("UPDATE uploads SET retired_at=? WHERE run_id=? AND kind='actor_model' AND round=2")
      .bind(retiredAt, run.id).run();

    // Delayed /uploads + PUT + /resume succeeds even though session_node is NULL and run is completed.
    await upload(ctx, learner, r2.lease_id, "resume", "final_resume_2");
    const committed = await commitResumeReq(r2.lease_id);
    expect(committed.status).toBe(200);
    expect(await committed.json()).toEqual({ ok: true, latest_resume_round: 2 });
    expect(await state(ctx, run.id)).toMatchObject({
      status: "completed",
      current_round: 2,
      latest_resume_round: 2,
      latest_resume_sha256: await sha256("final_resume_2"),
    });
    // retired_at stays intact; storage_files protects the round's actor_model via protection='resume_required'.
    expect(await ctx.env.DB.prepare("SELECT retired_at FROM uploads WHERE run_id=? AND kind='actor_model' AND round=2")
      .bind(run.id).first("retired_at")).toBe(retiredAt);
    expect(await ctx.env.DB.prepare("SELECT protection FROM storage_files WHERE run_id=? AND kind='actor_model' AND round=2")
      .bind(run.id).first("protection")).toBe("resume_required");
    await sweepArtifacts(ctx.env, Date.parse(retiredAt) + 3 * 3_600_000);
    expect(await ctx.env.DB.prepare("SELECT status FROM uploads WHERE run_id=? AND kind='actor_model' AND round=2")
      .bind(run.id).first("status")).toBe("committed");
  });

  it("rejects delayed resume upload and commit when the round actor_model is deleting or deleted, preserving prior latest_resume_round", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 2 });
    const commitResumeReq = (leaseId: string) =>
      ctx.request(`/api/v1/tasks/${leaseId}/resume`, { key: learner.key, body: { node_id: learner.nodeId } });
    const asyncStep = async () => {
      const l = (await lease(ctx, learner, "learner"))!;
      l.sessionId = l.payload.session_id ?? crypto.randomUUID();
      learner.sessions = [{ run_id: run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
      await upload(ctx, learner, l.lease_id, "actor_model", `actor_model_${l.payload.target_round}`);
      expect((await complete(ctx, learner, l.lease_id, learned(l))).status).toBe(200);
      return l;
    };

    // Round 1 completes synchronously -> recoverable latest_resume_round = 1.
    await learnRound(ctx, learner);
    await playShard(ctx, actor);
    const r2 = await asyncStep(); // round 2 (milestone, upload_resume = true)
    await upload(ctx, learner, r2.lease_id, "resume", "resume_r2_issued");
    await playShard(ctx, actor);
    await ctx.env.DB.prepare("UPDATE training_runs SET resume_requested_at=? WHERE id=?")
      .bind(new Date(Date.now() - 21 * 60_000).toISOString(), run.id).run();
    const r3 = await asyncStep(); // round 3 (upload_resume = true), resume not yet uploaded

    // Mark round 2's actor_model as deleting=1 and round 3's actor_model as status='deleted'.
    await ctx.env.DB.prepare("UPDATE uploads SET deleting=1 WHERE run_id=? AND kind='actor_model' AND round=2")
      .bind(run.id).run();
    await ctx.env.DB.prepare("UPDATE uploads SET status='deleted', stored_bytes=NULL, deleting=0 WHERE run_id=? AND kind='actor_model' AND round=3")
      .bind(run.id).run();

    // Round 2 (/resume with deleting=1 actor_model) and round 3 (/uploads with deleted actor_model) are both rejected with 409.
    const r2Commit = await commitResumeReq(r2.lease_id);
    expect(r2Commit.status).toBe(409);
    expect(await r2Commit.json()).toEqual({ error: "stale_resume_round" });
    const r2Grant = await requestUpload(ctx, learner, r2.lease_id, "resume", "resume_r2_retry");
    expect(r2Grant.status).toBe(409);
    expect(await r2Grant.json()).toEqual({ error: "stale_resume_round" });

    const r3Grant = await requestUpload(ctx, learner, r3.lease_id, "resume", "resume_r3_blocked");
    expect(r3Grant.status).toBe(409);
    expect(await r3Grant.json()).toEqual({ error: "stale_resume_round" });
    expect((await state(ctx, run.id)).latest_resume_round).toBe(1);
    expect(await ctx.env.DB.prepare("SELECT status FROM uploads WHERE lease_id=? AND kind='resume'")
      .bind(r2.lease_id).first("status")).toBe("issued");

    // Verify grant_active_upload DB trigger itself blocks direct INSERTs when actor_model is deleting or deleted.
    for (const [round, leaseId, hex] of [[2, r2.lease_id, "c"], [3, r3.lease_id, "d"]] as const) {
      await expect(ctx.env.DB.prepare(
        `INSERT INTO uploads (id, lease_id, run_id, user_id, kind, round, sha256, size_bytes, created_at, grant_times, last_grant_at)
         VALUES (?, ?, ?, (SELECT user_id FROM task_leases WHERE id=?), 'resume', ?, ?, 10, ?, json_array(?), ?)`,
      ).bind(`runs/${run.id}/checkpoints/r${round}_${leaseId}/${hex.repeat(64)}.pt.zst`, leaseId, run.id, leaseId, round, hex.repeat(64),
        new Date().toISOString(), Date.now(), new Date().toISOString()).run()).rejects.toThrow(/lease_not_active/);
    }

    // Verify atomic commitResume UPDATE also rejects if actor_model flips to deleting=1 after precheck (during R2 head).
    await ctx.env.DB.prepare("UPDATE uploads SET deleting=0 WHERE run_id=? AND kind='actor_model' AND round=2").bind(run.id).run();
    const rawHead = ctx.env.ARTIFACT_BUCKET.head.bind(ctx.env.ARTIFACT_BUCKET);
    let flipped = false;
    ctx.env.ARTIFACT_BUCKET.head = (async (key: string) => {
      if (!flipped && key.includes(`r2_${r2.lease_id}`)) {
        flipped = true;
        await ctx.env.DB.prepare("UPDATE uploads SET deleting=1 WHERE run_id=? AND kind='actor_model' AND round=2").bind(run.id).run();
      }
      return rawHead(key);
    }) as typeof ctx.env.ARTIFACT_BUCKET.head;
    const racedCommit = await commitResumeReq(r2.lease_id);
    ctx.env.ARTIFACT_BUCKET.head = rawHead;
    expect(racedCommit.status).toBe(409);
    expect(await racedCommit.json()).toEqual({ error: "stale_resume_round" });
    expect((await state(ctx, run.id)).latest_resume_round).toBe(1);
    expect(await ctx.env.DB.prepare("SELECT status FROM uploads WHERE lease_id=? AND kind='resume'")
      .bind(r2.lease_id).first("status")).toBe("issued");
  });

  it("preserves actor_model retired_at on delayed resume so 2-hour cleanup reclaims it once a newer resume commits", async () => {
    const { ctx, run, learner, actor } = await setup({ max_model_lag_rounds: 1, milestone_interval: 100 });
    const commitResumeReq = (leaseId: string) =>
      ctx.request(`/api/v1/tasks/${leaseId}/resume`, { key: learner.key, body: { node_id: learner.nodeId } });
    const asyncStep = async () => {
      const l = (await lease(ctx, learner, "learner"))!;
      l.sessionId = l.payload.session_id ?? crypto.randomUUID();
      learner.sessions = [{ run_id: run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
      await upload(ctx, learner, l.lease_id, "actor_model", `actor_model_${l.payload.target_round}`);
      expect((await complete(ctx, learner, l.lease_id, learned(l))).status).toBe(200);
      return l;
    };

    await learnRound(ctx, learner); // round 1 sync (latest_resume_round = 1)
    await playShard(ctx, actor);
    await ctx.env.DB.prepare("UPDATE training_runs SET resume_requested_at=? WHERE id=?")
      .bind(new Date(Date.now() - 21 * 60_000).toISOString(), run.id).run();
    const r2 = await asyncStep(); // round 2 async (upload_resume = true)
    expect(r2.payload.upload_resume).toBe(true);

    // Advance rounds 3, 4, 5 so round 2's actor_model gets retired_at set (5 - 1 - 2 = 2).
    for (let i = 0; i < 3; i++) {
      await playShard(ctx, actor);
      await asyncStep();
    }
    const r2ActorBefore = await ctx.env.DB.prepare(
      "SELECT id, retired_at, status FROM uploads WHERE run_id=? AND kind='actor_model' AND round=2",
    ).bind(run.id).first<{ id: string; retired_at: string | null; status: string }>();
    expect(r2ActorBefore?.retired_at).toBeTruthy();
    expect(r2ActorBefore?.status).toBe("committed");

    // Delayed resume for round 2 commits while round 2's actor_model is still live (not yet past 2h sweep).
    await upload(ctx, learner, r2.lease_id, "resume", "delayed_resume_2");
    const c2 = await commitResumeReq(r2.lease_id);
    expect(c2.status).toBe(200);
    expect(await c2.json()).toEqual({ ok: true, latest_resume_round: 2 });

    // retired_at must NOT be cleared, yet storage_files protects it while latest_resume_round = 2.
    expect(await ctx.env.DB.prepare("SELECT retired_at FROM uploads WHERE id=?")
      .bind(r2ActorBefore!.id).first("retired_at")).toBe(r2ActorBefore!.retired_at);
    expect(await ctx.env.DB.prepare("SELECT protection FROM storage_files WHERE id=?")
      .bind(r2ActorBefore!.id).first("protection")).toBe("resume_required");
    await sweepArtifacts(ctx.env, Date.parse(r2ActorBefore!.retired_at!) + 3 * 3_600_000);
    expect(await ctx.env.DB.prepare("SELECT status FROM uploads WHERE id=?")
      .bind(r2ActorBefore!.id).first("status")).toBe("committed");

    // Advance round 6 with a newer resume so latest_resume_round becomes 6.
    await playShard(ctx, actor);
    await ctx.env.DB.prepare("UPDATE training_runs SET resume_requested_at=? WHERE id=?")
      .bind(new Date(Date.now() - 21 * 60_000).toISOString(), run.id).run();
    const r6 = await asyncStep();
    expect(r6.payload.upload_resume).toBe(true);
    await upload(ctx, learner, r6.lease_id, "resume", "delayed_resume_6");
    expect((await commitResumeReq(r6.lease_id)).status).toBe(200);
    expect((await state(ctx, run.id)).latest_resume_round).toBe(6);

    // Protection drops to NULL and scheduled 2-hour cleanup reclaims round 2's actor_model.
    expect(await ctx.env.DB.prepare("SELECT protection FROM storage_files WHERE id=?")
      .bind(r2ActorBefore!.id).first("protection")).toBeNull();
    await sweepArtifacts(ctx.env, Date.parse(r2ActorBefore!.retired_at!) + 2 * 3_600_000 + 1);
    expect(await ctx.env.DB.prepare("SELECT status FROM uploads WHERE id=?")
      .bind(r2ActorBefore!.id).first("status")).toBe("deleted");
    expect(await ctx.env.ARTIFACT_BUCKET.head(r2ActorBefore!.id)).toBeNull();
  });

  it("handles overlapping /resume retries idempotently including a race during checkUploads", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 2 });
    const commitResumeReq = (leaseId: string) =>
      ctx.request(`/api/v1/tasks/${leaseId}/resume`, { key: learner.key, body: { node_id: learner.nodeId } });
    const asyncStep = async () => {
      const l = (await lease(ctx, learner, "learner"))!;
      l.sessionId = l.payload.session_id ?? crypto.randomUUID();
      learner.sessions = [{ run_id: run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
      await upload(ctx, learner, l.lease_id, "actor_model", `actor_model_${l.payload.target_round}`);
      expect((await complete(ctx, learner, l.lease_id, learned(l))).status).toBe(200);
      return l;
    };

    // Case 1: concurrent request commits between precheck and checkUploads -> checkUploads returns missing_artifact,
    // and commitResume re-checks committed status to return 200 instead of 400.
    const r1 = await asyncStep();
    await upload(ctx, learner, r1.lease_id, "resume", "resume_r1_race");
    const rawPrepare = ctx.env.DB.prepare.bind(ctx.env.DB);
    let raced = false;
    ctx.env.DB.prepare = ((sql: string) => {
      const stmt = rawPrepare(sql);
      if (!raced && sql.includes("FROM uploads WHERE lease_id = ? AND kind <> 'replay_chunk' AND status IN ('issued', 'committed') AND status = 'issued'")) {
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = ((...vals: unknown[]) => {
          const bound = origBind(...vals);
          const origAll = bound.all.bind(bound);
          bound.all = (async () => {
            if (!raced) {
              raced = true;
              ctx.env.DB.prepare = rawPrepare;
              const winner = await commitResumeReq(r1.lease_id);
              expect(winner.status).toBe(200);
              expect(await winner.json()).toEqual({ ok: true, latest_resume_round: 1 });
            }
            return origAll();
          }) as typeof bound.all;
          return bound;
        }) as typeof stmt.bind;
      }
      return stmt;
    }) as typeof ctx.env.DB.prepare;
    const loser = await commitResumeReq(r1.lease_id);
    ctx.env.DB.prepare = rawPrepare;
    expect(raced).toBe(true);
    expect(loser.status).toBe(200);
    expect(await loser.json()).toEqual({ ok: true, latest_resume_round: 1 });

    // Case 2: two concurrent /resume calls on round 2 both succeed with 200.
    await playShard(ctx, actor);
    const r2 = await asyncStep();
    await upload(ctx, learner, r2.lease_id, "resume", "resume_r2_concurrent");
    const [a, b] = await Promise.all([commitResumeReq(r2.lease_id), commitResumeReq(r2.lease_id)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.json()).toEqual({ ok: true, latest_resume_round: 2 });
    expect(await b.json()).toEqual({ ok: true, latest_resume_round: 2 });
  });

  it.each(["quarantined", "archived"] as const)("rejects delayed resume upload and commit when the %s guard trips", async (mode) => {
    const { ctx, run, learner, actor, admin } = await setup({ milestone_interval: 2 });
    const commitResumeReq = (leaseId: string) =>
      ctx.request(`/api/v1/tasks/${leaseId}/resume`, { key: learner.key, body: { node_id: learner.nodeId } });
    const asyncStep = async () => {
      const l = (await lease(ctx, learner, "learner"))!;
      l.sessionId = l.payload.session_id ?? crypto.randomUUID();
      learner.sessions = [{ run_id: run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
      await upload(ctx, learner, l.lease_id, "actor_model", `actor_model_${l.payload.target_round}`);
      expect((await complete(ctx, learner, l.lease_id, learned(l))).status).toBe(200);
      return l;
    };

    const r1 = await asyncStep(); // round 1 (upload_resume = true), resume NOT uploaded yet
    await playShard(ctx, actor);
    const r2 = await asyncStep(); // round 2 (milestone, upload_resume = true)
    // Upload r2's resume to R2 (status = 'issued') before node quarantine or run archive happens.
    await upload(ctx, learner, r2.lease_id, "resume", "resume_r2_pending");

    if (mode === "quarantined") {
      expect((await ctx.request(`/api/v1/admin/nodes/${learner.nodeId}/quarantine`, {
        cookie: admin.cookie, body: { quarantined: true },
      })).status).toBe(200);
    } else {
      expect((await ctx.request(`/api/v1/admin/runs/${run.id}`, {
        cookie: admin.cookie, method: "PATCH", body: { status: "archived" },
      })).status).toBe(200);
    }

    const grantRes = await requestUpload(ctx, learner, r1.lease_id, "resume", "resume_r1_blocked");
    expect(grantRes.status).toBe(409);
    expect(await grantRes.json()).toEqual({ error: "stale_resume_round" });

    const commitRes = await commitResumeReq(r2.lease_id);
    expect(commitRes.status).toBe(409);
    expect(await commitRes.json()).toEqual({ error: "stale_resume_round" });
    expect(await ctx.env.DB.prepare("SELECT status FROM uploads WHERE lease_id=? AND kind='resume'")
      .bind(r2.lease_id).first("status")).toBe("issued");
    expect((await state(ctx, run.id)).latest_resume_round).toBe(0);

    // Confirm the grant_active_upload DB trigger also blocks direct INSERTs in this state.
    await expect(ctx.env.DB.prepare(
      `INSERT INTO uploads (id, lease_id, run_id, user_id, kind, round, sha256, size_bytes, created_at, grant_times, last_grant_at)
       VALUES (?, ?, ?, (SELECT user_id FROM task_leases WHERE id=?), 'resume', 1, ?, 10, ?, json_array(?), ?)`,
    ).bind(`runs/${run.id}/checkpoints/r1_${r1.lease_id}/${"b".repeat(64)}.pt.zst`, r1.lease_id, run.id, r1.lease_id, "b".repeat(64),
      new Date().toISOString(), Date.now(), new Date().toISOString()).run()).rejects.toThrow(/lease_not_active/);
  });

  it("drops unarchived milestone evaluations on rollback so re-reaching the milestone succeeds", async () => {
    const { ctx, run, node, learner, actor } = await setup({ milestone_interval: 2 });
    const evaluator = await node("katago", ["evaluator"], ["katago"]);
    await learnRound(ctx, learner); // round 1 saved with resume (latest_resume_round = 1)
    await playShard(ctx, actor);

    // Complete milestone round 2 asynchronously BEFORE its resume upload commits.
    const r2 = (await lease(ctx, learner, "learner"))!;
    expect(r2.payload).toMatchObject({ target_round: 2, is_milestone: true, upload_resume: true });
    r2.sessionId = r2.payload.session_id!;
    learner.sessions = [{ run_id: run.id, session_id: r2.sessionId!, epoch: 0, round: 2 }];
    await upload(ctx, learner, r2.lease_id, "actor_model", "actor_model_2_epoch0");
    expect((await complete(ctx, learner, r2.lease_id, learned(r2))).status).toBe(200);
    const evLease = (await lease(ctx, evaluator, "evaluator"))!;
    expect(evLease.payload.milestone).toBe(2);

    // Learner restarts before uploading r2's resume -> rolls back to round 1 (epoch 1).
    learner.sessions = [];
    const replayed = (await lease(ctx, learner, "learner"))!;
    expect(replayed.payload).toMatchObject({ run: { epoch: 1 }, from_round: 1, target_round: 2, is_milestone: true });
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM eval_results WHERE run_id=?").bind(run.id).first("n")).toBe(0);
    expect(await ctx.env.DB.prepare("SELECT status FROM task_leases WHERE id=?").bind(evLease.lease_id).first("status")).toBe("cancelled");

    // Re-completing milestone round 2 in epoch 1 succeeds cleanly and enqueues fresh evaluation.
    await prepareRound(ctx, learner, replayed);
    expect((await complete(ctx, learner, replayed.lease_id, learned(replayed))).status).toBe(200);
    const freshEval = (await lease(ctx, evaluator, "evaluator"))!;
    expect(freshEval.payload.milestone).toBe(2);
    expect(freshEval.payload.checkpoint_download.sha256).toBe(await sha256("actor_model_2"));
  });
});
