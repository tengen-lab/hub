import { expect, it } from "vitest";
import { actorBudget, learnerRetryDelay, nextBatchEta, supplyLimit } from "../src/dispatch";
import { upload } from "./helpers";
import {
  setup,
  lease,
  prepareRound,
  complete,
  learnRound,
  playShard,
  learnReport,
  verdict,
} from "./training";

it("grants credit only for accepted root positions and restores the checkpoint balance after rollback", async () => {
  const { ctx, run, learner, actor } = await setup({
    samples_per_round: 1024,
    reuse: 4,
    milestone_interval: 2,
  });
  const initial = (await lease(ctx, learner, "learner"))!;
  await prepareRound(ctx, learner, initial);
  const submit = (l: typeof initial, fields: Record<string, unknown>) =>
    complete(ctx, learner, l.lease_id, { ...learnReport(l), ...fields });
  for (const fields of [
    { rows_added: 1 },
    { samples_trained: 1 },
    { rows_added: null },
    { samples_trained: -1 },
    { samples_trained: 0.5 },
    { samples_trained: undefined },
  ]) {
    expect((await submit(initial, fields)).status).toBe(400);
  }
  expect((await submit(initial, {})).status).toBe(200);
  await playShard(ctx, actor, 128);
  expect(await lease(ctx, learner, "learner")).toBeNull();
  await playShard(ctx, actor, 128);
  const l = (await lease(ctx, learner, "learner"))!;
  await prepareRound(ctx, learner, l);
  const checked = l.payload.shards.map((s: any, i: number) =>
    verdict(
      s.shard_id,
      i
        ? {
            outcome: "rejected",
            reason_code: "corrupt",
            reason: "根局面数不符",
            games_verified: 0,
            evals_verified: 0,
          }
        : {},
    ),
  );
  for (const [rows_added, samples_trained] of [
    [129, 500],
    [128, 513],
  ]) {
    expect(
      (
        await submit(l, {
          shard_verdicts: checked,
          rows_added,
          samples_trained,
        })
      ).status,
    ).toBe(400);
  }
  const partial = {
    shard_verdicts: checked,
    rows_added: 128,
    samples_trained: 500,
  };
  expect(
    (await Promise.all([submit(l, partial), submit(l, partial)])).every(
      (r) => r.status === 200,
    ),
  ).toBe(true);
  await playShard(ctx, actor, 252);
  expect(await lease(ctx, learner, "learner")).toBeNull();
  await playShard(ctx, actor, 1);
  const next = (await lease(ctx, learner, "learner"))!;
  expect(next.payload.run.sample_credit).toBe(12);
  await prepareRound(ctx, learner, next);
  expect((await submit(next, { samples_trained: 0 })).status).toBe(200);
  learner.sessions = [];
  const recovered = (await lease(ctx, learner, "learner"))!;
  expect(recovered.payload.run).toMatchObject({
    id: run.id,
    epoch: 1,
    current_round: 2,
    sample_credit: 12,
    total_rows: 128,
  });
  expect(
    recovered.payload.shards
      .map((s: any) => s.rows_count)
      .sort((a: number, b: number) => a - b),
  ).toEqual([1, 252]);
  expect(
    await ctx.env.DB.prepare(
      "SELECT total_samples_trained FROM training_runs",
    ).first("total_samples_trained"),
  ).toBe(500);
});

it("admits a whole oversize shard, caps carry at one round and spends it without another actor", async () => {
  const { ctx, actor, learner } = await setup({ samples_per_round: 4096 });
  await learnRound(ctx, learner);
  await playShard(ctx, actor, 10000);
  expect(await lease(ctx, actor, "actor")).toBeNull();
  const l = await learnRound(ctx, learner);
  expect(l.payload.shards[0].rows_count).toBe(10000);
  const next = await learnRound(ctx, learner);
  expect(next.payload.shards).toEqual([]);
  expect(next.payload.run.sample_credit).toBe(4096);
  expect(
    await ctx.env.DB.prepare(
      "SELECT total_samples_trained,total_rows,sample_credit FROM training_runs",
    ).first(),
  ).toEqual({
    total_samples_trained: 8192,
    total_rows: 10000,
    sample_credit: 0,
  });
  expect(await lease(ctx, learner, "learner")).toBeNull();
});

