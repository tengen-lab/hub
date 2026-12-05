import { expect, it } from "vitest";
import {
  setup,
  learnRound,
  playShard,
  lease,
  prepareRound,
  learnReport,
  complete,
} from "./training";
import { upload, requestUpload } from "./helpers";
import { sweepArtifacts } from "../src/uploads";

const totals = {
  round: 430,
  total_evals: 123456,
  total_games: 80,
  total_rows: 999,
  total_flops: 5e15,
  samples_trained: 6000,
};
const config = { training: { batch: 512, options: [1, 2] }, board: "xq" };
const spec = {
  game: "xiangqi",
  arm: "XQ_b6c512",
  seed: 17,
  samples_per_round: 65536,
  reuse: 4,
  milestone_interval: 5,
  config_overrides: config,
};
const point = (round: number) => ({
  round,
  total_evals: 100 + round,
  loss_total: 1.2,
  loss_policy: 0.95,
  loss_value: 0.25,
  created_at: "2026-12-03T10:00:00.000Z",
  wall_sec: 50,
});
const imported = {
  kind: "import_done",
  round: 430,
  arm: "XQ_b6c512",
  seed: 17,
  samples_per_round: 65536,
  config_overrides: { board: "xq", training: { options: [1, 2], batch: 512 } },
};
async function fixture(history: Record<string, unknown> = totals) {
  const world = await setup();
  const { ctx, admin, learner } = world;
  const create = (imp: unknown) =>
    ctx.request("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: { ...spec, import: imp },
    });
  const r = await create(history);
  expect(r.status).toBe(201);
  const { run } = (await r.json()) as any;
  const get = () =>
    ctx.env.DB.prepare("SELECT * FROM training_runs WHERE id=?")
      .bind(run.id)
      .first<any>();
  const claim = (n = learner) =>
    ctx.request("/api/v1/tasks/import", {
      key: n.key,
      body: { node_id: n.nodeId, run_id: run.id },
    });
  const patch = (status: string) =>
    ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie,
      method: "PATCH",
      body: { status },
    });
  const finish = (id: string, report = imported, next: unknown = null) =>
    ctx.request(`/api/v1/tasks/${id}/complete`, {
      key: learner.key,
      body: { node_id: learner.nodeId, report, next },
    });
  return { ...world, importRun: run, claim, patch, finish, get, create };
}

it("validates import history atomically and renders sparse loss points", async () => {
  const { ctx, create, importRun } = await fixture({
    ...totals,
    round: 10000,
    metrics: [point(1), point(333), point(9801)],
  });
  const before = await ctx.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM training_runs",
  ).first("n");
  for (const [imp, field] of [
    [{ ...totals, round: 0 }, "import.round"],
    [{ ...totals, total_evals: -1 }, "import.total_evals"],
    [{ ...totals, samples_trained: 1.5 }, "import.samples_trained"],
    [{ ...totals, metrics: [point(2), point(2)] }, "import.metrics[1].round"],
    [{ ...totals, metrics: [point(431)] }, "import.metrics[0].round"],
    [
      { ...totals, metrics: [{ ...point(2), loss_value: null }] },
      "import.metrics[0].loss_value",
    ],
    [{ ...totals, metrics: Array(2001).fill(point(1)) }, "import.metrics"],
  ] as const) {
    const r = await create(imp);
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ field });
  }
  expect(
    await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM training_runs").first(
      "n",
    ),
  ).toBe(before);
  const detail = (await (
    await ctx.request(`/api/v1/runs/${importRun.id}`)
  ).json()) as any;
  expect(detail.metrics.map((m: any) => m.round)).toEqual([1, 333, 9801]);
  expect(detail.metrics[1]).toMatchObject(point(333));
  const max = await create({
    ...totals,
    round: 2000,
    metrics: Array.from({ length: 2000 }, (_, i) => point(i + 1)),
  });
  expect(max.status).toBe(201);
});

