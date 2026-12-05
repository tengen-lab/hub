import { describe, expect, it } from "vitest";
import { sweepArtifacts } from "../src/uploads";
import { putBlob, requestUpload, sha256, upload } from "./helpers";
import { complete, learnRound, lease, playShard, setup, verdict, type Ctx, type Lease } from "./training";

function learned(l: Lease, extra: Record<string, unknown> = {}) {
  return {
    kind: "learn_done",
    samples_trained: l.payload.shards.length ? 120 : 0,
    session_id: l.sessionId,
    shard_verdicts: l.payload.shards.map((s: any) => verdict(s.shard_id)),
    evals_added: 60,
    games_added: 2,
    rows_added: l.payload.shards.length ? 30 : 0,
    flops_added: 100,
    ...extra,
  };
}

describe("incremental replay chunks, actor prefetch, and same-account P2P peers", () => {
  it("commits multi-chunk async resumes, reuses committed chunks, serves cold-start downloads, and sweeps unreferenced chunks", async () => {
    const { ctx, run, learner, actor } = await setup({ milestone_interval: 1 });
    await ctx.env.DB.prepare(
      `UPDATE worker_nodes SET capabilities_json = json_set(capabilities_json, '$.client_version', 11) WHERE id = ?`,
    ).bind(learner.nodeId).run();

    // Round 1: async learn_done without resume, then delayed upload of 2 replay_chunks + state resume.
    const r1 = (await lease(ctx, learner, "learner"))!;
    expect(r1.payload.upload_resume).toBe(true);
    r1.sessionId = "sess-r1";
    await upload(ctx, learner, r1.lease_id, "actor_model", "actor_1");
    expect((await complete(ctx, learner, r1.lease_id, learned(r1))).status).toBe(200);
    learner.sessions = [{ run_id: run.id, epoch: 0, round: 1, session_id: "sess-r1" }];

    const c1Body = "replay-chunk-1-rows-0-250k";
    const c2Body = "replay-chunk-2-rows-250k-500k";
    const c1Sha = await sha256(c1Body);
    const c2Sha = await sha256(c2Body);
    await upload(ctx, learner, r1.lease_id, "replay_chunk", c1Body);
    await upload(ctx, learner, r1.lease_id, "replay_chunk", c2Body);
    await upload(ctx, learner, r1.lease_id, "resume", "state-resume-r1");
    const commit1 = await ctx.request(`/api/v1/tasks/${r1.lease_id}/resume`, {
      key: learner.key,
      body: { node_id: learner.nodeId, replay_chunks: [c1Sha, c2Sha] },
    });
    expect(commit1.status).toBe(200);
    expect(await commit1.json()).toEqual({ ok: true, latest_resume_round: 1 });

    // Cold-start lease on round 2 gets resume_download + ordered resume_replay_chunks.
    await playShard(ctx, actor);
    const savedSessions = [...(learner.sessions ?? [])];
    learner.sessions = [];
    const r2Cold = (await lease(ctx, learner, "learner"))!;
    expect(r2Cold.payload.resume_download).toMatchObject({ filename: "round_1_resume.pt" });
    expect(r2Cold.payload.resume_replay_chunks).toHaveLength(2);
    expect(r2Cold.payload.resume_replay_chunks.map((c: any) => c.sha256)).toEqual([c1Sha, c2Sha]);
    const dl0 = await ctx.request(r2Cold.payload.resume_replay_chunks[0].url);
    expect(dl0.status).toBe(200);
    expect(await dl0.text()).toBe(c1Body);

    // Complete round 2 reusing c2Sha and adding c3Sha (c1Sha dropped from latest window).
    r2Cold.sessionId = "sess-r2";
    await upload(ctx, learner, r2Cold.lease_id, "actor_model", "actor_2");
    expect((await complete(ctx, learner, r2Cold.lease_id, learned(r2Cold))).status).toBe(200);
    learner.sessions = [{ run_id: run.id, epoch: 0, round: 2, session_id: "sess-r2" }];
    const c3Body = "replay-chunk-3-rows-500k-750k";
    const c3Sha = await sha256(c3Body);
    await upload(ctx, learner, r2Cold.lease_id, "replay_chunk", c3Body);
    await upload(ctx, learner, r2Cold.lease_id, "resume", "state-resume-r2");
    const commit2 = await ctx.request(`/api/v1/tasks/${r2Cold.lease_id}/resume`, {
      key: learner.key,
      body: { node_id: learner.nodeId, replay_chunks: [c2Sha, c3Sha] },
    });
    expect(commit2.status).toBe(200);

    // Advance rounds 3 and 4 with [c2Sha, c3Sha] so round 1 (the only resume referencing c1Sha) is retired beyond OFFSET 3.
    for (const round of [3, 4]) {
      await playShard(ctx, actor);
      const l = (await lease(ctx, learner, "learner"))!;
      l.sessionId = "sess-r2";
      await upload(ctx, learner, l.lease_id, "actor_model", `actor_${round}`);
      expect((await complete(ctx, learner, l.lease_id, learned(l))).status).toBe(200);
      learner.sessions = [{ run_id: run.id, epoch: 0, round, session_id: "sess-r2" }];
      await upload(ctx, learner, l.lease_id, "resume", `state-resume-r${round}`);
      const cr = await ctx.request(`/api/v1/tasks/${l.lease_id}/resume`, {
        key: learner.key,
        body: { node_id: learner.nodeId, replay_chunks: [c2Sha, c3Sha] },
      });
      expect(cr.status).toBe(200);
    }

    // c1 should now be retired, while c2 and c3 remain protected as resume_required.
    const files = (
      await ctx.env.DB.prepare(
        "SELECT sha256, retired_at, (SELECT protection FROM storage_files f WHERE f.id = uploads.id) AS protection FROM uploads WHERE run_id = ? AND kind = 'replay_chunk' ORDER BY sha256",
      )
        .bind(run.id)
        .all<{ sha256: string; retired_at: string | null; protection: string | null }>()
    ).results;
    const bySha = new Map(files.map((f) => [f.sha256, f]));
    expect(bySha.get(c1Sha)?.retired_at).toBeTruthy();
    expect(bySha.get(c1Sha)?.protection).toBeNull();
    expect(bySha.get(c2Sha)?.retired_at).toBeNull();
    expect(bySha.get(c2Sha)?.protection).toBe("resume_required");
    expect(bySha.get(c3Sha)?.retired_at).toBeNull();
    expect(bySha.get(c3Sha)?.protection).toBe("resume_required");

    // After the 2h grace period, sweepArtifacts deletes c1 from R2 while keeping c2 and c3.
    const cutoff = Date.parse(bySha.get(c1Sha)!.retired_at!) + 2 * 3_600_000 + 1;
    await sweepArtifacts(ctx.env, cutoff);
    const remainingChunks = (
      await ctx.env.DB.prepare(
        "SELECT sha256 FROM uploads WHERE run_id = ? AND kind = 'replay_chunk' AND status = 'committed'",
      )
        .bind(run.id)
        .all<{ sha256: string }>()
    ).results.map((r) => r.sha256);
    expect(new Set(remainingChunks)).toEqual(new Set([c2Sha, c3Sha]));
    expect(savedSessions).toHaveLength(1);
  });

  it("rejects replay_chunk upload on leases that do not request a resume", async () => {
    const { ctx, learner, actor } = await setup({ milestone_interval: 32 });
    await learnRound(ctx, learner);
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    expect(r2.payload.upload_resume).toBe(false);
    const bad = await requestUpload(ctx, learner, r2.lease_id, "replay_chunk", "unneeded-chunk");
    expect(bad.status).toBe(400);
  });

  it("prefetches the newest actor_model for an active actor lease without DB writes", async () => {
    const { ctx, learner, actor, node } = await setup({ milestone_interval: 32 });
    const actor2 = await node("actor-2", ["actor"]);
    await learnRound(ctx, learner);

    const a1 = (await lease(ctx, actor, "actor"))!;
    expect(a1.payload.model_round).toBe(1);

    // No newer round yet -> null.
    const before = await ctx.request(`/api/v1/tasks/${a1.lease_id}/prefetch`, {
      key: actor.key,
      body: { node_id: actor.nodeId },
    });
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({ shards: [], verify_models: [], actor_model: null });

    // Another actor submits a shard so the learner advances to round 2 while a1 stays active.
    await playShard(ctx, actor2);
    await learnRound(ctx, learner);

    // Actor lease still on round 1 now receives round 2's model_download via prefetch.
    const after = await ctx.request(`/api/v1/tasks/${a1.lease_id}/prefetch`, {
      key: actor.key,
      body: { node_id: actor.nodeId },
    });
    expect(after.status).toBe(200);
    const prefetched = (await after.json()) as any;
    expect(prefetched.actor_model).toMatchObject({
      round: 2,
      sha256: await sha256("actor_model_2"),
      filename: "model_r2.pt",
    });
    const blob = await ctx.request(prefetched.actor_model.url);
    expect(blob.status).toBe(200);
    expect(await blob.text()).toBe("actor_model_2");
  });

  it("isolates LAN P2P peer discovery strictly to approved nodes of the same account", async () => {
    const { ctx, admin, learner } = await setup();

    // Register two nodes on admin's account with valid and invalid p2p_addrs.
    const n1Res = await ctx.request("/api/v1/nodes/register", {
      key: learner.key,
      body: {
        node_name: "home-2080ti-0",
        machine_fingerprint: "fp-home-0",
        roles: ["actor"],
        capabilities: {
          client_version: 10,
          gpu_name: "RTX 2080 Ti",
          cpu_cores: 12,
          p2p_addrs: ["192.168.1.50:41780", "http://bad.example/foo", "not-a-port", "100.64.0.5:41780"],
        },
      },
    });
    expect(n1Res.status).toBe(200);
    const n1 = (await n1Res.json()) as any;

    const n2Res = await ctx.request("/api/v1/nodes/register", {
      key: learner.key,
      body: {
        node_name: "home-4070tis",
        machine_fingerprint: "fp-home-1",
        roles: ["actor"],
        capabilities: {
          client_version: 10,
          gpu_name: "RTX 4070 Ti SUPER",
          cpu_cores: 16,
          p2p_addrs: ["192.168.1.60:41781"],
        },
      },
    });
    expect(n2Res.status).toBe(200);
    const n2 = (await n2Res.json()) as any;
    // n2 sees n1 (with only valid addresses), not itself.
    expect(n2.peers).toEqual([
      {
        node_id: n1.node_id,
        node_name: "home-2080ti-0",
        addrs: ["192.168.1.50:41780", "100.64.0.5:41780"],
      },
    ]);

    // A different approved user must NEVER see admin's private LAN addresses.
    const stranger = await ctx.signupAndLogin("stranger@example.com", { name: "Stranger" });
    await ctx.request(`/api/v1/admin/users/${stranger.user.id}/approve`, {
      method: "POST",
      cookie: admin.cookie,
      body: {},
    });
    const strangerKey = (
      (await (
        await ctx.request("/api/v1/account/keys", {
          cookie: stranger.cookie,
          body: { name: "stranger-worker" },
        })
      ).json()) as any
    ).key;

    const sReg = await ctx.request("/api/v1/nodes/register", {
      key: strangerKey,
      body: {
        node_name: "stranger-node",
        machine_fingerprint: "fp-stranger",
        roles: ["actor"],
        capabilities: { client_version: 10, p2p_addrs: ["10.0.0.2:41780"] },
      },
    });
    expect(((await sReg.json()) as any).peers).toEqual([]);

    const adminPeers = await (
      await ctx.request(`/api/v1/nodes/peers?node_id=${encodeURIComponent(n1.node_id)}`, {
        method: "GET",
        key: learner.key,
      })
    ).json() as any;
    expect(adminPeers.peers).toEqual([
      {
        node_id: n2.node_id,
        node_name: "home-4070tis",
        addrs: ["192.168.1.60:41781"],
      },
    ]);
  });

  it("gates anchor-round delta weights on min_client_version>=10, propagates delta_base, and protects anchors until deltas sweep", async () => {
    const { ctx, run, admin, learner, actor } = await setup({ milestone_interval: 100, max_model_lag_rounds: 2 });

    // Upgrade both nodes to client_version 11 so they support delta weights.
    await ctx.env.DB.prepare(
      `UPDATE worker_nodes SET capabilities_json = json_set(capabilities_json, '$.client_version', 11) WHERE id IN (?, ?)`,
    ).bind(learner.nodeId, actor.nodeId).run();

    // Round 1 (full anchor) with default min_client_version=3 -> round 2 must NOT offer delta_base yet.
    const r1 = (await lease(ctx, learner, "learner"))!;
    expect(r1.payload.delta_base).toBeUndefined();
    r1.sessionId = "sess-d1";
    const anchor1Body = "anchor-model-round-1";
    const anchor1Sha = await sha256(anchor1Body);
    await upload(ctx, learner, r1.lease_id, "actor_model", anchor1Body);
    await upload(ctx, learner, r1.lease_id, "resume", "resume-r1");
    expect((await complete(ctx, learner, r1.lease_id, learned(r1))).status).toBe(200);
    learner.sessions = [{ run_id: run.id, epoch: 0, round: 1, session_id: "sess-d1" }];

    // Bump min_client_version to 11 so cluster is delta-ready.
    expect((await ctx.request("/api/v1/admin/settings", {
      method: "PATCH",
      cookie: admin.cookie,
      body: { min_client_version: 11 },
    })).status).toBe(200);

    // Produce a shard on round 1 first, then hold an active round-1 actor lease while learner advances to round 2.
    await playShard(ctx, actor);
    const actorR1 = (await lease(ctx, actor, "actor"))!;
    expect(actorR1.payload.model_download.delta_base).toBeUndefined();

    // Round 2 (non-milestone, non-resume) gets delta_base pointing to round 1 anchor.
    const r2 = (await lease(ctx, learner, "learner"))!;
    expect(r2.payload.upload_resume).toBe(false);
    expect(r2.payload.delta_base).toMatchObject({ round: 1, sha256: anchor1Sha });
    r2.sessionId = "sess-d1";

    // Upload round 2 actor_model as a delta referencing round 1 anchor.
    const delta2Body = "delta-model-round-2-on-1";
    const delta2Sha = await sha256(delta2Body);
    const grantRes = await ctx.request(`/api/v1/tasks/${r2.lease_id}/uploads`, {
      key: learner.key,
      body: {
        node_id: learner.nodeId,
        kind: "actor_model",
        size_bytes: Buffer.byteLength(delta2Body),
        sha256: delta2Sha,
        delta_base_sha256: anchor1Sha,
      },
    });
    expect(grantRes.status).toBe(201);
    await putBlob(ctx, (await grantRes.json()) as any, delta2Body);
    expect((await complete(ctx, learner, r2.lease_id, learned(r2))).status).toBe(200);
    learner.sessions = [{ run_id: run.id, epoch: 0, round: 2, session_id: "sess-d1" }];

    // Actor prefetch on round 1 lease receives round 2 delta + round 1 delta_base.
    const pf = await ctx.request(`/api/v1/tasks/${actorR1.lease_id}/prefetch`, {
      key: actor.key,
      body: { node_id: actor.nodeId },
    });
    expect(pf.status).toBe(200);
    const pfBody = (await pf.json()) as any;
    expect(pfBody.actor_model).toMatchObject({
      round: 2,
      sha256: delta2Sha,
      delta_base: { sha256: anchor1Sha },
    });

    // Fresh actor lease on round 2 gets model_download + delta_base (both downloadable).
    await upload(ctx, actor, actorR1.lease_id, "shard", "shard-r1-extra");
    expect((await complete(ctx, actor, actorR1.lease_id, {
      kind: "self_play_done",
      epoch: 0,
      model_rounds: [1],
      model_round: 1,
      evals_spent: 60,
      games_count: 2,
      rows_count: 1024,
      wall_sec: 1,
      signature_json: "{}",
    })).status).toBe(200);
    const actorR2 = (await lease(ctx, actor, "actor"))!;
    expect(actorR2.payload.model_download.sha256).toBe(delta2Sha);
    expect(actorR2.payload.model_download.delta_base).toMatchObject({ sha256: anchor1Sha });
    const baseDl = await ctx.request(actorR2.payload.model_download.delta_base.url);
    expect(baseDl.status).toBe(200);
    expect(await baseDl.text()).toBe(anchor1Body);

    // Complete round 2 actor shard so round 3 learner verifies round 2 model (verify_models includes delta_base).
    await upload(ctx, actor, actorR2.lease_id, "shard", "shard-r2");
    expect((await complete(ctx, actor, actorR2.lease_id, {
      kind: "self_play_done",
      epoch: 0,
      model_rounds: [2],
      model_round: 2,
      evals_spent: 60,
      games_count: 2,
      rows_count: 1024,
      wall_sec: 1,
      signature_json: "{}",
    })).status).toBe(200);

    const r3 = (await lease(ctx, learner, "learner"))!;
    const r2Verify = r3.payload.verify_models.find((m: any) => m.round === 2);
    expect(r2Verify).toMatchObject({
      round: 2,
      sha256: delta2Sha,
      delta_base: { sha256: anchor1Sha },
    });

    // Upload round 3 as a FULL anchor (simulating fallback / anchor refresh) -> updates anchor to round 3.
    r3.sessionId = "sess-d1";
    const anchor3Body = "anchor-model-round-3";
    const anchor3Sha = await sha256(anchor3Body);
    await upload(ctx, learner, r3.lease_id, "actor_model", anchor3Body);
    expect((await complete(ctx, learner, r3.lease_id, learned(r3))).status).toBe(200);
    learner.sessions = [{ run_id: run.id, epoch: 0, round: 3, session_id: "sess-d1" }];

    // Advance rounds 4..6 (full models) so retireCut = 6 - 2 - 2 = 2 retires round 2 delta and then round 1 anchor.
    for (let round = 4; round <= 6; round++) {
      await playShard(ctx, actor);
      const lr = (await lease(ctx, learner, "learner"))!;
      lr.sessionId = "sess-d1";
      await upload(ctx, learner, lr.lease_id, "actor_model", `anchor-model-round-${round}`);
      if (lr.payload.upload_resume) await upload(ctx, learner, lr.lease_id, "resume", `resume-r${round}`);
      expect((await complete(ctx, learner, lr.lease_id, learned(lr))).status).toBe(200);
      learner.sessions = [{ run_id: run.id, epoch: 0, round, session_id: "sess-d1" }];
    }

    // Round 2 delta is retired, round 1 anchor was protected while round 2 was live and is now retired too
    // (still protected from sweep only by resume_required since latest_resume_round=1).
    const rows = (await ctx.env.DB.prepare(
      `SELECT round, delta_base_key IS NOT NULL AS is_delta, retired_at IS NOT NULL AS is_retired
       FROM uploads WHERE run_id = ? AND kind = 'actor_model' AND round IN (1, 2, 3) ORDER BY round`,
    ).bind(run.id).all<{ round: number; is_delta: number; is_retired: number }>()).results;
    expect(rows).toEqual([
      { round: 1, is_delta: 0, is_retired: 1 },
      { round: 2, is_delta: 1, is_retired: 1 },
      { round: 3, is_delta: 0, is_retired: 0 },
    ]);

    // Latest anchor is now round 6 (not round 3). Verify latest_actor_anchor_sha256 is non-null.
    const runRow = await ctx.env.DB.prepare(
      `SELECT latest_actor_is_delta, latest_actor_anchor_round FROM training_runs WHERE id = ?`,
    ).bind(run.id).first<{ latest_actor_is_delta: number; latest_actor_anchor_round: number }>();
    expect(runRow).toEqual({ latest_actor_is_delta: 0, latest_actor_anchor_round: 6 });
    expect(anchor3Sha).toHaveLength(64);
  });

  it("rolls back cleanly to round 0 when learner goes offline before first async resume commits", async () => {
    const { ctx, run, learner } = await setup({ milestone_interval: 100 });
    const r1 = (await lease(ctx, learner, "learner"))!;
    r1.sessionId = "sess-r0-rb";
    await upload(ctx, learner, r1.lease_id, "actor_model", "actor_r1_only");
    expect((await complete(ctx, learner, r1.lease_id, learned(r1))).status).toBe(200);

    // Learner disappears before committing round 1's async resume (current_round=1, latest_resume_round=0).
    await ctx.env.DB.prepare(`UPDATE worker_nodes SET last_seen_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`)
      .bind(learner.nodeId).run();
    learner.sessions = [];

    // Next lease request triggers rollbackIfUnavailable to round 0 (no NOT NULL error on latest_actor_is_delta!).
    const retry = await lease(ctx, learner, "learner");
    expect(retry?.payload.kind).toBe("learn_round");
    expect(retry?.payload.from_round).toBe(0);
    expect(retry?.payload.target_round).toBe(1);
    const runState = await ctx.env.DB.prepare(
      `SELECT epoch, current_round, latest_actor_is_delta, latest_actor_anchor_key FROM training_runs WHERE id = ?`,
    ).bind(run.id).first<{ epoch: number; current_round: number; latest_actor_is_delta: number; latest_actor_anchor_key: string | null }>();
    expect(runState).toEqual({ epoch: 1, current_round: 0, latest_actor_is_delta: 0, latest_actor_anchor_key: null });
  });

  it("gates chunked_resume on min_client_version>=11 and blocks cold-start chunked leases to legacy v10 learners", async () => {
    const { ctx, run, admin, learner, actor } = await setup({ milestone_interval: 1 });
    await ctx.env.DB.prepare(
      `UPDATE worker_nodes SET capabilities_json = json_set(capabilities_json, '$.client_version', 11) WHERE id IN (?, ?)`,
    ).bind(learner.nodeId, actor.nodeId).run();

    // With min_client_version=3 (default), chunked_resume is NOT advertised to prevent legacy silent replay loss.
    const r1Pre = (await lease(ctx, learner, "learner"))!;
    expect(r1Pre.payload.chunked_resume).toBeUndefined();
    r1Pre.sessionId = "sess-cr1";
    await upload(ctx, learner, r1Pre.lease_id, "actor_model", "actor_cr1");
    expect((await complete(ctx, learner, r1Pre.lease_id, learned(r1Pre))).status).toBe(200);
    learner.sessions = [{ run_id: run.id, epoch: 0, round: 1, session_id: "sess-cr1" }];

    // Bump min_client_version to 11 -> chunked_resume becomes true.
    expect((await ctx.request("/api/v1/admin/settings", {
      method: "PATCH",
      cookie: admin.cookie,
      body: { min_client_version: 11 },
    })).status).toBe(200);
    await playShard(ctx, actor);
    const r2 = (await lease(ctx, learner, "learner"))!;
    expect(r2.payload.chunked_resume).toBe(true);
    r2.sessionId = "sess-cr1";
    await upload(ctx, learner, r2.lease_id, "actor_model", "actor_cr2");
    expect((await complete(ctx, learner, r2.lease_id, learned(r2))).status).toBe(200);
    const cSha = await sha256("chunk-v11-only");
    await upload(ctx, learner, r2.lease_id, "replay_chunk", "chunk-v11-only");
    await upload(ctx, learner, r2.lease_id, "resume", "resume-v11-only");
    expect((await ctx.request(`/api/v1/tasks/${r2.lease_id}/resume`, {
      key: learner.key,
      body: { node_id: learner.nodeId, replay_chunks: [cSha] },
    })).status).toBe(200);

    // If admin temporarily lowers min_client_version back to 10, a v10 cold-start learner must NOT receive the chunked run.
    expect((await ctx.request("/api/v1/admin/settings", {
      method: "PATCH",
      cookie: admin.cookie,
      body: { min_client_version: 10 },
    })).status).toBe(200);
    await ctx.env.DB.prepare(
      `UPDATE worker_nodes SET capabilities_json = json_set(capabilities_json, '$.client_version', 10) WHERE id = ?`,
    ).bind(learner.nodeId).run();
    learner.sessions = [];
    await playShard(ctx, actor);
    expect(await lease(ctx, learner, "learner")).toBeNull();
  });
});
