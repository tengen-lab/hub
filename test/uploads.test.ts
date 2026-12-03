import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { sweepArtifacts } from "../src/uploads";
import { sha256, putBlob, requestUpload, type TestNode, upload } from "./helpers";

import { setup, lease, complete, verdict, prepareRound, learnRound, playShard, type Ctx } from "./training";

const runState = (ctx: Ctx, id: string) =>
  ctx.env.DB.prepare("SELECT current_round, status FROM training_runs WHERE id = ?").bind(id).first();

describe("open-ended runs", () => {
  it("keeps training past any round count when target_rounds is 0", async () => {
    const { ctx, run, learner, actor } = await setup();
    expect(run.target_rounds).toBe(0);
    await learnRound(ctx, learner);
    for (let i = 0; i < 4; i++) {
      await playShard(ctx, actor);
      await learnRound(ctx, learner);
    }
    expect(await runState(ctx, run.id)).toEqual({ current_round: 5, status: "active" });
  });

  it("stops at target_rounds when one is set", async () => {
    const { ctx, run, learner } = await setup({ target_rounds: 1 });
    await learnRound(ctx, learner);
    expect(await runState(ctx, run.id)).toEqual({ current_round: 1, status: "completed" });
  });

  it("leases evaluations only to nodes with the engine, and keeps the rollout driver out of real runs", async () => {
    const { ctx, node, learner, actor } = await setup();
    await learnRound(ctx, learner);
    expect(await lease(ctx, actor, "actor", "rust_rollout")).toBeNull();
    await playShard(ctx, actor);
    await learnRound(ctx, learner);

    expect(await lease(ctx, actor, "evaluator")).toBeNull();
    expect(await lease(ctx, await node("rapfi-box", ["evaluator"], ["rapfi"]), "evaluator")).toBeNull();
    const ev = await lease(ctx, await node("katago-box", ["evaluator"], ["katago"]), "evaluator");
    expect(ev!.payload).toMatchObject({ kind: "eval_milestone", milestone: 2 });
  });

  it("only advances one round per lease and ignores shards the lease did not offer", async () => {
    const { ctx, run, learner, actor } = await setup();
    await learnRound(ctx, learner);
    const l = await playShard(ctx, actor);
    const other = await ctx.env.DB.prepare("SELECT id FROM selfplay_shards WHERE id = ?").bind(l.lease_id).first<{ id: string }>();
    const current = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, current);
    const foreign = await playShard(ctx, actor);
    const foreignId = await ctx.env.DB.prepare("SELECT id FROM selfplay_shards WHERE id = ?")
      .bind(foreign.lease_id).first<string>("id");
    for (const bad of [[verdict(foreignId!, { outcome: "rejected", reason_code: "violation" })], [], [verdict(other!.id), verdict(other!.id)]]) {
      const rejected = await complete(ctx, learner, current.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: current.sessionId, shard_verdicts: bad });
      expect(rejected.status).toBe(400);
    }
    expect((await complete(ctx, learner, current.lease_id, {
      kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: current.sessionId, shard_verdicts: [verdict(other!.id, { outcome: "deferred" })],
    })).status).toBe(200);
    const row = await ctx.env.DB.prepare("SELECT status FROM selfplay_shards WHERE id = ?").bind(other!.id).first();
    expect(row).toEqual({ status: "pending" });

    const late = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, late);
    await ctx.env.DB.prepare("UPDATE training_runs SET current_round = 9 WHERE id = ?").bind(run.id).run();
    const res = await complete(ctx, learner, late.lease_id, { kind: "learn_done" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "round_already_advanced" });
  });
});

