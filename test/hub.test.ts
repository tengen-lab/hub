import { describe, expect, it, vi } from "vitest";
import { createTestEnv, sha256, upload } from "./helpers";
import worker from "../src/index";
import { issueBlobDownloadUrl } from "../src/storage";

describe("tengen/hub control plane, registration modes & distributed scheduler", () => {
  it("enforces admin bootstrap, 3 registration modes, invite codes, and learner RBAC", async () => {
    const ctx = createTestEnv();

    // 1. Admin auto-bootstraps
    const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
    expect(admin.user.role).toBe("admin");
    expect(admin.user.approval_status).toBe("approved");
    expect(admin.user.can_learn).toBe(true);

    // 2. Default mode is 'approval': new contributor starts pending and cannot mint keys
    const bob = await ctx.signupAndLogin("bob@tengen.local", { name: "Bob" });
    expect(bob.user.approval_status).toBe("pending");
    const blockedKey = await ctx.request("/api/v1/account/keys", {
      cookie: bob.cookie,
      body: { name: "bob-key" },
    });
    expect(blockedKey.status).toBe(403);

    // Approval alone grants self-play.
    const appRes = await ctx.request(`/api/v1/admin/users/${bob.user.id}/approve`, {
      cookie: admin.cookie,
      body: { approval_status: "approved", can_learn: false },
    });
    expect(appRes.status).toBe(200);

    const bobKeyRes = await ctx.request("/api/v1/account/keys", {
      cookie: bob.cookie,
      body: { name: "bob-gpu" },
    });
    expect(bobKeyRes.status).toBe(201);
    const bobKey = ((await bobKeyRes.json()) as { key: string }).key;

    // Bob registers node -> learner role must NOT be allowed
    const regBob = await ctx.request("/api/v1/nodes/register", {
      key: bobKey,
      body: {
        node_name: "bob-4090",
        machine_fingerprint: "fp-bob-1",
        roles: ["actor", "evaluator"],
        capabilities: { client_version: 3, gpu_name: "RTX 4090", cpu_cores: 16, python_available: true, supported_games: ["go9"] },
      },
    });
    expect(regBob.status).toBe(200);
    const bobNode = (await regBob.json()) as { node_id: string; allowed_roles: string[]; can_learn: boolean };
    expect(bobNode.can_learn).toBe(false);
    expect(bobNode.allowed_roles).toEqual(["actor"]);
    expect((await ctx.request("/api/v1/tasks/lease", { key: bobKey,
      body: { node_id: bobNode.node_id, roles: ["evaluator"], games: [] },
    })).status).toBe(403);

    // Bob trying to lease as learner gets 403
    const forbiddenLease = await ctx.request("/api/v1/tasks/lease", {
      key: bobKey,
      body: { node_id: bobNode.node_id, roles: ["learner"], live_sessions: [], games: ["go9"] },
    });
    expect(forbiddenLease.status).toBe(403);

    // 3. Switch to 'invite' mode: signup without invite rejected, signup with invite approved immediately
    const setInv = await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { registration_mode: "invite" },
    });
    expect(setInv.status).toBe(200);

    const failInv = await ctx.request("/api/auth/sign-up/email", {
      body: { email: "carol@tengen.local", password: "password-1234", name: "Carol" },
    });
    expect(failInv.status).toBe(400);

    const invRes = await ctx.request("/api/v1/admin/invites", {
      cookie: admin.cookie,
      body: { note: "For Carol", max_uses: 1, grants_learn: false },
    });
    const invCode = ((await invRes.json()) as { code: string }).code;

    const carol = await ctx.signupAndLogin("carol@tengen.local", { name: "Carol", inviteCode: invCode });
    expect(carol.user.approval_status).toBe("approved");

    // 4. Switch to 'open' mode: signup auto-approved
    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { registration_mode: "open" },
    });
    const dave = await ctx.signupAndLogin("dave@tengen.local", { name: "Dave" });
    expect(dave.user.approval_status).toBe("approved");
  });

  it("orchestrates full Learner(r0->1) -> Actor(shards) -> Learner(r1->2) -> Evaluator(m2) + R2 SigV4 URLs", async () => {
    const ctx = createTestEnv({
      R2_S3_ENDPOINT: "https://account123.r2.cloudflarestorage.com",
      R2_BUCKET_NAME: "tengen-hub-artifacts",
      R2_ACCESS_KEY_ID: "AKIDTEST",
      R2_SECRET_ACCESS_KEY: "SECRETTESTKEY",
    });

    // Verify SigV4 presigned URL generation does not throw and contains standard params
    const r2Url = await issueBlobDownloadUrl(ctx.env, "http://127.0.0.1:8787", "runs/r1/m.pt");
    expect(r2Url).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    expect(r2Url).toContain("X-Amz-Signature=");

    // Now test full state machine with HMAC Blob URLs
    ctx.env.R2_S3_ENDPOINT = undefined;
    const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
    await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { registration_mode: "open" },
    });
    const workerUser = await ctx.signupAndLogin("actor@tengen.local", { name: "SpinActor" });

    expect((await ctx.request(`/api/v1/admin/users/${workerUser.user.id}/approve`, {
      cookie: admin.cookie, body: { can_evaluate: true },
    })).status).toBe(200);

    // Device authorization flow -> key exchange
    const dcRes = await ctx.request("/api/auth/device/code", {
      body: { client_id: "tengen-worker", scope: "worker:all" },
    });
    expect(dcRes.status).toBe(200);
    const dc = (await dcRes.json()) as { device_code: string; user_code: string };

    const claimRes = await ctx.request(`/api/auth/device?user_code=${encodeURIComponent(dc.user_code)}`, {
      cookie: workerUser.cookie,
    });
    expect(claimRes.status).toBe(200);

    const approveRes = await ctx.request("/api/auth/device/approve", {
      cookie: workerUser.cookie,
      body: { userCode: dc.user_code },
    });
    expect(approveRes.status).toBe(200);

    const tokRes = await ctx.request("/api/auth/device/token", {
      body: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: dc.device_code,
        client_id: "tengen-worker",
      },
    });
    expect(tokRes.status).toBe(200);
    const actorKey = ((await tokRes.json()) as { access_token: string }).access_token;
    expect(actorKey.startsWith("tengen_")).toBe(true);

    // Admin creates Learner API key and Run
    const learnKey = ((await (await ctx.request("/api/v1/account/keys", {
      cookie: admin.cookie,
      body: { name: "admin-learner" },
    })).json()) as { key: string }).key;

    const runRes = await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: {
        title: "Go9 Hub Test",
        game: "go9",
        arm: "mini",
        target_rounds: 2,
        samples_per_round: 720, reuse: 4,
        milestone_interval: 2,
      },
    });
    expect(runRes.status).toBe(201);
    const runId = ((await runRes.json()) as { run: { id: string } }).run.id;

    // Register Learner + Actor nodes
    const learnerNodeId = ((await (await ctx.request("/api/v1/nodes/register", {
      key: learnKey,
      body: { node_name: "a100-learner", machine_fingerprint: "fp-l", roles: ["learner"], capabilities: { client_version: 3, gpu_name: "A100", cpu_cores: 16 } },
    })).json()) as { node_id: string }).node_id;

    const actorNodeId = ((await (await ctx.request("/api/v1/nodes/register", {
      key: actorKey,
      body: { node_name: "2080ti-actor", machine_fingerprint: "fp-a", roles: ["actor", "evaluator"], capabilities: { client_version: 3, gpu_name: "2080 Ti", cpu_cores: 16, external_engines: ["katago"] } },
    })).json()) as { node_id: string }).node_id;

    // Before r=1 exists, Actor gets null lease
    const emptyLease = await ctx.request("/api/v1/tasks/lease", {
      key: actorKey,
      body: { node_id: actorNodeId, roles: ["actor"], games: ["go9"] },
    });
    expect(((await emptyLease.json()) as { lease: unknown }).lease).toBeNull();

    // Learner leases bootstrap round 0 -> 1
    const l1Resp = (await (await ctx.request("/api/v1/tasks/lease", {
      key: learnKey,
      body: { node_id: learnerNodeId, roles: ["learner"], live_sessions: [], games: ["go9"] },
    })).json()) as { lease: { lease_id: string; payload: Record<string, any> } };
    expect(l1Resp.lease.payload.kind).toBe("learn_round");
    expect(l1Resp.lease.payload.from_round).toBe(0);
    expect(l1Resp.lease.payload.target_round).toBe(1);

    expect(l1Resp.lease.payload.is_milestone).toBe(false);
    const learner = { key: learnKey, nodeId: learnerNodeId };
    const actor = { key: actorKey, nodeId: actorNodeId };
    await upload(ctx, learner, l1Resp.lease.lease_id, "actor_model", "actor_r1");
    await upload(ctx, learner, l1Resp.lease.lease_id, "resume", "resume_r1");
    const comp1 = await ctx.request(`/api/v1/tasks/${l1Resp.lease.lease_id}/complete`, {
      key: learnKey,
      body: {
        node_id: learnerNodeId,
        report: {
          kind: "learn_done",
          session_id: "session1",
          from_round: 0,
          new_round: 1,
          evals_added: 640,
          games_added: 12,
          rows_added: 0, samples_trained: 0,
          flops_added: 1e11,
          loss_total: 1.4,
          loss_policy: 1.0,
          loss_value: 0.4,
          wall_sec: 1.2,
          shard_verdicts: [],
        },
      },
    });
    expect(comp1.status).toBe(200);

    // Actor generates 2 shards for model_round=1
    for (let i = 0; i < 2; i++) {
      const spLease = (await (await ctx.request("/api/v1/tasks/lease", {
        key: actorKey,
        body: { node_id: actorNodeId, roles: ["actor"], games: ["go9"] },
      })).json()) as { lease: { lease_id: string; payload: Record<string, any> } };
      expect(spLease.lease.payload.kind).toBe("self_play_batch");
      await upload(ctx, actor, spLease.lease.lease_id, "shard", `shard_${i}`);
      const spComp = await ctx.request(`/api/v1/tasks/${spLease.lease.lease_id}/complete`, {
        key: actorKey,
        body: {
          node_id: actorNodeId,
          report: {
            kind: "self_play_done",
            epoch: 0, model_round: 1, model_rounds: [1],
            evals_spent: 320,
            games_count: 6,
            rows_count: 90,
            wall_sec: 0.8,
            signature_json: '{"game":"go9"}',
          },
        },
      });
      expect(spComp.status).toBe(200);
    }

    const preLearn = (await (await ctx.request("/api/v1/dashboard/overview")).json()) as any;
    expect(preLearn.leaderboard.find((u: any) => u.display_name === "SpinActor")).toMatchObject({
      evals_contributed: 0, games_contributed: 0,
    });

    // Learner leases round 1 -> 2 (milestone_interval=2 -> is a milestone)
    const l2Resp = (await (await ctx.request("/api/v1/tasks/lease", {
      key: learnKey,
      body: { node_id: learnerNodeId, roles: ["learner"], live_sessions: [], games: ["go9"] },
    })).json()) as { lease: { lease_id: string; payload: Record<string, any> } };
    expect(l2Resp.lease.payload.shards).toHaveLength(2);
    expect(l2Resp.lease.payload.is_milestone).toBe(true);

    await upload(ctx, learner, l2Resp.lease.lease_id, "actor_model", "actor_r2");
    await upload(ctx, learner, l2Resp.lease.lease_id, "resume", "resume_r2");
    const shardIds = l2Resp.lease.payload.shards.map((s: any) => s.shard_id);

    const comp2 = await ctx.request(`/api/v1/tasks/${l2Resp.lease.lease_id}/complete`, {
      key: learnKey,
      body: {
        node_id: learnerNodeId,
        report: {
          kind: "learn_done",
          session_id: "session2",
          from_round: 1,
          new_round: 2,
          evals_added: 640,
          games_added: 12,
          rows_added: 180, samples_trained: 720,
          flops_added: 1e11,
          loss_total: 1.05,
          loss_policy: 0.75,
          loss_value: 0.3,
          wall_sec: 1.0,
          shard_verdicts: shardIds.map((shard_id: string) => ({ shard_id, outcome: "ingested", games_skipped: 0, reason: null,
            outcomes: [], log_e: null, evals_verified: 300, games_verified: 5 })),
        },
      },
    });
    expect(comp2.status).toBe(200);

    // Evaluator claims milestone 2 and completes with sample game
    const evLease = (await (await ctx.request("/api/v1/tasks/lease", {
      key: actorKey,
      body: { node_id: actorNodeId, roles: ["evaluator"], games: ["go9"] },
    })).json()) as { lease: { lease_id: string; payload: Record<string, any> } };
    expect(evLease.lease.payload.kind).toBe("eval_milestone");
    expect(evLease.lease.payload.milestone).toBe(2);

    await upload(ctx, actor, evLease.lease.lease_id, "report", JSON.stringify({
      milestone: 2, game: "go9", win_rate: 0.75, games_played: 8, elo_estimate: 190.9, wins: 6, draws: 0, losses: 2,
      sample_games: [{ game_id: "g1", opponent: "base", rule: "tromp_taylor", result: "win", tengen_color: "black", moves: [40, 20, 41], moves_uci: ["E5", "C3", "F5"] }],
    }));
    const evComp = await ctx.request(`/api/v1/tasks/${evLease.lease.lease_id}/complete`, {
      key: actorKey, body: { node_id: actorNodeId, report: { kind: "eval_done", milestone: 2, wall_sec: 0.5 } },
    });
    expect(evComp.status).toBe(200);

    // Dashboard & run detail reflect completed run, metrics, eval, and leaderboard!
    const detailRes = await ctx.request(`/api/v1/runs/${runId}`);
    const detail = (await detailRes.json()) as { run: any; metrics: any[]; evals: any[] };
    expect(detail.run.current_round).toBe(2);
    expect(detail.run.status).toBe("completed");
    expect(detail.metrics).toHaveLength(2);
    expect(detail.evals).toHaveLength(1);
    expect(detail.evals[0].win_rate).toBeCloseTo(0.75);
    expect(detail.evals[0].matches).toEqual([
      { anchor: "base", kind: "internal", our_budget: null, anchor_budget: null, rule: null, games: 8, wins: 6, draws: 0, losses: 2, score: 0.75 },
    ]);
    // Rows written before migration 0002 have no matches_json and are normalised on read
    await ctx.env.DB.exec("UPDATE eval_results SET matches_json = NULL");

    const ovRes = await ctx.request("/api/v1/dashboard/overview");
    const ov = (await ovRes.json()) as { leaderboard: any[]; runs: any[]; latest_sample: any };
    expect(ov.runs[0].ratings).toEqual([
      expect.objectContaining({ milestone: 2, status: "completed", matches: detail.evals[0].matches }),
    ]);
    expect(ov.latest_sample).toMatchObject({ run_id: runId, game: "go9", record: { moves: [40, 20, 41] } });
    const spinEntry = ov.leaderboard.find((u) => u.display_name === "SpinActor");
    expect(spinEntry.evals_contributed).toBe(600);
    expect(spinEntry.games_contributed).toBe(10);
    expect(spinEntry.eval_matches_contributed).toBe(8);
  });

  it("publishes append-only run notices, prices GPU hours only when configured, and guards both", async () => {
    const ctx = createTestEnv();
    const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { registration_mode: "open" } });
    const bob = await ctx.signupAndLogin("bob@tengen.local", { name: "Bob" });
    const adminKey = ((await (
      await ctx.request("/api/v1/account/keys", { cookie: admin.cookie, body: { name: "k" } })
    ).json()) as { key: string }).key;
    const runId = ((await (
      await ctx.request("/api/v1/admin/runs", { cookie: admin.cookie, body: { title: "N", game: "go9", arm: "mini" } })
    ).json()) as { run: { id: string } }).run.id;
    const url = `/api/v1/admin/runs/${runId}/notices`;

    // Only an admin browser session may publish
    const body = { kind: "restart", round: 3, body: "显存不够，重启了一次。" };
    expect((await ctx.request(url, { body })).status).toBe(401);
    expect((await ctx.request(url, { cookie: bob.cookie, body })).status).toBe(403);
    expect((await ctx.request(url, { key: adminKey, body })).status).toBe(403);
    const created = await ctx.request(url, { cookie: admin.cookie, body });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { notice: object }).notice).toMatchObject({ run_id: runId, ...body });

    for (const bad of [{ body: "" }, { body: "x", kind: "boom" }, { body: "x", round: -1 }, { body: "x", occurred_at: "2999-01-01" }]) {
      expect((await ctx.request(url, { cookie: admin.cookie, body: bad })).status).toBe(400);
    }
    expect((await ctx.request("/api/v1/admin/runs/run_nope/notices", { cookie: admin.cookie, body })).status).toBe(404);

    const detail = async () => (await (await ctx.request(`/api/v1/runs/${runId}`)).json()) as any;
    const overview = async () => (await (await ctx.request("/api/v1/dashboard/overview")).json()) as any;
    expect((await detail()).notices).toHaveLength(1);
    expect((await overview()).notices[0]).toMatchObject({ run_title: "N", author_name: "Admin" });

    // No price configured -> no invented money
    await ctx.env.DB.exec("UPDATE user_profiles SET gpu_seconds = 7200 WHERE role = 'admin'");
    expect((await overview()).summary.cost.estimated).toBeNull();
    const price = (b: object, cookie = admin.cookie) =>
      ctx.request("/api/v1/admin/settings", { cookie, method: "PATCH", body: b });
    expect((await price({ gpu_hour_rate: 1.5 }, bob.cookie)).status).toBe(403);
    expect((await price({ gpu_hour_rate: "1.5" })).status).toBe(400);
    expect((await price({ gpu_hour_rate: 1.5, cost_currency: "CNY", cost_basis: "按量价" })).status).toBe(200);
    const s = (await overview()).summary;
    expect(s.cost).toEqual({ gpu_hour_rate: 1.5, currency: "CNY", basis: "按量价", estimated: 3 });
    expect(s.registration_mode).toBe("open"); // price change leaves other settings alone
    expect((await price({ gpu_hour_rate: null })).status).toBe(200);
    expect((await overview()).summary.cost.estimated).toBeNull();

    // Per-GPU pricing: validates input, matches exact/longest substring, tracks unpriced hours
    expect((await price({ gpu_rates: "bad" })).status).toBe(400);
    expect((await price({ gpu_rates: { "NVIDIA L4": -1 } })).status).toBe(400);
    expect(
      (
        await price({
          gpu_rates: {
            "NVIDIA A100-SXM4-40GB": 8,
            "NVIDIA L4": 2.5,
            "RTX 4070 Ti": 1.2,
            "RTX 4070 Ti SUPER": 1.5,
          },
          cost_currency: "CNY",
          cost_basis: "国内云租参考价",
        })
      ).status,
    ).toBe(200);

    // Insert three nodes with distinct GPUs and finish leases so the trigger populates run_usage by gpu_name
    // Still in the future when the test runs: the trigger only lets a lease that has not expired finish.
    const at = (hours: number) => new Date(Math.ceil(Date.now() / 3_600_000 + 24 + hours) * 3_600_000).toISOString();
    const [now, oneHourLater, twoHoursLater] = [at(0), at(1), at(2)];
    await ctx.env.DB.batch([
      ctx.env.DB.prepare(
        `INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, gpu_name, roles_json, capabilities_json, last_seen_at, created_at)
         VALUES ('n-a100', ?1, 'a100', 'fp-a100', 'NVIDIA A100-SXM4-40GB', '["learner"]', '{}', ?2, ?2),
                ('n-4070s', ?1, '4070s', 'fp-4070s', 'NVIDIA GeForce RTX 4070 Ti SUPER', '["actor"]', '{}', ?2, ?2),
                ('n-3090', ?1, '3090', 'fp-3090', 'NVIDIA GeForce RTX 3090', '["actor"]', '{}', ?2, ?2)`,
      ).bind(admin.user.id, now),
      ctx.env.DB.prepare(
        `INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, payload_json, leased_at, heartbeat_at, expires_at)
         VALUES ('l-a100', ?1, 'n-a100', ?2, 'learner', 'leased', '{}', ?3, ?4, ?4),
                ('l-4070s', ?1, 'n-4070s', ?2, 'actor', 'leased', '{}', ?3, ?5, ?5),
                ('l-3090', ?1, 'n-3090', ?2, 'actor', 'leased', '{}', ?3, ?4, ?4)`,
      ).bind(runId, admin.user.id, now, oneHourLater, twoHoursLater),
    ]);
    await ctx.env.DB.batch([
      ctx.env.DB.prepare(`UPDATE task_leases SET status = 'completed', completed_at = ?1 WHERE id IN ('l-a100', 'l-3090')`).bind(oneHourLater),
      ctx.env.DB.prepare(`UPDATE task_leases SET status = 'completed', completed_at = ?1 WHERE id = 'l-4070s'`).bind(twoHoursLater),
    ]);

    const runDetail = await detail();
    // The swimlanes show what finished in the last half hour, and which of it was wasted.
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    await ctx.env.DB.batch([["l-old", "completed", 31], ["l-done", "completed", 5], ["l-lost", "expired", 3]].map(([id, status, minutes]) => ctx.env.DB.prepare(
      `INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, payload_json, leased_at, heartbeat_at, expires_at, completed_at, model_round)
       VALUES (?1, ?2, 'n-3090', ?3, 'actor', ?4, '{}', ?5, ?6, ?6, ?6, 7)`).bind(id, runId, admin.user.id, status, ago(40), ago(minutes as number))));
    expect((await detail()).recent_tasks.filter((t: any) => t.leased_at < ago(0) && t.id.startsWith("l-")).map((t: any) => [t.id, t.node_name, t.wasted])).toEqual([["l-lost", "3090", 1], ["l-done", "3090", 0]]);
    // 1h A100 @ 8 + 2h 4070 Ti SUPER @ 1.5 = 11.0 CNY; 1h 3090 unpriced
    expect(runDetail.usage.cost).toEqual({
      gpu_hour_rate: null,
      currency: "CNY",
      basis: "国内云租参考价",
      estimated: 11,
      unpriced_seconds: 3600,
    });
    expect(runDetail.usage.by_gpu).toEqual([
      { gpu_name: "NVIDIA A100-SXM4-40GB", leases: 1, seconds: expect.closeTo(3600, 1), rate: 8, estimated: 8 },
      { gpu_name: "NVIDIA GeForce RTX 4070 Ti SUPER", leases: 1, seconds: expect.closeTo(7200, 1), rate: 1.5, estimated: 3 },
      { gpu_name: "NVIDIA GeForce RTX 3090", leases: 1, seconds: expect.closeTo(3600, 1), rate: null, estimated: null },
    ]);
    expect((await overview()).summary.cost).toEqual({
      gpu_hour_rate: null,
      currency: "CNY",
      basis: "国内云租参考价",
      estimated: 11,
      unpriced_seconds: 3600,
    });
  });

  it("lets admin keys manage but never run tasks or mint keys, and records which key acted", async () => {
    const ctx = createTestEnv();
    const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { registration_mode: "open" } });
    const bob = await ctx.signupAndLogin("bob@tengen.local", { name: "Bob" });
    const mint = (cookie: string, body: object) => ctx.request("/api/v1/account/keys", { cookie, body });

    // Only an admin may mint one; expiry is mandatory and bounded
    expect((await mint(bob.cookie, { kind: "admin", name: "x" })).status).toBe(403);
    expect((await mint(admin.cookie, { kind: "root", name: "x" })).status).toBe(400);
    for (const days of [0, 366, 1.5, "30"]) {
      expect((await mint(admin.cookie, { kind: "admin", expires_in_days: days })).status).toBe(400);
    }
    const minted = await mint(admin.cookie, { kind: "admin", name: "agent" });
    expect(minted.status).toBe(201);
    const { id, key, permissions, expires_at } = (await minted.json()) as any;
    expect(permissions).toEqual({ admin: ["manage"] });
    const ttlDays = (new Date(expires_at).getTime() - Date.now()) / 86_400_000;
    expect(ttlDays).toBeGreaterThan(89);
    expect(ttlDays).toBeLessThan(91);
    const workerKey = ((await (await mint(admin.cookie, { name: "gpu" })).json()) as { key: string }).key;

    const node = { node_name: "n", machine_fingerprint: "f", roles: ["actor"], capabilities: { client_version: 3 } };
    const nodeId = ((await (await ctx.request("/api/v1/nodes/register", { key: workerKey, body: node })).json()) as { node_id: string })
      .node_id;

    // Every admin operation works with the admin key, none with a worker key
    const run = await ctx.request("/api/v1/admin/runs", { key, body: { title: "A", game: "go9", arm: "mini" } });
    expect(run.status).toBe(201);
    const created = ((await run.json()) as { run: { id: string; milestone_interval: number } }).run;
    expect(created.milestone_interval).toBe(16);
    const runId = created.id;
    const ops: [string, string, object | undefined, number][] = [
      ["GET", "/api/v1/admin/state", undefined, 200],
      ["GET", "/api/v1/admin/audit", undefined, 200],
      ["PATCH", "/api/v1/admin/settings", { registration_mode: "approval" }, 200],
      ["PATCH", `/api/v1/admin/runs/${runId}`, { status: "paused", milestone_interval: 8 }, 200],
      ["POST", `/api/v1/admin/runs/${runId}/notices`, { body: "暂停检查数据。" }, 201],
      ["POST", "/api/v1/admin/invites", { note: "n" }, 201],
      ["POST", `/api/v1/admin/users/${bob.user.id}/approve`, { approval_status: "approved" }, 200],
      ["POST", `/api/v1/admin/nodes/${nodeId}/quarantine`, { quarantined: true }, 200],
      // No form guards an agent's input, so wrong targets and values must not look like success
      ["PATCH", "/api/v1/admin/runs/run_nope", { status: "paused" }, 404],
      ["PATCH", `/api/v1/admin/runs/${runId}`, { priority: "high" }, 400],
      ["PATCH", `/api/v1/admin/runs/${runId}`, { milestone_interval: 0 }, 400],
      ["PATCH", `/api/v1/admin/runs/${runId}`, { config_overrides: { root_buf_cap: "big" } }, 400],
      ["PATCH", `/api/v1/admin/runs/${runId}`, { config_overrides: { root_buffer_cap: 1000 } }, 400],
      ["PATCH", `/api/v1/admin/runs/${runId}`, { config_overrides: [1] }, 400],
      ["POST", "/api/v1/admin/users/nope/approve", {}, 404],
      ["POST", "/api/v1/admin/nodes/nope/quarantine", {}, 404],
      ["POST", "/api/v1/admin/runs", { game: "chess", arm: "mini" }, 400],
      ["POST", "/api/v1/admin/runs", { game: "go9", arm: "mini", target_rounds: "many" }, 400],
    ];
    for (const [method, path, body, status] of ops) {
      expect([path, (await ctx.request(path, { key: workerKey, method, body })).status]).toEqual([path, 403]);
      expect([path, (await ctx.request(path, { key, method, body })).status]).toEqual([path, status]);
    }
    expect(await ctx.env.DB.prepare("SELECT milestone_interval FROM training_runs WHERE id=?").bind(runId).first("milestone_interval")).toBe(8);
    const patch = await ctx.env.DB.prepare("SELECT detail_json FROM audit_log WHERE action='admin.run.patch' AND target_id=?").bind(runId).first<string>("detail_json");
    expect(JSON.parse(patch!)).toEqual({ status: "paused", milestone_interval: 8 });

    // Overrides merge into what the run already has; null drops one
    const overrides = async (body: object) => {
      expect((await ctx.request(`/api/v1/admin/runs/${runId}`, { key, method: "PATCH", body: { config_overrides: body } })).status).toBe(200);
      return JSON.parse((await ctx.env.DB.prepare("SELECT config_overrides_json FROM training_runs WHERE id=?").bind(runId).first<string>("config_overrides_json"))!);
    };
    expect(await overrides({ root_buf_cap: 1_500_000, compile_eval: "off" })).toEqual({ root_buf_cap: 1_500_000, compile_eval: "off" });
    expect(await overrides({ compile_eval: null, n_evals_full: 64 })).toEqual({ root_buf_cap: 1_500_000, n_evals_full: 64 });
    expect(await ctx.env.DB.prepare("SELECT milestone_interval FROM training_runs WHERE id=?").bind(runId).first("milestone_interval")).toBe(8);

    // An admin key cannot act as a worker, nor create or revoke keys
    expect((await ctx.request("/api/v1/nodes/register", { key, body: node })).status).toBe(403);
    expect((await ctx.request("/api/v1/tasks/lease", { key, body: { node_id: "n", roles: ["actor"], games: [] } })).status).toBe(403);
    expect((await ctx.request("/api/v1/account/keys", { key, body: { kind: "admin" } })).status).toBe(403);
    expect((await ctx.request(`/api/v1/account/keys/${id}`, { key, method: "DELETE" })).status).toBe(403);

    // The log tells the agent's key apart from the admin's own browser session
    const audit = async (q = "") =>
      ((await (await ctx.request(`/api/v1/admin/audit${q}`, { cookie: admin.cookie })).json()) as any).entries as any[];
    const entries = await audit();
    const find = (action: string) => entries.find((e) => e.action === action);
    expect(find("admin.run.create")).toMatchObject({ actor_name: "Admin", actor_key_id: id, actor_key_name: "agent" });
    expect(find("account.key.create")).toMatchObject({ actor_name: "Admin", actor_key_id: null });
    expect(await audit(`?limit=1&before=${entries[0].id}`)).toEqual([entries[1]]);
    expect((await ctx.request("/api/v1/admin/audit?limit=999", { key })).status).toBe(400);

    // Suspending the owner disables the key at once; the browser session can still undo it
    const setOwner = (approval_status: string) =>
      ctx.request(`/api/v1/admin/users/${admin.user.id}/approve`, { cookie: admin.cookie, body: { approval_status } });
    await setOwner("suspended");
    expect((await ctx.request("/api/v1/admin/state", { key })).status).toBe(403);
    expect((await setOwner("approved")).status).toBe(200);
    expect((await ctx.request("/api/v1/admin/state", { key })).status).toBe(200);

    // Revoked keys stop working immediately
    await ctx.request(`/api/v1/account/keys/${id}`, { cookie: admin.cookie, method: "DELETE" });
    expect((await ctx.request("/api/v1/admin/state", { key })).status).toBe(401);
    expect((await audit())[0]).toMatchObject({ action: "account.key.revoke", target_id: id });
  });

  it("lets only pending accounts redeem an invite, so suspended ones cannot reinstate themselves", async () => {
    const ctx = createTestEnv();
    const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
    const bob = await ctx.signupAndLogin("bob@tengen.local", { name: "Bob" });
    const invite = ((await (
      await ctx.request("/api/v1/admin/invites", { cookie: admin.cookie, body: { max_uses: 5, grants_learn: true } })
    ).json()) as { code: string }).code;
    const redeem = () => ctx.request("/api/v1/account/redeem-invite", { cookie: bob.cookie, body: { code: invite } });
    const setBob = (approval_status: string) =>
      ctx.request(`/api/v1/admin/users/${bob.user.id}/approve`, { cookie: admin.cookie, body: { approval_status } });
    const state = async () => {
      const s = (await (await ctx.request("/api/v1/admin/state", { cookie: admin.cookie })).json()) as any;
      const u = s.users.find((x: any) => x.id === bob.user.id);
      return [u.approval_status, u.can_learn, s.invites[0].used_count];
    };

    for (const status of ["suspended", "rejected", "approved"]) {
      await setBob(status);
      expect((await redeem()).status).toBe(403);
      expect(await state()).toEqual([status, 0, 0]);
    }
    await setBob("pending");
    expect((await redeem()).status).toBe(200);
    expect(await state()).toEqual(["approved", 1, 1]);
  });

  it("refuses every API route, including signed blobs, when the signing secret is missing or weak", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const secret of ["", "too-short"]) {
      const ctx = createTestEnv({ BETTER_AUTH_SECRET: secret });
      for (const path of ["/api/v1/dashboard/overview", "/api/v1/blobs/x?op=get&exp=9999999999&sig=00"]) {
        const res = await ctx.request(path);
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "internal_error" });
      }
    }
    log.mockRestore();
  });

  it("redirects http to https only when the public URL is https", async () => {
    const prod = createTestEnv({ BETTER_AUTH_URL: "https://tengen.example" });
    for (const [method, path] of [
      ["GET", "/connect?code=AB-12"],
      ["POST", "/api/v1/tasks/lease"],
    ] as const) {
      const http = await worker.fetch(new Request(`http://tengen.example${path}`, { method }), prod.env);
      expect(http.status).toBe(308);
      expect(http.headers.get("location")).toBe(`https://tengen.example${path}`);
    }
    const https = await worker.fetch(new Request("https://tengen.example/connect"), prod.env);
    expect(https.status).toBe(200);

    const local = createTestEnv();
    expect((await local.request("/connect")).status).toBe(200);
  });

  it("keeps unknown and malformed routes on the same status codes", async () => {
    const ctx = createTestEnv();
    const admin = await ctx.signupAndLogin("admin@tengen.local");
    const status = async (path: string, opts = {}) => (await ctx.request(path, opts)).status;
    expect(await status("/api/v1/nope")).toBe(401);
    expect(await status("/api/v1/nope", { cookie: admin.cookie })).toBe(404);
    expect(await status("/api/v1/admin/nope", { cookie: admin.cookie })).toBe(404);
    expect(await status("/api/v1/runs/")).toBe(400);
    expect(await status("/api/v1/runs/a%2Fb")).toBe(400);
    expect(await status("/api/v1/runs/run_nope")).toBe(404);
    expect(await status("/api/v1/runs/run_nope/metrics/1/9")).toBe(404);
    expect(await status("/api/v1/runs/run_nope/metrics/1/x")).toBe(400);
    expect(await status("/api/v1/runs/run_nope/timing")).toBe(404);
    expect(await status("/api/v1/runs/run_nope/games")).toBe(404);
    expect(await status("/api/v1/runs/run_nope/games/1")).toBe(404);
    expect(await status("/api/v1/runs/run_nope/games/x")).toBe(400);
    expect(await status("/api/v1/blobs/a/b.pt", { method: "POST" })).toBe(405);
    expect(await status("/api/v1/blobs/a/b.pt?op=get&exp=1&sig=00")).toBe(403);
  });

  it("disables first-user bootstrap when configured and verifies email + password reset via Resend", async () => {
    const sent: Array<{ to: string[]; from: string; subject: string; text: string }> = [];
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (url === "https://api.resend.com/emails") {
        sent.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ id: `email_${sent.length}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return origFetch(input, init);
    });

    try {
      const ctx = createTestEnv({
        ADMIN_EMAIL: "owner@example.com",
        BOOTSTRAP_FIRST_USER_ADMIN: "false",
        REQUIRE_EMAIL_VERIFICATION: "true",
        RESEND_API_KEY: "re_test_key",
        GITHUB_CLIENT_ID: "gh_id",
        GITHUB_CLIENT_SECRET: "gh_secret",
      });

      const metaRes = await ctx.request("/api/v1/auth-meta");
      expect(metaRes.status).toBe(200);
      expect(await metaRes.json()).toEqual({
        registration_mode: "approval",
        providers: ["github"],
        bootstrap_pending: false,
        email_verification_required: true,
      });

      // Random first user must NOT become admin when BOOTSTRAP_FIRST_USER_ADMIN is false
      const firstSignup = await ctx.request("/api/auth/sign-up/email", {
        body: { email: "alice@example.com", password: "password-1234", name: "Alice" },
      });
      expect(firstSignup.status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0].from).toBe("Tengen Hub <noreply@notifications.atoma.one>");
      expect(sent[0].to).toEqual(["alice@example.com"]);

      // Unverified login is rejected before email verification
      const unverifiedLogin = await ctx.request("/api/auth/sign-in/email", {
        body: { email: "alice@example.com", password: "password-1234" },
      });
      expect(unverifiedLogin.status).toBe(403);

      // Visiting verification URL from Resend payload verifies email
      const verifyMatch = sent[0].text.match(/https?:\/\/[^\s]+/);
      expect(verifyMatch).not.toBeNull();
      const verifyUrl = new URL(verifyMatch![0]);
      const verifyRes = await ctx.request(verifyUrl.pathname + verifyUrl.search, { method: "GET" });
      expect([200, 302]).toContain(verifyRes.status);

      const aliceLogin = await ctx.request("/api/auth/sign-in/email", {
        body: { email: "alice@example.com", password: "password-1234" },
      });
      expect(aliceLogin.status).toBe(200);
      const aliceCookie = aliceLogin.headers.get("set-cookie")?.split(";")[0] ?? "";
      const aliceMe = (await (await ctx.request("/api/v1/me", { cookie: aliceCookie })).json()) as any;
      expect(aliceMe.user.role).toBe("contributor");
      expect(aliceMe.user.approval_status).toBe("pending");

      // Password reset sends a Resend email cleanly
      const resetReq = await ctx.request("/api/auth/request-password-reset", {
        body: { email: "alice@example.com", redirectTo: "http://127.0.0.1:8787/connect" },
      });
      expect(resetReq.status).toBe(200);
      expect(sent).toHaveLength(2);
      expect(sent[1].subject).toContain("重置");

      // Configured ADMIN_EMAIL still auto-promotes to admin
      await ctx.request("/api/auth/sign-up/email", {
        body: { email: "owner@example.com", password: "password-1234", name: "Owner" },
      });
      const adminVerifyUrl = new URL(sent[2].text.match(/https?:\/\/[^\s]+/)![0]);
      await ctx.request(adminVerifyUrl.pathname + adminVerifyUrl.search, { method: "GET" });
      const adminLogin = await ctx.request("/api/auth/sign-in/email", {
        body: { email: "owner@example.com", password: "password-1234" },
      });
      expect(adminLogin.status).toBe(200);
      const adminCookie = adminLogin.headers.get("set-cookie")?.split(";")[0] ?? "";
      const adminMe = (await (await ctx.request("/api/v1/me", { cookie: adminCookie })).json()) as any;
      expect(adminMe.user.role).toBe("admin");
      expect(adminMe.user.approval_status).toBe("approved");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("hot-patches active runs in place without epoch rollback while preserving in-flight shard overrides", async () => {
    const ctx = createTestEnv();
    const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
    const learnerKey = (await (await ctx.request("/api/v1/account/keys", { cookie: admin.cookie, body: { name: "l" } })).json() as any).key;
    const learnerId = (await (await ctx.request("/api/v1/nodes/register", {
      key: learnerKey, body: { node_name: "learner-a", machine_fingerprint: "fp-la", roles: ["learner"], capabilities: { client_version: 10 } },
    })).json() as any).node_id;
    const legacyLearnerId = (await (await ctx.request("/api/v1/nodes/register", {
      key: learnerKey, body: { node_name: "learner-v9", machine_fingerprint: "fp-lv9", roles: ["learner"], capabilities: { client_version: 9 } },
    })).json() as any).node_id;
    const actorId = (await (await ctx.request("/api/v1/nodes/register", {
      key: learnerKey, body: { node_name: "actor-a", machine_fingerprint: "fp-aa", roles: ["actor"], capabilities: { client_version: 10 } },
    })).json() as any).node_id;
    const actorId2 = (await (await ctx.request("/api/v1/nodes/register", {
      key: learnerKey, body: { node_name: "actor-b", machine_fingerprint: "fp-ab", roles: ["actor"], capabilities: { client_version: 10 } },
    })).json() as any).node_id;

    const run = (await (await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: {
        title: "HotPatch", game: "xiangqi", arm: "XQ_b6c512",
        samples_per_round: 65536, reuse: 4, milestone_interval: 100, target_rounds: 0, max_model_lag_rounds: 32,
        config_overrides: { n_evals_full: 32, root_buf_cap: 250000 },
      },
    })).json() as any).run;

    const leaseTask = async (nodeId: string, role: string, sessions: any[] = []) => {
      const res = await ctx.request("/api/v1/tasks/lease", {
        key: learnerKey, body: { node_id: nodeId, roles: [role], games: [], live_sessions: sessions },
      });
      expect(res.status).toBe(200);
      return (await res.json() as any).lease;
    };

    // Guard against hot-patching a live v9 learner session or an active initial v9 learn lease.
    await ctx.env.DB.prepare("UPDATE training_runs SET session_id='v9_sess', session_node=? WHERE id=?").bind(legacyLearnerId, run.id).run();
    const v9Guard = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie, method: "PATCH", body: { samples_per_round: 32768 },
    });
    expect(v9Guard.status).toBe(409);
    expect(await v9Guard.json()).toEqual({ error: "learner_client_upgrade_required" });
    await ctx.env.DB.prepare("UPDATE training_runs SET session_id=NULL, session_node=NULL WHERE id=?").bind(run.id).run();

    // First in-flight v9 learn lease (before session_id is recorded) also blocks hot-patching.
    const v9FirstLearn = await leaseTask(legacyLearnerId, "learner");
    const v9LeaseGuard = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie, method: "PATCH", body: { max_model_lag_rounds: 8 },
    });
    expect(v9LeaseGuard.status).toBe(409);
    expect(await v9LeaseGuard.json()).toEqual({ error: "learner_client_upgrade_required" });
    await ctx.env.DB.prepare("UPDATE task_leases SET status='expired', payload_json='{}' WHERE id=?").bind(v9FirstLearn.lease_id).run();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id=NULL WHERE id=?").bind(legacyLearnerId).run();

    // Advance round 0 -> 1 so a live v10 session exists and resume_requested_at is settled/recent.
    const l1 = await leaseTask(learnerId, "learner");
    const sessId = "sess_warm_1";
    const sess = [{ run_id: run.id, epoch: 0, round: 1, session_id: sessId }];
    await upload(ctx, { key: learnerKey, nodeId: learnerId }, l1.lease_id, "actor_model", "m1");
    await upload(ctx, { key: learnerKey, nodeId: learnerId }, l1.lease_id, "resume", "res1");
    expect((await ctx.request(`/api/v1/tasks/${l1.lease_id}/complete`, {
      key: learnerKey,
      body: {
        node_id: learnerId,
        report: { kind: "learn_done", session_id: sessId, shard_verdicts: [], rows_added: 0, samples_trained: 0 },
      },
    })).status).toBe(200);

    // Lease an in-flight actor shard under old overrides BEFORE hot-patching.
    const oldActorLease = await leaseTask(actorId, "actor");
    expect(oldActorLease.payload.config_overrides).toEqual({ n_evals_full: 32, root_buf_cap: 250000 });

    // Validation & target_rounds boundary checks on PATCH /api/v1/admin/runs/:id
    for (const bad of [
      { unknown_field: 1 },
      { samples_per_round: 0 },
      { samples_per_round: 511 },
      { reuse: 0 },
      { target_rounds: -1 },
      { max_model_lag_rounds: -1 },
      { config_overrides: { root_buf_cap: 8 } },
    ]) {
      expect((await ctx.request(`/api/v1/admin/runs/${run.id}`, { cookie: admin.cookie, method: "PATCH", body: bad })).status).toBe(400);
    }
    const doneTarget = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie, method: "PATCH", body: { target_rounds: 1 },
    });
    expect(doneTarget.status).toBe(409);
    expect(await doneTarget.json()).toEqual({ error: "target_rounds_already_reached" });

    // verify_eval (role='learner') must NOT be counted as an in-flight learn_round against target_rounds = 2.
    await ctx.env.DB.prepare(
      "INSERT INTO task_leases (id, run_id, node_id, user_id, role, task_kind, status, milestone, payload_json, leased_at, heartbeat_at, expires_at, driver) VALUES ('l_ve', ?, ?, ?, 'learner', 'verify_eval', 'leased', 1, '{\"kind\":\"verify_eval\"}', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z', '2099-12-05T00:00:00Z', 'pytorch')",
    ).bind(run.id, learnerId, (await ctx.env.DB.prepare("SELECT user_id FROM worker_nodes WHERE id=?").bind(learnerId).first<string>("user_id"))!).run();
    const okTarget = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie, method: "PATCH", body: { target_rounds: 2 },
    });
    expect(okTarget.status).toBe(200);
    await ctx.request(`/api/v1/admin/runs/${run.id}`, { cookie: admin.cookie, method: "PATCH", body: { target_rounds: 0 } });
    await ctx.env.DB.prepare("DELETE FROM task_leases WHERE id='l_ve'").run();

    // Lease a learn_round BEFORE hot-patching (round 1 -> 2 with upload_resume=false, samples=65536).
    const bootstrapPreShard = await leaseTask(actorId2, "actor");
    await upload(ctx, { key: learnerKey, nodeId: actorId2 }, bootstrapPreShard.lease_id, "shard", "sh_r2");
    await ctx.request(`/api/v1/tasks/${bootstrapPreShard.lease_id}/complete`, {
      key: learnerKey,
      body: { node_id: actorId2, report: { kind: "self_play_done", epoch: 0, model_rounds: [1], evals_spent: 100, games_count: 1, rows_count: 20000 } },
    });
    const inFlightLearn = await leaseTask(learnerId, "learner", sess);
    expect(inFlightLearn.payload.upload_resume).toBe(false);
    // Simulate upload_resume=true and leased_at before patch to prove learn_done preserves config_patched_at's 1970 marker.
    await ctx.env.DB.prepare("UPDATE task_leases SET leased_at='2020-01-01T00:00:00.000Z', payload_json=json_set(payload_json, '$.upload_resume', json('true')) WHERE id=?")
      .bind(inFlightLearn.lease_id).run();

    // Hot-patch run parameters + config_overrides while BOTH actor and learner are in flight.
    const patchRes = await ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: {
        samples_per_round: 32768,
        reuse: 2,
        target_rounds: 500,
        max_model_lag_rounds: 16,
        config_overrides: { root_buf_cap: 0, n_evals_full: 64 },
      },
    });
    expect(patchRes.status).toBe(200);

    // Setting target_rounds <= current_round + 1 while round 2 learner is active is rejected cleanly.
    expect((await ctx.request(`/api/v1/admin/runs/${run.id}`, { cookie: admin.cookie, method: "PATCH", body: { target_rounds: 2 } })).status).toBe(409);

    // Complete the pre-patch learn_round with its old 65536 sample budget (> new 32768) -> must succeed (H1) and keep resume_requested_at at 1970 (H4).
    await upload(ctx, { key: learnerKey, nodeId: learnerId }, inFlightLearn.lease_id, "actor_model", "m2");
    await upload(ctx, { key: learnerKey, nodeId: learnerId }, inFlightLearn.lease_id, "resume", "res2");
    const rInFlight = await ctx.request(`/api/v1/tasks/${inFlightLearn.lease_id}/complete`, {
      key: learnerKey,
      body: {
        node_id: learnerId,
        report: {
          kind: "learn_done", session_id: sessId, rows_added: 20000, samples_trained: 65536,
          shard_verdicts: [{ shard_id: bootstrapPreShard.lease_id, outcome: "ingested", games_skipped: 0, reason: null, log_e: null, evals_verified: 100, games_verified: 1, outcomes: [{ model_round: 1, rule: "standard", first_wins: 0, draws: 1, second_wins: 0 }] }],
        },
      },
    });
    expect(rInFlight.status, await rInFlight.clone().text()).toBe(200);

    const updated = await ctx.env.DB.prepare("SELECT epoch, session_id, samples_per_round, reuse, target_rounds, max_model_lag_rounds, resume_requested_at, config_overrides_json FROM training_runs WHERE id=?")
      .bind(run.id).first<any>();
    expect(updated).toMatchObject({
      epoch: 0,
      session_id: sessId,
      samples_per_round: 32768,
      reuse: 2,
      target_rounds: 500,
      max_model_lag_rounds: 16,
      resume_requested_at: "1970-01-01T00:00:00.000Z",
    });
    expect(JSON.parse(updated.config_overrides_json)).toEqual({ n_evals_full: 64, root_buf_cap: 0 });

    // Complete the pre-patch actor shard AFTER the hot-patch.
    await upload(ctx, { key: learnerKey, nodeId: actorId }, oldActorLease.lease_id, "shard", "sh_old");
    expect((await ctx.request(`/api/v1/tasks/${oldActorLease.lease_id}/complete`, {
      key: learnerKey,
      body: {
        node_id: actorId,
        report: {
          kind: "self_play_done", epoch: 0, model_rounds: [1],
          evals_spent: oldActorLease.payload.target_evals, games_count: 10, rows_count: 20000,
        },
      },
    })).status).toBe(200);

    // New actor lease sees the NEW overrides.
    const newActorLease = await leaseTask(actorId, "actor");
    expect(newActorLease.payload.config_overrides).toEqual({ n_evals_full: 64, root_buf_cap: 0 });
    await upload(ctx, { key: learnerKey, nodeId: actorId }, newActorLease.lease_id, "shard", "sh_new");
    expect((await ctx.request(`/api/v1/tasks/${newActorLease.lease_id}/complete`, {
      key: learnerKey,
      body: {
        node_id: actorId,
        report: {
          kind: "self_play_done", epoch: 0, model_rounds: [2],
          evals_spent: newActorLease.payload.target_evals, games_count: 10, rows_count: 20000,
        },
      },
    })).status).toBe(200);

    // Next learn_round preserves warm session_id, triggers upload_resume=true, carries NEW run overrides,
    // AND attaches the original overrides on the already-pending shard (plus verify via prefetch).
    const sess2 = [{ run_id: run.id, epoch: 0, round: 2, session_id: sessId }];
    const l3 = await leaseTask(learnerId, "learner", sess2);
    expect(l3.payload.session_id).toBe(sessId);
    expect(l3.payload.upload_resume).toBe(true);
    expect(l3.payload.config_overrides).toEqual({ n_evals_full: 64, root_buf_cap: 0 });
    expect(l3.payload.run).toMatchObject({ samples_per_round: 32768, reuse: 2, target_rounds: 500, max_model_lag_rounds: 16 });
    const sh1 = l3.payload.shards.find((s: any) => s.shard_id === oldActorLease.lease_id);
    const sh2 = l3.payload.shards.find((s: any) => s.shard_id === newActorLease.lease_id);
    expect(sh1.config_overrides).toEqual({ n_evals_full: 32, root_buf_cap: 250000 });
    expect(sh2.config_overrides).toEqual({ n_evals_full: 64, root_buf_cap: 0 });

    // Confirm prefetch also includes per-shard config_overrides for queued pending shards.
    const preActor = await leaseTask(actorId, "actor");
    await upload(ctx, { key: learnerKey, nodeId: actorId }, preActor.lease_id, "shard", "sh_pre");
    await ctx.request(`/api/v1/tasks/${preActor.lease_id}/complete`, {
      key: learnerKey,
      body: {
        node_id: actorId,
        report: { kind: "self_play_done", epoch: 0, model_rounds: [2], evals_spent: preActor.payload.target_evals, games_count: 5, rows_count: 1000 },
      },
    });
    const pf = await ctx.request(`/api/v1/tasks/${l3.lease_id}/prefetch`, {
      key: learnerKey, body: { node_id: learnerId },
    });
    expect(pf.status).toBe(200);
    const pfJson = (await pf.json()) as any;
    expect(pfJson.shards).toHaveLength(1);
    expect(pfJson.shards[0].shard_id).toBe(preActor.lease_id);
    expect(pfJson.shards[0].config_overrides).toEqual({ n_evals_full: 64, root_buf_cap: 0 });

    // Completing round 3 with lag=0 retires actor_model rounds <= 1 (verifying H6 range retirement).
    await ctx.request(`/api/v1/admin/runs/${run.id}`, { cookie: admin.cookie, method: "PATCH", body: { max_model_lag_rounds: 0 } });
    await upload(ctx, { key: learnerKey, nodeId: learnerId }, l3.lease_id, "actor_model", "m3");
    await upload(ctx, { key: learnerKey, nodeId: learnerId }, l3.lease_id, "resume", "res3");
    expect((await ctx.request(`/api/v1/tasks/${l3.lease_id}/complete`, {
      key: learnerKey,
      body: {
        node_id: learnerId,
        report: {
          kind: "learn_done", session_id: sessId, rows_added: 40000, samples_trained: 32768,
          shard_verdicts: l3.payload.shards.map((s: any) => ({
            shard_id: s.shard_id, outcome: "ingested", games_skipped: 0, reason: null, log_e: null, evals_verified: s.evals_spent, games_verified: s.games_count,
            outcomes: [{ model_round: s.model_round, rule: "standard", first_wins: s.games_count, draws: 0, second_wins: 0 }],
          })),
        },
      },
    })).status).toBe(200);
    const retired = await ctx.env.DB.prepare("SELECT round FROM uploads WHERE run_id=? AND kind='actor_model' AND retired_at IS NOT NULL ORDER BY round").bind(run.id).all<any>();
    expect(retired.results.map((r) => r.round)).toEqual([1]);
  });

  it("validates SWA config overrides and gates them on client_version >= 15", async () => {
    const ctx = createTestEnv();
    const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
    const workerKey = ((await (
      await ctx.request("/api/v1/account/keys", { cookie: admin.cookie, body: { name: "w" } })
    ).json()) as any).key;
    const run = ((await (await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { title: "SwaRun", game: "xiangqi", arm: "XQ_b6c512" },
    })).json()) as any).run;

    const patchOverrides = (config_overrides: Record<string, unknown>) =>
      ctx.request(`/api/v1/admin/runs/${run.id}`, { cookie: admin.cookie, method: "PATCH", body: { config_overrides } });
    const readOverrides = async () =>
      JSON.parse((await ctx.env.DB.prepare("SELECT config_overrides_json FROM training_runs WHERE id=?").bind(run.id).first<string>("config_overrides_json"))!);

    // Basic value validation and cross-field consistency reject with 400 before version gating.
    for (const bad of [
      { swa_scale: -1 },
      { swa_scale: 1.5 },
      { swa_scale: "24" },
      { swa_scale: true },
      { publish_swa_actor: "true" },
      { publish_swa_actor: "ON" },
      { publish_swa_actor: "" },
      { publish_swa_actor: true },
      { publish_swa_actor: "on" },
      { swa_scale: 0, publish_swa_actor: "on" },
    ]) {
      expect((await patchOverrides(bad)).status).toBe(400);
    }

    // Setting SWA overrides requires min_client_version >= 15 so v14 workers never reject the run.
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 14 } });
    const needMin15 = await patchOverrides({ swa_scale: 24 });
    expect(needMin15.status).toBe(409);
    expect(await needMin15.json()).toEqual({ error: "client_upgrade_required" });
    const needMin15Off = await patchOverrides({ publish_swa_actor: "off" });
    expect(needMin15Off.status).toBe(409);
    expect(await needMin15Off.json()).toEqual({ error: "client_upgrade_required" });

    // Register a v14 learner and a v15 learner, then raise min_client_version to 15.
    const v14Id = ((await (await ctx.request("/api/v1/nodes/register", {
      key: workerKey, body: { node_name: "learn-v14", machine_fingerprint: "fp-l14", roles: ["learner"], capabilities: { client_version: 14 } },
    })).json()) as any).node_id;
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 15 } });
    const v15Id = ((await (await ctx.request("/api/v1/nodes/register", {
      key: workerKey, body: { node_name: "learn-v15", machine_fingerprint: "fp-l15", roles: ["learner"], capabilities: { client_version: 15 } },
    })).json()) as any).node_id;

    // Active v14 learner session blocks v15 SWA overrides, while existing v10 overrides remain allowed.
    await ctx.env.DB.prepare("UPDATE training_runs SET session_id='s14', session_node=? WHERE id=?").bind(v14Id, run.id).run();
    const v14Blocked = await patchOverrides({ swa_scale: 24 });
    expect(v14Blocked.status).toBe(409);
    expect(await v14Blocked.json()).toEqual({ error: "learner_client_upgrade_required" });
    expect((await patchOverrides({ n_evals_full: 64 })).status).toBe(200);

    // Once active learner is on v15, staged swa_scale -> publish_swa_actor works and enforces merged invariants.
    await ctx.env.DB.prepare("UPDATE training_runs SET session_id='s15', session_node=? WHERE id=?").bind(v15Id, run.id).run();
    expect((await patchOverrides({ swa_scale: 24 })).status).toBe(200);
    expect((await patchOverrides({ publish_swa_actor: "on" })).status).toBe(200);
    expect(await readOverrides()).toEqual({ n_evals_full: 64, swa_scale: 24, publish_swa_actor: "on" });

    // Cannot disable or drop swa_scale while publish_swa_actor stays "on".
    expect((await patchOverrides({ swa_scale: 0 })).status).toBe(400);
    expect((await patchOverrides({ swa_scale: null })).status).toBe(400);
    expect(await readOverrides()).toEqual({ n_evals_full: 64, swa_scale: 24, publish_swa_actor: "on" });

    // Turning publish_swa_actor off unlocks swa_scale=0; deleting via null works even if min_client_version drops.
    expect((await patchOverrides({ publish_swa_actor: "off" })).status).toBe(200);
    expect((await patchOverrides({ swa_scale: 0 })).status).toBe(200);
    expect(await readOverrides()).toEqual({ n_evals_full: 64, swa_scale: 0, publish_swa_actor: "off" });
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 14 } });
    expect((await patchOverrides({ publish_swa_actor: null, swa_scale: null })).status).toBe(200);
    expect(await readOverrides()).toEqual({ n_evals_full: 64 });
  });

  it("validates max_considered_actions and n_evals_fast overrides and gates them on client_version >= 22", async () => {
    const ctx = createTestEnv();
    const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
    const workerKey = ((await (
      await ctx.request("/api/v1/account/keys", { cookie: admin.cookie, body: { name: "w" } })
    ).json()) as any).key;
    const run = ((await (await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { title: "WidthFastRun", game: "xiangqi", arm: "XQ_b6c512" },
    })).json()) as any).run;

    const patchOverrides = (config_overrides: Record<string, unknown>) =>
      ctx.request(`/api/v1/admin/runs/${run.id}`, { cookie: admin.cookie, method: "PATCH", body: { config_overrides } });
    const readOverrides = async () =>
      JSON.parse((await ctx.env.DB.prepare("SELECT config_overrides_json FROM training_runs WHERE id=?").bind(run.id).first<string>("config_overrides_json"))!);

    for (const bad of [
      { max_considered_actions: 0 },
      { max_considered_actions: 1 },
      { max_considered_actions: -8 },
      { max_considered_actions: 8.5 },
      { max_considered_actions: "8" },
      { max_considered_actions: true },
      { n_evals_fast: 0 },
      { n_evals_fast: -1 },
      { n_evals_fast: 2.5 },
      { n_evals_fast: "4" },
      { n_evals_fast: false },
    ]) {
      expect((await patchOverrides(bad)).status).toBe(400);
    }

    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 21 } });
    // POST /api/v1/admin/runs validates config_overrides and enforces min_client_version >= 22.
    expect(
      (
        await ctx.request("/api/v1/admin/runs", {
          cookie: admin.cookie,
          body: { title: "BadK", game: "xiangqi", arm: "XQ_b6c512", config_overrides: { max_considered_actions: 1 } },
        })
      ).status,
    ).toBe(400);
    const createNeedV22 = await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { title: "CreateFast", game: "xiangqi", arm: "XQ_b6c512", config_overrides: { n_evals_fast: 4 } },
    });
    expect(createNeedV22.status).toBe(409);
    expect(await createNeedV22.json()).toEqual({ error: "client_upgrade_required" });

    const needMin22K = await patchOverrides({ max_considered_actions: 8 });
    expect(needMin22K.status).toBe(409);
    expect(await needMin22K.json()).toEqual({ error: "client_upgrade_required" });
    const needMin22Fast = await patchOverrides({ n_evals_fast: 4 });
    expect(needMin22Fast.status).toBe(409);
    expect(await needMin22Fast.json()).toEqual({ error: "client_upgrade_required" });

    const v21Id = ((await (await ctx.request("/api/v1/nodes/register", {
      key: workerKey, body: { node_name: "learn-v21", machine_fingerprint: "fp-l21", roles: ["learner"], capabilities: { client_version: 21 } },
    })).json()) as any).node_id;
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 22 } });
    const v22Id = ((await (await ctx.request("/api/v1/nodes/register", {
      key: workerKey, body: { node_name: "learn-v22", machine_fingerprint: "fp-l22", roles: ["learner"], capabilities: { client_version: 22 } },
    })).json()) as any).node_id;

    // Creating a v22 run succeeds once min_client_version >= 22.
    const createOkV22 = await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { title: "CreateFastOk", game: "xiangqi", arm: "XQ_b6c512", config_overrides: { max_considered_actions: 8, n_evals_fast: 4 } },
    });
    expect(createOkV22.status).toBe(201);
    const createdRunId = ((await createOkV22.json()) as any).run.id;
    await ctx.request(`/api/v1/admin/runs/${createdRunId}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { status: "archived" },
    });

    await ctx.env.DB.prepare("UPDATE training_runs SET session_id='s21', session_node=? WHERE id=?").bind(v21Id, run.id).run();
    const v21Blocked = await patchOverrides({ max_considered_actions: 8 });
    expect(v21Blocked.status).toBe(409);
    expect(await v21Blocked.json()).toEqual({ error: "learner_client_upgrade_required" });
    expect((await patchOverrides({ n_evals_full: 97 })).status).toBe(200);

    await ctx.env.DB.prepare("UPDATE training_runs SET session_id='s22', session_node=? WHERE id=?").bind(v22Id, run.id).run();
    expect((await patchOverrides({ max_considered_actions: 8, n_evals_fast: 4 })).status).toBe(200);
    expect(await readOverrides()).toEqual({ n_evals_full: 97, max_considered_actions: 8, n_evals_fast: 4 });

    // Lowering min_client_version below 22 is blocked while an active/paused run still uses v22 overrides.
    const downgradeBlocked = await ctx.request("/api/v1/admin/settings", {
      cookie: admin.cookie,
      method: "PATCH",
      body: { min_client_version: 21 },
    });
    expect(downgradeBlocked.status).toBe(409);
    expect(await downgradeBlocked.json()).toEqual({ error: "client_upgrade_required" });

    // Defense-in-depth: even if min_client_version were lowered directly in DB, partial removal leaving n_evals_fast=4 stays blocked,
    // scheduler skips dispatching the v22 run to a v21 node, and removing both v22 overrides succeeds.
    await ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 21 WHERE id = 1").run();
    const partialDelete = await patchOverrides({ max_considered_actions: null });
    expect(partialDelete.status).toBe(409);
    expect(await partialDelete.json()).toEqual({ error: "client_upgrade_required" });
    const v21Claim = await ctx.request("/api/v1/tasks/lease", {
      key: workerKey,
      body: { node_id: v21Id, roles: ["learner"], live_sessions: [], games: ["xiangqi"], driver: "pytorch" },
    });
    expect(v21Claim.status).toBe(200);
    expect(((await v21Claim.json()) as any).lease).toBeNull();

    expect((await patchOverrides({ max_considered_actions: null, n_evals_fast: null })).status).toBe(200);
    expect(await readOverrides()).toEqual({ n_evals_full: 97 });

    // An in-flight actor lease carrying v22 overrides still blocks lowering min_client_version below 22.
    await ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 22 WHERE id = 1").run();
    const futureIso = new Date(Date.now() + 600_000).toISOString();
    await ctx.env.DB.prepare(
      `INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, model_round, payload_json, leased_at, heartbeat_at, expires_at, driver, task_kind)
       VALUES ('lease_v22_inflight', ?, ?, ?, 'actor', 'leased', 1, ?, ?, ?, ?, 'pytorch', 'self_play_batch')`,
    ).bind(
      run.id, v22Id, run.created_by,
      JSON.stringify({ kind: "self_play_batch", config_overrides: { max_considered_actions: 8, n_evals_fast: 4 } }),
      new Date().toISOString(), new Date().toISOString(), futureIso,
    ).run();
    expect(
      (await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 21 } })).status,
    ).toBe(409);
    await ctx.env.DB.prepare("DELETE FROM task_leases WHERE id = 'lease_v22_inflight'").run();

    // Now lowering min_client_version via API succeeds once no active/paused run, shard, or in-flight lease requires v22.
    expect(
      (await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 21 } })).status,
    ).toBe(200);

    // Import runs with v22 overrides also enforce min_client_version >= 22 on create and client_version >= 22 on leaseImport.
    const importTotals = { round: 10, total_evals: 1000, total_games: 10, total_rows: 100, total_flops: 1e12, samples_trained: 512 };
    expect(
      (await ctx.request("/api/v1/admin/runs", {
        cookie: admin.cookie,
        body: { title: "ImportV22Blocked", game: "xiangqi", arm: "XQ_b6c512", config_overrides: { n_evals_fast: 4 }, import: importTotals },
      })).status,
    ).toBe(409);
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 22 } });
    const impCreated = await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { title: "ImportV22Ok", game: "xiangqi", arm: "XQ_b6c512", config_overrides: { n_evals_fast: 4 }, import: importTotals },
    });
    expect(impCreated.status).toBe(201);
    const impRunId = ((await impCreated.json()) as any).run.id;
    await ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 21 WHERE id = 1").run();
    const impV21 = await ctx.request("/api/v1/tasks/import", {
      key: workerKey,
      body: { node_id: v21Id, run_id: impRunId },
    });
    expect(impV21.status).toBe(426);
  });
});
