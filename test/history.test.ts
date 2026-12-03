import { expect, it } from "vitest";
import { pruneTrainingHistory, sweepArtifacts } from "../src/uploads";
import { complete, learnRound, lease, playShard, prepareRound, setup, verdict } from "./training";

const DAY = 86_400_000;

it("keeps the offered download references and signs only the worker response", async () => {
  const { ctx, learner, actor } = await setup();
  await learnRound(ctx, learner);
  const a = (await lease(ctx, actor, "actor"))!;
  const stored = async (id: string) => {
    const raw = await ctx.env.DB.prepare("SELECT payload_json FROM task_leases WHERE id=?").bind(id).first<string>("payload_json");
    expect(raw).not.toMatch(/https?:|sig=|X-Amz-|[?]op=/i);
    return JSON.parse(raw!);
  };
  const model = a.payload.model_download;
  const fetchFile = async (url: string) => {
    const u = new URL(url);
    const response = await ctx.request(u.pathname + u.search);
    expect(response.status).toBe(200);
    return new TextDecoder().decode(await response.arrayBuffer());
  };
  expect(await fetchFile(model.url)).toBe("actor_model_1");
  const proof = await stored(a.lease_id);
  expect(proof.files).toHaveLength(1);
  expect(new URL(model.url).pathname.endsWith("/" + proof.files[0])).toBe(true);
  await ctx.request(`/api/v1/tasks/${a.lease_id}/fail`, { key: actor.key, body: { node_id: actor.nodeId, error: "stopped" } });
  expect(await stored(a.lease_id)).toEqual({});
  const played = await playShard(ctx, actor);
  const l = (await lease(ctx, learner, "learner"))!;
  const learnProof = await stored(l.lease_id);
  expect(learnProof.shards).toEqual([{ shard_id: played.lease_id, node_id: actor.nodeId, model_rounds: [1], rows_count: 1024 }]);
  expect(learnProof.files).toHaveLength(2);
  expect(await fetchFile(l.payload.shards[0].url)).toBe(`shard_${played.lease_id}`);
  expect(await fetchFile(l.payload.verify_models[0].url)).toBe("actor_model_1");
});

it("expires replay receipts after a day and keeps pending shards usable after their producer lease is gone", async () => {
  const { ctx, actor, learner, run } = await setup();
  const db = ctx.env.DB;
  await learnRound(ctx, learner);
  const played = await playShard(ctx, actor);
  const last = Date.parse((await db.prepare("SELECT completed_at FROM task_leases WHERE id=?").bind(played.lease_id).first<string>("completed_at"))!);
  const retry = () => complete(ctx, actor, played.lease_id, { kind: "self_play_done" });
  await pruneTrainingHistory(db, last + DAY - 1);
  expect(await (await retry()).json()).toEqual({ ok: true, next: null });
  await db.prepare("UPDATE node_run_speeds SET actor_evals=2000 WHERE run_id=?").bind(run.id).run();
  await pruneTrainingHistory(db, last + 4 * DAY);
  expect((await retry()).status).toBe(404);
  const l = (await lease(ctx, learner, "learner"))!;
  expect(l.payload.shards[0]).toMatchObject({ shard_id: played.lease_id, target_evals: played.payload.target_evals });
  await pruneTrainingHistory(db, last + 5 * DAY);
  await prepareRound(ctx, learner, l);
  expect((await complete(ctx, learner, l.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: l.sessionId, shard_verdicts: [verdict(played.lease_id)] })).status).toBe(200);
});