describe("artifact uploads", () => {
  it("grants links only for what the lease should produce, within size limits", async () => {
    const { ctx, node, learner, actor } = await setup();
    const l = (await lease(ctx, learner, "learner"))!;
    const ask = async (n: TestNode, kind: string, extra = {}) => {
      const res = await requestUpload(ctx, n, l.lease_id, kind, "data", extra);
      return [res.status, ((await res.json()) as { error?: string }).error];
    };
    expect(await ask(learner, "shard")).toEqual([400, "artifact_kind_not_expected"]);
    expect(await ask(learner, "milestone")).toEqual([400, "artifact_kind_not_expected"]);
    expect(await ask(learner, "toString")).toEqual([400, "artifact_kind_not_expected"]);
    expect(await ask(learner, "actor_model", { size_bytes: 2 ** 40 })).toEqual([413, "artifact_too_large"]);
    expect(await ask(learner, "actor_model", { size_bytes: 1.5 })).toEqual([400, "invalid_size_bytes"]);
    expect(await ask(learner, "actor_model", { sha256: "nope" })).toEqual([400, "invalid_sha256"]);
    expect(await ask(await node("stranger", ["actor"]), "actor_model")).toEqual([404, "lease_not_found"]);
    expect(await ask(learner, "actor_model")).toEqual([201, undefined]);
    expect(actor.nodeId).not.toBe(learner.nodeId);
  });

  it("rejects bytes that differ from what was declared, and never overwrites", async () => {
    const { ctx, learner } = await setup();
    const l = (await lease(ctx, learner, "learner"))!;
    const grant = (await (await requestUpload(ctx, learner, l.lease_id, "actor_model", "weights")).json()) as {
      url: string;
      headers: Record<string, string>;
    };
    const tampered = { ...grant, url: grant.url.replace("size=7", "size=9"), headers: { ...grant.headers, "content-length": "9" } };
    expect((await putBlob(ctx, tampered, "weights!!")).status).toBe(403);
    expect((await putBlob(ctx, { ...grant, headers: { ...grant.headers, "content-length": "9" } }, "weights!!")).status).toBe(403);
    expect((await putBlob(ctx, grant, "WEIGHTS")).status).toBe(400);
    expect((await putBlob(ctx, grant, "weights")).status).toBe(200);
    expect((await putBlob(ctx, grant, "weights")).status).toBe(412);
    // A different digest gets its own object; the original is immutable.
    await upload(ctx, learner, l.lease_id, "actor_model", "weights-v2");
  });

  it("refuses completion until every artifact is in the bucket at its declared size", async () => {
    const { ctx, learner } = await setup();
    const l = (await lease(ctx, learner, "learner"))!;
    const done = async () => {
      const res = await complete(ctx, learner, l.lease_id, {
        kind: "learn_done", rows_added: 0, samples_trained: 0,
        shard_verdicts: [], session_id: "test-session",
        actor_model: { object_key: "runs/other/model.pt", sha256: "x", size_bytes: 1 },
      });
      return [res.status, await res.json()];
    };
    expect(await done()).toEqual([400, { error: "missing_artifact", kind: "actor_model" }]);
    await upload(ctx, learner, l.lease_id, "actor_model", "a");
    await requestUpload(ctx, learner, l.lease_id, "resume", "resume");
    expect(await done()).toEqual([400, { error: "missing_artifact", kind: "resume" }]);
    const { object_key } = (await ctx.env.DB.prepare("SELECT object_key FROM uploads WHERE kind = 'resume'").first<{ object_key: string }>())!;
    await ctx.env.ARTIFACT_BUCKET.put(object_key, "wrong size");
    expect(await done()).toEqual([400, { error: "artifact_size_mismatch", kind: "resume" }]);
    await upload(ctx, learner, l.lease_id, "resume", "resume");
    expect((await done())[0]).toBe(200);
  });

  it("caps daily upload volume per account", async () => {
    const { ctx, learner } = await setup();
    const l = (await lease(ctx, learner, "learner"))!;
    await upload(ctx, learner, l.lease_id, "resume", "seed");
    await ctx.env.DB.prepare("UPDATE uploads SET size_bytes=?, grant_times=json_array(?) WHERE kind='resume'")
      .bind(100 * 1024 ** 3,Date.now()).run();
    await ctx.env.DB.prepare("UPDATE user_profiles SET upload_bytes=? WHERE role='admin'").bind(100 * 1024 ** 3).run();
    expect((await requestUpload(ctx, learner, l.lease_id, "actor_model", "a")).status).toBe(429);
    await ctx.env.DB.prepare("UPDATE uploads SET grant_times=json_array(1)").run();
    expect((await requestUpload(ctx, learner, l.lease_id, "actor_model", "a")).status).toBe(201);
  });

  it("sweeps abandoned files, consumed shards and old checkpoints but keeps milestones and current weights", async () => {
    const { ctx, learner, actor } = await setup({ max_model_lag_rounds: 4 });
    await learnRound(ctx, learner);
    for (let i = 0; i < 5; i++) {
      await playShard(ctx, actor);
      await learnRound(ctx, learner);
    }
    const stray = (await lease(ctx, actor, "actor"))!;
    await upload(ctx, actor, stray.lease_id, "shard", "stray");
    await ctx.request(`/api/v1/tasks/${stray.lease_id}/fail`, { key: actor.key, body: { node_id: actor.nodeId, error: "x" } });

    expect(await sweepArtifacts(ctx.env)).toBe(0);
    const day = 24 * 3600_000;
    const rows = async () =>
      (
        await ctx.env.DB.prepare(
          "SELECT kind, group_concat(round) AS rounds FROM (SELECT kind, round FROM uploads WHERE status <> 'deleted' ORDER BY kind, round) GROUP BY kind",
        ).all()
      ).results;
    await sweepArtifacts(ctx.env, Date.now() + 2 * day);
    expect(await rows()).toEqual([
      { kind: "actor_model", rounds: "1,2,3,4,5,6" },
      { kind: "resume", rounds: "2,4,6" },
      { kind: "shard", rounds: "1,2,3,4,5" },
    ]);
    await worker.scheduled({} as ScheduledController, ctx.env);
    await sweepArtifacts(ctx.env, Date.now() + 8 * day);
    expect((await rows()).map((r) => r.kind)).toEqual(["actor_model", "resume"]);
    expect((await ctx.env.ARTIFACT_BUCKET.list()).objects).toHaveLength(9);
  });
});