it("sizes a node's work from its measured rate, and uses rows for arrivals and lag", async () => {
  expect(actorBudget(65536, 4, 32, null)).toBe(64000);
  expect(actorBudget(65536, 4, 32, 100)).toBe(32000);
  expect(actorBudget(65536, 4, 32, 2000)).toBe(180000);
  expect(actorBudget(65536, 4, 32, 10000)).toBe(262144);
  // Slow transfers make each batch longer, never shorter.
  expect(actorBudget(65536, 4, 32, 1000, 30)).toBe(90000);
  expect(actorBudget(65536, 4, 32, 1000, 240)).toBe(240000);
  expect(actorBudget(65536, 4, 32, 2000, 240)).toBe(262144);
  expect(
    nextBatchEta(100, [
      { seconds: 40, rows: 12 },
      { seconds: 8, rows: 95 },
    ]),
  ).toBe(40);
  expect(
    nextBatchEta(108, [
      { seconds: 40, rows: 12 },
      { seconds: 8, rows: 95 },
    ]),
  ).toBe(Infinity);
  expect(
    nextBatchEta(
      16384,
      [
        { seconds: 30, rows: 7350 },
        { seconds: 45, rows: 7350 },
      ],
      163.33,
    ),
  ).toBeCloseTo(45 + 1684 / 163.33, 5);
  expect(learnerRetryDelay(0)).toBe(2);
  expect(learnerRetryDelay(6)).toBe(2);
  expect(learnerRetryDelay(15)).toBe(5);
  expect(learnerRetryDelay(60)).toBe(8);
  expect(learnerRetryDelay(Infinity)).toBe(5);
  expect(supplyLimit(65536, 4, 0, null, true)).toBe(0);
  const { ctx, learner, actor, node } = await setup({
    samples_per_round: 65536,
  });
  await learnRound(ctx, learner);
  const a = await playShard(ctx, actor, 2000);
  expect(a.payload.target_evals).toBe(64000);
  await ctx.env.DB.prepare(
    "UPDATE node_run_speeds SET actor_seconds=32 WHERE node_id=?",
  )
    .bind(actor.nodeId)
    .run();
  expect((await lease(ctx, actor, "actor"))!.payload.target_evals).toBe(180000);
  expect(
    (await lease(ctx, await node("cold", ["actor"]), "actor"))!.payload
      .target_evals,
  ).toBe(64000);
});

it("keeps batches large when a node spends most of its time on transfers", async () => {
  const { ctx, learner, actor } = await setup({ samples_per_round: 65536 });
  await learnRound(ctx, learner);
  const db = ctx.env.DB;
  const speed = () => db.prepare("SELECT actor_seconds AS total, actor_play_seconds AS play, actor_evals AS evals FROM node_run_speeds WHERE node_id=?")
    .bind(actor.nodeId).first<{ total: number; play: number; evals: number }>();
  const play = async () => {
    const l = (await lease(ctx, actor, "actor"))!;
    await db.prepare("UPDATE task_leases SET leased_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-280 seconds') WHERE id=?").bind(l.lease_id).run();
    await upload(ctx, actor, l.lease_id, "shard", `shard_${l.lease_id}`);
    const evals = l.payload.target_evals;
    const res = await ctx.request(`/api/v1/tasks/${l.lease_id}/complete`, { key: actor.key, body: {
      node_id: actor.nodeId, timings: { run: evals / 1600, total: 280 },
      report: { kind: "self_play_done", epoch: l.payload.run.epoch, model_rounds: [l.payload.model_round], evals_spent: evals, rows_count: evals / 32 },
    } });
    expect(res.status).toBe(200);
    return evals;
  };
  expect(await play()).toBe(64000);
  const first = (await speed())!;
  expect(first.total).toBeGreaterThan(279);
  expect(first.play).toBeCloseTo(40, 3);
  // 1600 evals/s while playing and 240 s of transfers: the next batch must not shrink.
  expect(await play()).toBeGreaterThan(250000);
  const second = (await speed())!;
  expect(second.evals / second.play).toBeCloseTo(1600, 0);
});

it("uses training defaults and rejects invalid run parameters", async () => {
  const { ctx, admin } = await setup();
  const create = (fields: Record<string, unknown>) =>
    ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { game: "go9", arm: "mini", ...fields },
    });
  const r = await create({});
  expect(r.status).toBe(201);
  const { run } = (await r.json()) as any;
  expect(run).toMatchObject({
    samples_per_round: 65536,
    reuse: 4,
    sample_credit: 0,
    total_samples_trained: 0,
  });
  for (const fields of [
    { reuse: 0 },
    { samples_per_round: -1 },
    { reuse: 1.5 },
    { evals_per_shard: 64000 },
  ])
    expect((await create(fields)).status).toBe(400);
});

it("closes the supply limit atomically when last-slot actor requests arrive together", async () => {
  const { ctx, learner, node, actor } = await setup({
    samples_per_round: 4096,
  });
  await learnRound(ctx, learner);
  await playShard(ctx, actor, 3900);
  const peers = await Promise.all([node("a", ["actor"]), node("b", ["actor"])]);
  const leases = await Promise.all(peers.map((n) => lease(ctx, n, "actor")));
  expect(leases.filter(Boolean)).toHaveLength(1);
});