it("collects covered shards and deleted uploads while preserving totals, quota, diagnostics, scores and audit", async () => {
  const { ctx, actor, learner, run, admin } = await setup({ milestone_interval: 2 });
  const db = ctx.env.DB;
  await learnRound(ctx, learner);
  const covered = await playShard(ctx, actor);
  await learnRound(ctx, learner);
  const replay = await playShard(ctx, actor);
  await learnRound(ctx, learner);
  const failed = (await lease(ctx, actor, "actor"))!;
  await ctx.request(`/api/v1/tasks/${failed.lease_id}/fail`, { key: actor.key, body: { node_id: actor.nodeId, error: "device_self_check_failed sample" } });
  const persistent = () => db.batch([
    db.prepare("SELECT * FROM run_usage ORDER BY run_id,role,status"),
    db.prepare("SELECT evals_contributed,games_contributed,eval_matches_contributed,gpu_seconds FROM user_profiles"),
    db.prepare("SELECT evals_contributed,games_contributed FROM worker_nodes ORDER BY id"),
    db.prepare("SELECT * FROM eval_results ORDER BY id"),
    db.prepare("SELECT * FROM round_metrics ORDER BY round"),
    db.prepare("SELECT * FROM audit_log ORDER BY id"),
  ]).then(rows => rows.map(r => r.results));
  const before = await persistent();
  const end = Date.parse((await db.prepare("SELECT settled_at FROM selfplay_shards WHERE id=?").bind(covered.lease_id).first<string>("settled_at"))!);
  await sweepArtifacts(ctx.env, end + 3 * DAY - 1);
  await pruneTrainingHistory(db, end + 3 * DAY - 1);
  const exists = (id: string) => db.prepare("SELECT id FROM selfplay_shards WHERE id=?").bind(id).first("id");
  expect(await exists(covered.lease_id)).toBe(covered.lease_id);
  await sweepArtifacts(ctx.env, end + 4 * DAY);
  await pruneTrainingHistory(db, end + 4 * DAY);
  expect(await exists(covered.lease_id)).toBeNull();
  expect(await exists(replay.lease_id)).toBe(replay.lease_id);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM uploads WHERE status='deleted'").first("n")).toBe(0);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM task_leases").first("n")).toBe(0);
  expect(await persistent()).toEqual(before);
  const state = await (await ctx.request("/api/v1/admin/state", { cookie: admin.cookie })).json() as any;
  expect(state.nodes.find((n: any) => n.id === actor.nodeId).self_check_failure).toBe("device_self_check_failed sample");
  const storage = await (await ctx.request("/api/v1/admin/storage", { cookie: admin.cookie })).json() as any;
  const objects = (await ctx.env.ARTIFACT_BUCKET.list()).objects;
  expect(storage.total_bytes).toBe(objects.reduce((n, o) => n + o.size, 0));
  const ledger = await db.prepare("SELECT SUM(size_bytes*json_array_length(grant_times)) AS bytes FROM uploads").first("bytes");
  expect(await db.prepare("SELECT upload_bytes FROM user_profiles WHERE user_id=?").bind(admin.user.id).first("upload_bytes")).toBe(ledger);
  learner.sessions = [];
  const recovered = (await lease(ctx, learner, "learner"))!;
  expect(recovered.payload.run).toMatchObject({ id: run.id, epoch: 1, current_round: 2 });
  expect(recovered.payload.shards[0]).toMatchObject({ shard_id: replay.lease_id, target_evals: replay.payload.target_evals });
  await prepareRound(ctx, learner, recovered);
  expect((await complete(ctx, learner, recovered.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: recovered.sessionId, shard_verdicts: [verdict(replay.lease_id)] })).status).toBe(200);
  expect((await persistent())[1]).toEqual(before[1]);
});

it("protects the exact model held by a live task after its round has aged out", async () => {
  const { ctx, actor, learner, admin, node } = await setup({ max_model_lag_rounds: 1, milestone_interval: 3 });
  await learnRound(ctx, learner);
  await playShard(ctx, actor);
  await learnRound(ctx, learner);
  const held = (await lease(ctx, actor, "actor"))!;
  const id = decodeURIComponent(new URL(held.payload.model_download.url).pathname.replace("/api/v1/blobs/", ""));
  const peer = await node("other-actor", ["actor"]);
  for (let round = 3; round <= 4; round++) {
    await playShard(ctx, peer);
    await learnRound(ctx, learner);
  }
  const preview = async () => (await (await ctx.request("/api/v1/admin/storage/cleanup", {
    cookie: admin.cookie, body: { file_ids: [id], dry_run: true },
  })).json()) as any;
  expect(await preview()).toMatchObject({ count: 0, rejected: [{ id, reason: "active_task" }] });
  expect((await ctx.request(`/api/v1/tasks/${held.lease_id}/fail`, {
    key: actor.key, body: { node_id: actor.nodeId, error: "stopped" },
  })).status).toBe(200);
  expect(await preview()).toMatchObject({ count: 1, file_ids: [id] });
});

it("holds a deleted upload's quota through the last millisecond of its grant window", async () => {
  const { ctx, actor, learner, admin, run } = await setup();
  await learnRound(ctx, learner);
  await playShard(ctx, actor);
  await learnRound(ctx, learner);
  expect((await ctx.request(`/api/v1/admin/runs/${run.id}`, {
    cookie: admin.cookie, method: "PATCH", body: { status: "archived" },
  })).status).toBe(200);
  const db = ctx.env.DB;
  const file = (await db.prepare("SELECT id, last_grant_at, size_bytes FROM uploads WHERE kind='actor_model' AND round=1")
    .first<{ id: string; last_grant_at: string; size_bytes: number }>())!;
  const cleanup = await ctx.request("/api/v1/admin/storage/cleanup", { cookie: admin.cookie, body: { dry_run: false, file_ids: [file.id] } });
  expect(await cleanup.json()).toMatchObject({ count: 1 });
  const quota = () => db.prepare("SELECT upload_bytes FROM user_profiles WHERE user_id=?").bind(admin.user.id).first<number>("upload_bytes");
  const charged = (await quota())!;
  const expiry = Date.parse(file.last_grant_at) + DAY;
  await pruneTrainingHistory(db, expiry - 1);
  expect(await quota()).toBe(charged);
  expect(await db.prepare("SELECT status FROM uploads WHERE id=?").bind(file.id).first("status")).toBe("deleted");
  await pruneTrainingHistory(db, expiry);
  expect(await quota()).toBe(charged - file.size_bytes);
  expect(await db.prepare("SELECT id FROM uploads WHERE id=?").bind(file.id).first()).toBeNull();
});