it("restricts import to the creator's learner key and supports fail, expiry and a single concurrent claim", async () => {
  const { ctx, admin, learner, node, claim, patch, get, run, importRun } =
    await fixture();
  expect(await get()).toMatchObject({
    status: "paused",
    current_round: 430,
    latest_resume_key: null,
    total_evals: totals.total_evals,
  });
  expect((await patch("active")).status).toBe(409);
  expect(
    (
      await ctx.request("/api/v1/tasks/import", {
        cookie: admin.cookie,
        body: { node_id: learner.nodeId, run_id: importRun.id },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await ctx.request("/api/v1/tasks/import", {
        key: learner.key,
        body: { node_id: learner.nodeId, run_id: run.id },
      })
    ).status,
  ).toBe(409);
  const bob = await ctx.signupAndLogin("other@tengen.local");
  await ctx.request(`/api/v1/admin/users/${bob.user.id}/approve`, {
    cookie: admin.cookie,
    body: { approval_status: "approved", can_learn: true },
  });
  const k = await ctx.request("/api/v1/account/keys", {
    cookie: bob.cookie,
    body: { name: "peer" },
  });
  const peer = await node(
    "peer",
    ["learner"],
    [],
    ((await k.json()) as any).key,
  );
  expect((await claim(peer)).status).toBe(403);
  const replies = await Promise.all([claim(), claim()]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
  const first = ((await replies.find((r) => r.ok)!.json()) as any).lease;
  expect(first.payload).toMatchObject({
    kind: "import",
    round: 430,
    config_overrides: config,
    run: { id: importRun.id, arm: spec.arm, sample_credit: 0 },
  });
  const hb = await ctx.request(`/api/v1/tasks/${first.lease_id}/heartbeat`, {
    key: learner.key,
    body: { node_id: learner.nodeId, evals_done: 0, games_done: 0, sps: 0 },
  });
  expect(await hb.json()).toMatchObject({ cancel: false });
  await upload(ctx, learner, first.lease_id, "actor_model", "partial");
  await ctx.request(`/api/v1/tasks/${first.lease_id}/fail`, {
    key: learner.key,
    body: { node_id: learner.nodeId, error: "interrupted" },
  });
  const retry = ((await (await claim()).json()) as any).lease;
  await ctx.env.DB.prepare(
    "UPDATE task_leases SET expires_at='2000-01-01' WHERE id=?",
  )
    .bind(retry.lease_id)
    .run();
  expect((await claim()).status).toBe(200);
  await sweepArtifacts(ctx.env, Date.now() + 2 * 86400000);
  expect((await ctx.env.ARTIFACT_BUCKET.list()).objects).toHaveLength(0);
  expect(await get()).toMatchObject({
    latest_actor_model_key: null,
    latest_resume_key: null,
    status: "paused",
  });
});

it.each(["import first", "join first"])("preserves independent import work on a polling node (%s)", async (order) => {
  const { ctx, learner, claim, finish } = await fixture();
  const takeImport = async () => ((await (await claim()).json()) as any).lease;
  const takeJoin = () => lease(ctx, learner, "learner");
  const first = order === "import first" ? await takeImport() : await takeJoin();
  const second = order === "import first" ? await takeJoin() : await takeImport();
  const [imp, lost] = order === "import first" ? [first, second] : [second, first];
  const current = (await takeJoin())!;
  expect(current.lease_id).not.toBe(lost.lease_id);
  const active = await ctx.env.DB.prepare("SELECT id FROM task_leases WHERE node_id=? AND status='leased'").bind(learner.nodeId).all();
  expect(active.results.map(row => row.id).sort()).toEqual([imp.lease_id, current.lease_id].sort());
  expect(await ctx.env.DB.prepare("SELECT current_lease_id FROM node_presence WHERE id=?").bind(learner.nodeId).first("current_lease_id")).toBe(current.lease_id);
  await upload(ctx, learner, imp.lease_id, "actor_model", "imported weights");
  await upload(ctx, learner, imp.lease_id, "resume", "imported resume");
  expect((await finish(imp.lease_id)).ok).toBe(true);
  await prepareRound(ctx, learner, current);
  expect((await complete(ctx, learner, current.lease_id, learnReport(current))).ok).toBe(true);
});

it.each(["missing", "old"])("saves the next round when the imported checkpoint's metric is %s", async (metric) => {
  const metrics = metric === "missing"
    ? [{ ...point(429), created_at: new Date().toISOString() }]
    : [{ ...point(430), created_at: new Date(Date.now() - 21 * 60_000).toISOString() }];
  const { ctx, admin, run, actor, learner, claim, finish, patch } = await fixture({ ...totals, metrics });
  expect((await ctx.request(`/api/v1/admin/runs/${run.id}`, {
    cookie: admin.cookie, method: "PATCH", body: { status: "paused" },
  })).ok).toBe(true);
  const { lease: imp } = await (await claim()).json() as any;
  await upload(ctx, learner, imp.lease_id, "actor_model", "imported weights");
  await upload(ctx, learner, imp.lease_id, "resume", "imported resume");
  expect((await finish(imp.lease_id)).ok).toBe(true);
  expect((await patch("active")).ok).toBe(true);
  await playShard(ctx, actor, 16384);
  expect((await learnRound(ctx, learner)).payload).toMatchObject({ target_round: 431, upload_resume: true, is_milestone: false });
});

it("publishes both files once, stays paused, and recovers imported totals after the resident session is lost", async () => {
  const { ctx, admin, learner, actor, claim, patch, get, finish, importRun } =
    await fixture({ ...totals, metrics: [{ ...point(430), created_at: new Date().toISOString() }] });
  const { lease: l } = (await (await claim()).json()) as any;
  for (const [key, val] of Object.entries({
    round: 429,
    arm: "different",
    seed: 18,
    samples_per_round: 32768,
    config_overrides: { training: [] },
  })) {
    const r = await finish(l.lease_id, { ...imported, [key]: val });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ field: key });
  }
  expect(
    (
      await finish(l.lease_id, imported, {
        node_id: learner.nodeId,
        roles: ["actor"],
        games: [],
      })
    ).status,
  ).toBe(400);
  expect(
    (await requestUpload(ctx, learner, l.lease_id, "shard", "wrong")).status,
  ).toBe(400);
  await upload(ctx, learner, l.lease_id, "actor_model", "imported weights");
  expect((await finish(l.lease_id)).status).toBe(400);
  expect(await get()).toMatchObject({
    latest_actor_model_key: null,
    latest_resume_round: 0,
  });
  await upload(ctx, learner, l.lease_id, "resume", "imported resume");
  const both = await Promise.all([finish(l.lease_id), finish(l.lease_id)]);
  expect(both.every((r) => r.ok)).toBe(true);
  expect(await get()).toMatchObject({
    status: "paused",
    current_round: 430,
    latest_resume_round: 430,
    sample_credit: 0,
    session_id: null,
    total_samples_trained: 6000,
  });
  expect(
    await ctx.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action='run.import.complete'",
    ).first("n"),
  ).toBe(1);
  expect((await claim()).status).toBe(409);
  expect(
    await ctx.env.DB.prepare(
      "SELECT evals_contributed,games_contributed,gpu_seconds FROM user_profiles WHERE user_id=?",
    )
      .bind(admin.user.id)
      .first(),
  ).toEqual({ evals_contributed: 0, games_contributed: 0, gpu_seconds: 0 });
  expect((await patch("active")).status).toBe(200);
  // Restrict claims to the import destination while the fixture's other line is active.
  const take = async (n: typeof actor, role: string) =>
    (
      (await (
        await ctx.request("/api/v1/tasks/lease", {
          key: n.key,
          body: {
            node_id: n.nodeId,
            run_id: importRun.id,
            roles: [role],
            games: [],
            live_sessions: n.sessions ?? [],
          },
        })
      ).json()) as any
    ).lease;
  const a = await take(actor, "actor");
  await upload(ctx, actor, a.lease_id, "shard", "next games");
  expect(
    (
      await complete(ctx, actor, a.lease_id, {
        kind: "self_play_done",
        epoch: 0,
        model_rounds: [430],
        rows_count: 16384,
        evals_spent: 64000,
      })
    ).ok,
  ).toBe(true);
  const learn = await take(learner, "learner");
  expect(learn.payload).toMatchObject({
    target_round: 431,
    upload_resume: false,
    session_id: null,
    resume_download: { sha256: expect.any(String) },
  });
  await prepareRound(ctx, learner, learn);
  expect(
    (
      await complete(ctx, learner, learn.lease_id, {
        ...learnReport(learn),
        evals_added: 64000,
        games_added: 8,
        flops_added: 1e12,
      })
    ).ok,
  ).toBe(true);
  expect(await get()).toMatchObject({
    current_round: 431,
    total_samples_trained: 71536,
    total_rows: 17383,
  });
  learner.sessions = [];
  const restored = await take(learner, "learner");
  expect(restored.payload.run).toMatchObject({
    epoch: 1,
    current_round: 430,
    sample_credit: 0,
    total_rows: 999,
    total_games: 80,
    total_evals: 123456,
  });
  expect(await get()).toMatchObject({
    total_samples_trained: 6000,
    total_flops: 5e15,
  });
  expect(
    await ctx.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM eval_results WHERE run_id=?",
    )
      .bind(importRun.id)
      .first("n"),
  ).toBe(0);
  for (let r = 431; r <= 440; r++) {
    if (r > 431) {
      const job = await take(actor, "actor");
      await upload(ctx, actor, job.lease_id, "shard", "games" + r);
      expect(
        (
          await complete(ctx, actor, job.lease_id, {
            kind: "self_play_done",
            epoch: 1,
            model_rounds: [r - 1],
            rows_count: 16384,
            evals_spent: 64000,
          })
        ).ok,
      ).toBe(true);
    }
    const step = r === 431 ? restored : await take(learner, "learner");
    await prepareRound(ctx, learner, step);
    expect(
      (await complete(ctx, learner, step.lease_id, learnReport(step))).ok,
    ).toBe(true);
  }
  expect(await get()).toMatchObject({
    current_round: 440,
    total_samples_trained: 6000 + 65536 * 10,
    total_rows: 999 + 16384 * 10,
  });
  expect(
    (
      await ctx.env.DB.prepare(
        "SELECT milestone FROM eval_results WHERE run_id=? ORDER BY milestone",
      )
        .bind(importRun.id)
        .all()
    ).results,
  ).toEqual([{ milestone: 435 }, { milestone: 440 }]);
});
