import { describe, expect, it } from "vitest";
import { putBlob, requestUpload, upload, type TestNode } from "./helpers";
import { complete, learnReport, lease, playShard, prepareRound, setup, type Ctx, type Lease } from "./training";

async function registerNode(
  ctx: Ctx,
  key: string,
  name: string,
  fingerprint: string,
  roles: string[],
  clientVersion: number,
  extraCaps: Record<string, unknown> = {},
): Promise<TestNode> {
  const res = await ctx.request("/api/v1/nodes/register", {
    key,
    body: {
      node_name: name,
      machine_fingerprint: fingerprint,
      roles,
      capabilities: {
        client_version: clientVersion,
        gpu_name: "NVIDIA A100-SXM4-40GB",
        gpu_vram_mb: 40441,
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

async function pollRaw(
  ctx: Ctx,
  node: TestNode,
  roles: string[],
  opts: { games?: string[]; departing?: boolean } = {},
) {
  const res = await ctx.request("/api/v1/tasks/lease", {
    key: node.key,
    body: {
      node_id: node.nodeId,
      roles,
      games: opts.games ?? ["go9"],
      driver: "pytorch",
      live_sessions: node.sessions ?? [],
      ...(opts.departing ? { departing: true } : {}),
    },
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function setMinClientVersion(ctx: Ctx, cookie: string, minClientVersion: number) {
  const res = await ctx.request("/api/v1/admin/settings", {
    method: "PATCH",
    cookie,
    body: { min_client_version: minClientVersion },
  });
  expect(res.status).toBe(200);
}

async function runRow(ctx: Ctx, runId: string) {
  return ctx.env.DB.prepare(
    "SELECT current_round, latest_resume_round, epoch, session_node, session_id FROM training_runs WHERE id = ?",
  )
    .bind(runId)
    .first<{
      current_round: number;
      latest_resume_round: number;
      epoch: number;
      session_node: string | null;
      session_id: string | null;
    }>();
}

async function trainRound(ctx: Ctx, n: TestNode, roles = ["learner", "actor"]): Promise<Lease> {
  const { status, body } = await pollRaw(ctx, n, roles);
  expect(status).toBe(200);
  const l = body.lease as Lease;
  expect(l?.payload?.kind).toBe("learn_round");
  await prepareRound(ctx, n, l);
  expect((await complete(ctx, n, l.lease_id, learnReport(l))).status).toBe(200);
  return l;
}

async function uploadAndCommitResume(ctx: Ctx, n: TestNode, leaseId: string, body = "resume_blob") {
  const grant = await requestUpload(ctx, n, leaseId, "resume", body);
  expect(grant.status).toBe(201);
  expect((await putBlob(ctx, (await grant.json()) as any, body)).status).toBe(200);
  const committed = await ctx.request(`/api/v1/tasks/${leaseId}/resume`, {
    key: n.key,
    body: { node_id: n.nodeId },
  });
  expect(committed.status).toBe(200);
}

describe("learner departure zero-rollback handover", () => {
  it("1. hands over unarchived session with 0 lost rounds when min_client_version is raised", async () => {
    const { ctx, admin, run, learner: seedLearner, actor } = await setup({
      milestone_interval: 16,
      samples_per_round: 4096,
      reuse: 4,
    });
    await setMinClientVersion(ctx, admin.cookie, 19);
    const worker = await registerNode(ctx, seedLearner.key, "colab-a100", "fp-a100-upgrade", ["learner", "actor"], 19);
    const freshActor = await registerNode(ctx, actor.key, "colab-l4", "fp-l4-upgrade", ["actor"], 20);
    // Keep seed learner out of online cluster view.
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at = ? WHERE id IN (?, ?)")
      .bind(oldOffline, seedLearner.nodeId, actor.nodeId)
      .run();

    // Round 1 (archived) + Round 2 (unarchived: current_round=2 > latest_resume_round=1).
    await trainRound(ctx, worker);
    await playShard(ctx, freshActor, 1024);
    const r2 = await trainRound(ctx, worker);
    expect(await runRow(ctx, run.id)).toMatchObject({
      current_round: 2,
      latest_resume_round: 1,
      epoch: 0,
      session_node: worker.nodeId,
    });

    // Raise min_client_version above worker's version (19 -> 20) and supply round 3 data.
    await setMinClientVersion(ctx, admin.cookie, 20);
    await playShard(ctx, freshActor, 1024);

    // Worker still gets a handover learn_round (NOT 426).
    const r3Poll = await pollRaw(ctx, worker, ["learner", "actor"]);
    expect(r3Poll.status).toBe(200);
    const r3 = r3Poll.body.lease as Lease;
    expect(r3.payload).toMatchObject({
      kind: "learn_round",
      from_round: 2,
      target_round: 3,
      session_id: r2.sessionId,
      upload_resume: true,
      release_session: true,
    });

    // Complete round 3 (actor_model only), then commit /resume asynchronously.
    r3.sessionId = r2.sessionId;
    worker.sessions = [{ run_id: run.id, session_id: r3.sessionId!, epoch: 0, round: 3 }];
    await upload(ctx, worker, r3.lease_id, "actor_model", "actor_model_3");
    expect((await complete(ctx, worker, r3.lease_id, learnReport(r3))).status).toBe(200);
    await uploadAndCommitResume(ctx, worker, r3.lease_id, "resume_3");

    expect(await runRow(ctx, run.id)).toMatchObject({
      current_round: 3,
      latest_resume_round: 3,
      epoch: 0,
      session_node: null,
      session_id: null,
    });

    // Now that session is archived and cleared, old worker receives 426 to upgrade.
    const upgradePoll = await pollRaw(ctx, worker, ["learner", "actor"]);
    expect(upgradePoll.status).toBe(426);
    expect(upgradePoll.body).toEqual({ error: "client_outdated", min_client_version: 20 });

    // Same machine comes back upgraded to v20 with empty live_sessions and resumes at round 3 with 0 rollback.
    const upgraded = await registerNode(ctx, seedLearner.key, "colab-a100", "fp-a100-upgrade", ["learner", "actor"], 20);
    expect(upgraded.nodeId).toBe(worker.nodeId);
    await playShard(ctx, freshActor, 1024);
    const r4Poll = await pollRaw(ctx, upgraded, ["learner", "actor"]);
    expect(r4Poll.status).toBe(200);
    expect(r4Poll.body.lease.payload).toMatchObject({
      kind: "learn_round",
      from_round: 3,
      target_round: 4,
      run: { epoch: 0 },
      resume_download: { filename: "round_3_resume.pt" },
    });
  });

  it("2. immediately returns 426 when outdated node has no unarchived progress", async () => {
    const { ctx, admin, run, learner: seedLearner, actor } = await setup({ milestone_interval: 16 });
    await setMinClientVersion(ctx, admin.cookie, 19);
    const worker = await registerNode(ctx, seedLearner.key, "colab-a100", "fp-archived", ["learner"], 19);
    const idleNode = await registerNode(ctx, actor.key, "colab-actor", "fp-no-session", ["actor"], 19);

    // Round 1 is archived (current_round === latest_resume_round === 1).
    await trainRound(ctx, worker, ["learner"]);
    expect(await runRow(ctx, run.id)).toMatchObject({ current_round: 1, latest_resume_round: 1 });

    await setMinClientVersion(ctx, admin.cookie, 20);

    const archivedRes = await pollRaw(ctx, worker, ["learner"]);
    expect(archivedRes.status).toBe(426);
    expect(archivedRes.body).toEqual({ error: "client_outdated", min_client_version: 20 });

    const noSessionRes = await pollRaw(ctx, idleNode, ["actor"]);
    expect(noSessionRes.status).toBe(426);
    expect(noSessionRes.body).toEqual({ error: "client_outdated", min_client_version: 20 });
  });

  it("3. returns handover round in /complete next when min_client_version rises mid-round", async () => {
    const { ctx, admin, run, learner: seedLearner, actor } = await setup({
      milestone_interval: 16,
      samples_per_round: 4096,
      reuse: 4,
    });
    await setMinClientVersion(ctx, admin.cookie, 19);
    const worker = await registerNode(ctx, seedLearner.key, "colab-a100", "fp-in-flight", ["learner", "actor"], 19);
    const freshActor = await registerNode(ctx, actor.key, "colab-l4", "fp-l4-in-flight", ["actor"], 20);

    await trainRound(ctx, worker);
    await playShard(ctx, freshActor, 1024);

    // Worker leases round 2 while still up-to-date.
    const r2 = (await pollRaw(ctx, worker, ["learner", "actor"])).body.lease as Lease;
    expect(r2.payload).toMatchObject({ target_round: 2, upload_resume: false });
    expect(r2.payload.release_session).toBeUndefined();

    // While round 2 is in flight, prepare shards for round 3 and raise min_client_version to 20.
    await playShard(ctx, freshActor, 1024);
    await setMinClientVersion(ctx, admin.cookie, 20);

    // Round 2 completes with chained `next` -> Hub returns round 3 handover lease directly!
    await prepareRound(ctx, worker, r2);
    const c2 = await ctx.request(`/api/v1/tasks/${r2.lease_id}/complete`, {
      key: worker.key,
      body: {
        node_id: worker.nodeId,
        report: learnReport(r2),
        next: {
          node_id: worker.nodeId,
          roles: ["learner", "actor"],
          games: ["go9"],
          driver: "pytorch",
          live_sessions: worker.sessions,
        },
      },
    });
    expect(c2.status).toBe(200);
    const c2Body = (await c2.json()) as any;
    expect(c2Body.next?.lease?.payload).toMatchObject({
      kind: "learn_round",
      from_round: 2,
      target_round: 3,
      upload_resume: true,
      release_session: true,
    });
    expect(await runRow(ctx, run.id)).toMatchObject({ current_round: 2, latest_resume_round: 1 });
  });

  it("4. returns handover_pending before /resume commits and 426 only after /resume commits", async () => {
    const { ctx, admin, run, learner: seedLearner, actor } = await setup({
      milestone_interval: 16,
      samples_per_round: 4096,
      reuse: 4,
    });
    await setMinClientVersion(ctx, admin.cookie, 19);
    const worker = await registerNode(ctx, seedLearner.key, "colab-a100", "fp-handover-wait", ["learner", "actor"], 19);
    const freshActor = await registerNode(ctx, actor.key, "colab-l4", "fp-l4-wait", ["actor"], 20);

    await trainRound(ctx, worker);
    await playShard(ctx, freshActor, 1024);
    const r2 = await trainRound(ctx, worker);
    await setMinClientVersion(ctx, admin.cookie, 20);
    await playShard(ctx, freshActor, 1024);

    const r3 = (await pollRaw(ctx, worker, ["learner", "actor"])).body.lease as Lease;
    expect(r3.payload.release_session).toBe(true);
    r3.sessionId = r2.sessionId;
    worker.sessions = [{ run_id: run.id, session_id: r3.sessionId!, epoch: 0, round: 3 }];
    await upload(ctx, worker, r3.lease_id, "actor_model", "actor_model_3");
    expect((await complete(ctx, worker, r3.lease_id, learnReport(r3))).status).toBe(200);

    // Before /resume commits, polling returns 200 handover_pending (NOT 426!).
    const pendingRes = await pollRaw(ctx, worker, ["learner", "actor"]);
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.body).toMatchObject({ lease: null, reason: "handover_pending" });

    // Once /resume commits, next poll returns 426.
    await uploadAndCommitResume(ctx, worker, r3.lease_id, "resume_3");
    const afterCommit = await pollRaw(ctx, worker, ["learner", "actor"]);
    expect(afterCommit.status).toBe(426);
    expect(afterCommit.body).toEqual({ error: "client_outdated", min_client_version: 20 });
  });

  it("5. never dispatches self-play or evaluation to a departing node when learn shards are not ready", async () => {
    const { ctx, admin, run, learner: seedLearner, actor } = await setup({
      milestone_interval: 2,
      samples_per_round: 4096,
      reuse: 4,
    });
    await setMinClientVersion(ctx, admin.cookie, 19);
    const worker = await registerNode(
      ctx,
      seedLearner.key,
      "colab-a100",
      "fp-no-other-work",
      ["learner", "actor", "evaluator"],
      19,
      { external_engines: ["katago"] },
    );
    const freshActor = await registerNode(ctx, actor.key, "colab-l4", "fp-l4-no-other", ["actor"], 20);

    // Round 1 (archived) -> Round 2 (milestone -> queues pending eval_results, and make round 3 unarchived).
    await trainRound(ctx, worker, ["learner", "actor", "evaluator"]);
    await playShard(ctx, freshActor, 1024);
    await trainRound(ctx, worker, ["learner", "actor", "evaluator"]);
    // Round 2 was milestone (archived); train round 3 so current_round=3 > latest_resume_round=2, while eval for milestone 2 is still pending!
    await playShard(ctx, freshActor, 1024);
    await trainRound(ctx, worker, ["learner", "actor", "evaluator"]);

    const pendingEval = await ctx.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM eval_results WHERE run_id = ? AND status = 'pending'",
    )
      .bind(run.id)
      .first<{ cnt: number }>();
    expect(pendingEval?.cnt).toBeGreaterThan(0);

    // No shards pending for round 4; bump min_client_version -> departing node must get 200 idle (neither actor, evaluator, nor 426).
    await setMinClientVersion(ctx, admin.cookie, 20);
    const idleRes = await pollRaw(ctx, worker, ["learner", "actor", "evaluator"]);
    expect(idleRes.status).toBe(200);
    expect(idleRes.body.lease).toBeNull();
    expect(["waiting_for_work", "enough_workers"]).toContain(idleRes.body.reason);
  });

  it("6. enforces previous_round_unpublished when handover follows a deferred round", async () => {
    const { ctx, admin, run, learner: seedLearner, actor } = await setup({
      milestone_interval: 16,
      samples_per_round: 4096,
      reuse: 4,
    });
    await setMinClientVersion(ctx, admin.cookie, 19);
    const worker = await registerNode(ctx, seedLearner.key, "colab-a100", "fp-deferred", ["learner", "actor"], 19);
    const freshActor = await registerNode(ctx, actor.key, "colab-l4", "fp-l4-deferred", ["actor"], 20);

    await trainRound(ctx, worker);
    await playShard(ctx, freshActor, 1024);

    // Round 2 commits with actor_model: "deferred" (unpublished).
    const r2 = (await pollRaw(ctx, worker, ["learner", "actor"])).body.lease as Lease;
    r2.sessionId = r2.payload.session_id ?? crypto.randomUUID();
    worker.sessions = [{ run_id: run.id, session_id: r2.sessionId!, epoch: 0, round: 2 }];
    const r2GrantRes = await requestUpload(ctx, worker, r2.lease_id, "actor_model", "actor_model_2");
    expect(r2GrantRes.status).toBe(201);
    const r2Grant = (await r2GrantRes.json()) as { url: string; headers: Record<string, string> };
    const c2 = await complete(ctx, worker, r2.lease_id, { ...learnReport(r2), actor_model: "deferred" });
    expect(c2.status).toBe(200);

    // Raise version & supply shards for round 3 -> handover round leased while round 2 is still unpublished.
    await setMinClientVersion(ctx, admin.cookie, 20);
    await playShard(ctx, freshActor, 1024);
    const r3 = (await pollRaw(ctx, worker, ["learner", "actor"])).body.lease as Lease;
    expect(r3.payload).toMatchObject({ target_round: 3, upload_resume: true, release_session: true });

    // Completing round 3 before round 2 publishes is rejected with 409 previous_round_unpublished.
    r3.sessionId = r2.sessionId;
    worker.sessions = [{ run_id: run.id, session_id: r3.sessionId!, epoch: 0, round: 3 }];
    await upload(ctx, worker, r3.lease_id, "actor_model", "actor_model_3");
    const blocked = await complete(ctx, worker, r3.lease_id, learnReport(r3));
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ error: "previous_round_unpublished" });

    // Publish round 2, then round 3 completes and /resume clears session ownership.
    expect((await putBlob(ctx, r2Grant, "actor_model_2")).status).toBe(200);
    const pub = await ctx.request(`/api/v1/tasks/${r2.lease_id}/publish`, {
      key: worker.key,
      body: { node_id: worker.nodeId },
    });
    expect(pub.status).toBe(200);

    expect((await complete(ctx, worker, r3.lease_id, learnReport(r3))).status).toBe(200);
    await uploadAndCommitResume(ctx, worker, r3.lease_id, "resume_3");
    expect(await runRow(ctx, run.id)).toMatchObject({
      current_round: 3,
      latest_resume_round: 3,
      session_node: null,
      session_id: null,
    });
  });

  it("7. handles explicit departing:true for current-version node, archived sessions, and /complete next_request replay", async () => {
    const { ctx, admin, run, learner: seedLearner, actor } = await setup({
      milestone_interval: 16,
      samples_per_round: 4096,
      reuse: 4,
    });
    await setMinClientVersion(ctx, admin.cookie, 20);
    const worker = await registerNode(ctx, seedLearner.key, "colab-a100", "fp-ctrlc", ["learner", "actor"], 20);
    const freshActor = await registerNode(ctx, actor.key, "colab-l4", "fp-l4-ctrlc", ["actor"], 20);
    // Ensure no other learner is online.
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at = ? WHERE id = ?")
      .bind(oldOffline, seedLearner.nodeId)
      .run();

    // Round 1 is archived (current_round === latest_resume_round === 1).
    await trainRound(ctx, worker);
    await playShard(ctx, freshActor, 1024);

    // (7b) With departing:true when session is already archived, Hub must NOT issue another learn_round.
    const archivedDepart = await pollRaw(ctx, worker, ["learner", "actor"], { departing: true });
    expect(archivedDepart.status).toBe(200);
    expect(archivedDepart.body.lease).toBeNull();

    // Train normal round 2 -> unarchived (current_round=2 > latest_resume_round=1).
    const r2 = (await pollRaw(ctx, worker, ["learner", "actor"])).body.lease as Lease;
    expect(r2.payload.target_round).toBe(2);
    await prepareRound(ctx, worker, r2);

    // (7c) Complete round 2 with next.departing=true, verify receipt preserves departing and replay dispatches handover!
    const c2 = await ctx.request(`/api/v1/tasks/${r2.lease_id}/complete`, {
      key: worker.key,
      body: {
        node_id: worker.nodeId,
        report: learnReport(r2),
        next: {
          node_id: worker.nodeId,
          roles: ["learner", "actor"],
          games: ["go9"],
          driver: "pytorch",
          live_sessions: worker.sessions,
          departing: true,
        },
      },
    });
    expect(c2.status).toBe(200);
    const stored = await ctx.env.DB.prepare("SELECT payload_json FROM task_leases WHERE id = ?")
      .bind(r2.lease_id)
      .first<{ payload_json: string }>();
    expect(JSON.parse(stored!.payload_json).next_request.departing).toBe(true);

    // Simulate retry before handoff dispatch (clear idle_next_json, keep current_lease_id=r2, supply round 3 shards,
    // and retry /complete without `next` so Hub replays the stored `next_request` with departing:true).
    await ctx.env.DB.prepare("UPDATE worker_nodes SET idle_next_json = NULL, current_lease_id = ? WHERE id = ?")
      .bind(r2.lease_id, worker.nodeId)
      .run();
    await playShard(ctx, freshActor, 1024);
    const replay = await ctx.request(`/api/v1/tasks/${r2.lease_id}/complete`, {
      key: worker.key,
      body: {
        node_id: worker.nodeId,
        report: learnReport(r2),
      },
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as any;
    expect(replayBody.next?.lease?.payload).toMatchObject({
      kind: "learn_round",
      from_round: 2,
      target_round: 3,
      upload_resume: true,
      release_session: true,
    });

    // (7a) Direct /tasks/lease with departing:true also grants handover round even with no other learner online.
    const failRes = await ctx.request(`/api/v1/tasks/${replayBody.next.lease.lease_id}/fail`, {
      key: worker.key,
      body: { node_id: worker.nodeId, error: "aborted before start" },
    });
    expect(failRes.status).toBe(200);
    const directDepart = await pollRaw(ctx, worker, ["learner", "actor"], { departing: true });
    expect(directDepart.status).toBe(200);
    expect(directDepart.body.lease?.payload).toMatchObject({
      kind: "learn_round",
      from_round: 2,
      target_round: 3,
      upload_resume: true,
      release_session: true,
    });
  });

  it("8. protects final target_rounds handover from premature 426 and never rolls back unrelated runs while departing", async () => {
    const { ctx, admin, run: runA, learner: seedLearner, actor } = await setup({
      milestone_interval: 16,
      target_rounds: 3,
      samples_per_round: 4096,
      reuse: 4,
    });
    const runBRes = await ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { title: "runB", game: "go9", arm: "b3c128", samples_per_round: 4096, milestone_interval: 16 },
    });
    const runB = ((await runBRes.json()) as { run: { id: string } }).run;

    await setMinClientVersion(ctx, admin.cookie, 19);
    const workerA = await registerNode(ctx, seedLearner.key, "colab-a100-a", "fp-a", ["learner", "actor"], 19);
    const workerB = await registerNode(ctx, seedLearner.key, "colab-a100-b", "fp-b", ["learner", "actor"], 20);
    const freshActor = await registerNode(ctx, actor.key, "colab-l4", "fp-l4-8", ["actor"], 20);
    const oldOffline = new Date(Date.now() - 3600_000).toISOString();
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at = ? WHERE id IN (?, ?)")
      .bind(oldOffline, seedLearner.nodeId, actor.nodeId)
      .run();

    // Advance runA to round 2 (unarchived, target_rounds = 3).
    const pollRun = async (n: TestNode, runId: string) => {
      const res = await ctx.request("/api/v1/tasks/lease", {
        key: n.key,
        body: { node_id: n.nodeId, roles: ["learner"], games: ["go9"], run_id: runId, driver: "pytorch", live_sessions: n.sessions ?? [] },
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const rA1 = (await pollRun(workerA, runA.id)).body.lease as Lease;
    await prepareRound(ctx, workerA, rA1);
    expect((await complete(ctx, workerA, rA1.lease_id, learnReport(rA1))).status).toBe(200);
    const aShard1 = (await ctx.request("/api/v1/tasks/lease", {
      key: freshActor.key,
      body: { node_id: freshActor.nodeId, roles: ["actor"], games: ["go9"], run_id: runA.id, driver: "pytorch", live_sessions: [] },
    }));
    const s1 = ((await aShard1.json()) as any).lease as Lease;
    await upload(ctx, freshActor, s1.lease_id, "shard", "sh_a1");
    expect((await complete(ctx, freshActor, s1.lease_id, { kind: "self_play_done", epoch: 0, model_rounds: [1], evals_spent: s1.payload.target_evals, rows_count: 1024 })).status).toBe(200);
    const rA2 = (await pollRun(workerA, runA.id)).body.lease as Lease;
    await prepareRound(ctx, workerA, rA2);
    expect((await complete(ctx, workerA, rA2.lease_id, learnReport(rA2))).status).toBe(200);

    // Advance runB to round 2 (unarchived) on workerB, then mark workerB offline so normal polling would roll runB back.
    const rB1 = (await pollRun(workerB, runB.id)).body.lease as Lease;
    await prepareRound(ctx, workerB, rB1);
    expect((await complete(ctx, workerB, rB1.lease_id, learnReport(rB1))).status).toBe(200);
    const bShard1 = (await ctx.request("/api/v1/tasks/lease", {
      key: freshActor.key,
      body: { node_id: freshActor.nodeId, roles: ["actor"], games: ["go9"], run_id: runB.id, driver: "pytorch", live_sessions: [] },
    }));
    const sb1 = ((await bShard1.json()) as any).lease as Lease;
    await upload(ctx, freshActor, sb1.lease_id, "shard", "sh_b1");
    expect((await complete(ctx, freshActor, sb1.lease_id, { kind: "self_play_done", epoch: 0, model_rounds: [1], evals_spent: sb1.payload.target_evals, rows_count: 1024 })).status).toBe(200);
    const rB2 = (await pollRun(workerB, runB.id)).body.lease as Lease;
    await prepareRound(ctx, workerB, rB2);
    expect((await complete(ctx, workerB, rB2.lease_id, learnReport(rB2))).status).toBe(200);
    await ctx.env.DB.prepare("UPDATE worker_nodes SET last_seen_at = ? WHERE id = ?").bind(oldOffline, workerB.nodeId).run();

    // Bump min_client_version and supply runA round 3 shard (the final round of target_rounds = 3).
    await setMinClientVersion(ctx, admin.cookie, 20);
    const aShard2 = (await ctx.request("/api/v1/tasks/lease", {
      key: freshActor.key,
      body: { node_id: freshActor.nodeId, roles: ["actor"], games: ["go9"], run_id: runA.id, driver: "pytorch", live_sessions: [] },
    }));
    const s2 = ((await aShard2.json()) as any).lease as Lease;
    await upload(ctx, freshActor, s2.lease_id, "shard", "sh_a2");
    expect((await complete(ctx, freshActor, s2.lease_id, { kind: "self_play_done", epoch: 0, model_rounds: [2], evals_spent: s2.payload.target_evals, rows_count: 1024 })).status).toBe(200);

    // WorkerA polls across all runs (no run_id filter): must get runA handover round AND must NOT roll back runB!
    const rA3Poll = await pollRaw(ctx, workerA, ["learner", "actor"]);
    expect(rA3Poll.status).toBe(200);
    const rA3 = rA3Poll.body.lease as Lease;
    expect(rA3.payload).toMatchObject({ run: { id: runA.id }, target_round: 3, upload_resume: true, release_session: true });
    expect(await runRow(ctx, runB.id)).toMatchObject({ current_round: 2, latest_resume_round: 1, epoch: 0 });

    // Complete runA's final round 3 (transitions runA.status -> 'completed') without committing /resume yet.
    rA3.sessionId = rA2.sessionId;
    workerA.sessions = [{ run_id: runA.id, session_id: rA3.sessionId!, epoch: 0, round: 3 }];
    await upload(ctx, workerA, rA3.lease_id, "actor_model", "actor_model_a3");
    expect((await complete(ctx, workerA, rA3.lease_id, learnReport(rA3))).status).toBe(200);

    // Polling before /resume commits must return 200 handover_pending (NOT 426!).
    const beforeResume = await pollRaw(ctx, workerA, ["learner", "actor"]);
    expect(beforeResume.status).toBe(200);
    expect(beforeResume.body).toMatchObject({ lease: null, reason: "handover_pending" });

    // Once /resume commits, next poll returns 426.
    await uploadAndCommitResume(ctx, workerA, rA3.lease_id, "resume_a3");
    const afterResume = await pollRaw(ctx, workerA, ["learner", "actor"]);
    expect(afterResume.status).toBe(426);
  });
});
