import { expect, it, vi } from "vitest";
import {
  setup,
  lease,
  prepareRound,
  learnReport,
  learnRound,
  verdict,
} from "./training";
import { upload } from "./helpers";
import { cleanTimings, overviewTelemetry, summarizeActors, timingFields } from "../src/telemetry";

it("accepts nonnegative inference measurements without counting inference twice in run time", () => {
  const timings = { run: 8, total: 10, inference: 3.25, avg_inference_batch: 12.5 };
  expect(cleanTimings(timings)).toEqual(timings);
  expect(timingFields(cleanTimings(timings))).toMatchObject({ ...timings, other: 2, other_raw: 2 });
  for (const invalid of [-0.5, Infinity, NaN, "6", true]) {
    expect(cleanTimings({ inference: invalid, avg_inference_batch: invalid, run: 8 })).toEqual({ run: 8 });
  }
});

it("charts only what the learner measured and averages model age over shards", () => {
  const actor = (shards: number, avg_age: number) => ({ node_id: "a", shards, avg_age, rows: 10, evals_per_sec: 1, busy_pct: 1, seconds: {}, wait_reason: null });
  const raw = { learner: { node_id: "l", versions: {}, wait_reason: null, timings: cleanTimings({ steps: 0, grad_norm: 0.123456789, draws: 3, first_wins: 2.5, policy_top1: 1.2, fresh_policy_top1: 0.5, lr: NaN }) }, actors: [actor(3, 1), actor(1, 5)], before_learning: 1 };
  expect(overviewTelemetry(JSON.stringify(raw))?.learning).toEqual({ steps: 0, grad_norm: 0.12346, draws: 3, fresh_policy_top1: 0.5, model_age: 2 });
  expect(overviewTelemetry(JSON.stringify({ ...raw, learner: { ...raw.learner, timings: null }, actors: [] }))?.learning).toEqual({});
});

it("weights reported GPU batch sizes by verified evaluations within each actor", () => {
  const shard = (node_id: string, evals_verified: number, inference?: number, avg_inference_batch?: number) => ({
    node_id, rows_count: 1, model_round: 1, evals_verified, games_verified: 1,
    telemetry_json: JSON.stringify({ versions: {}, timings: { evals: 999, inference, avg_inference_batch } }),
  });
  const actors = summarizeActors([
    shard("a", 10, 1.25, 8), shard("b", 5, 0, 0), shard("a", 30, 2.5, 24),
    shard("c", 0, 1, 100), shard("a", 60, 0.75), shard("d", 5),
  ], 1);
  expect(actors.map(a => [a.node_id, a.inference, a.avg_inference_batch])).toEqual([
    ["a", 4.5, 20], ["b", 0, 0], ["c", 1, null], ["d", null, null],
  ]);
});

it("accepts self-check outlier counts from 0 through 64 and drops invalid observations", () => {
  for (const count of [0, 1, 63, 64]) {
    expect(cleanTimings({ self_check_outliers: count })).toEqual({ self_check_outliers: count });
  }
  for (const count of [-1, 65, 1.5, NaN, Infinity, "0", null, true]) {
    expect(cleanTimings({ self_check_outliers: count, total: 1 })).toEqual({ total: 1 });
    expect(timingFields(cleanTimings({ self_check_outliers: count }))).toHaveProperty("self_check_outliers", null);
  }
});

it("sums reported outliers separately for each actor and preserves missing and zero counts", () => {
  const shard = (node_id: string, count?: number) => ({
    node_id, rows_count: 1, model_round: 1, evals_verified: 1, games_verified: 1,
    telemetry_json: JSON.stringify({ versions: {}, timings: { self_check_outliers: count } }),
  });
  const actors = summarizeActors([
    shard("a", 64), shard("b", 0), shard("a"), shard("c"), shard("a", 2),
  ], 1);
  expect(actors.map(a => [a.node_id, a.self_check_outliers])).toEqual([["a", 66], ["b", 0], ["c", null]]);
});

it("keeps only bounded lower-case inference backend names", () => {
  for (const backend of ["native-cuda", "ort-webgpu", "ort-cuda", "pytorch", "0", "a".repeat(32)]) {
    expect(cleanTimings({ actor_backend: backend })).toEqual({ actor_backend: backend });
  }
  for (const backend of ["", "a".repeat(33), "ORT", "ort_cuda", "a b", "cuda\n", 123, {}, null]) {
    expect(cleanTimings({ actor_backend: backend })).toBeNull();
    expect(timingFields(cleanTimings({ total: 1, actor_backend: backend })).actor_backend).toBeNull();
  }
});

it("normalizes optional observations without accepting unbounded data or counting retry and wait twice", () => {
  const clean = cleanTimings({
    unknown: "x".repeat(64000),
    gpu_model: "x".repeat(1000),
    gpu_util_pct: 102,
    rows: 0.5,
    compile: Infinity,
    upload: -1,
    wait_before: 50,
    total: 10,
    run: 9,
    download: 2,
    deliver_retries: { count: 2, seconds: 8 },
  });
  expect(timingFields(clean)).toMatchObject({
    gpu_model: null,
    gpu_util_pct: null,
    rows: null,
    compile: null,
    upload: null,
    other: 0,
    other_raw: -1,
    deliver_retries: { count: 2, seconds: 8 },
  });
  expect(cleanTimings(["old"])).toBeNull();
});

it("exports per-round and per-task observations and keeps private fields off the public run", async () => {
  const { ctx, run, learner, actor, admin } = await setup({
    milestone_interval: 16,
  });
  const db = ctx.env.DB;
  await ctx.request("/api/v1/nodes/register", {
    key: actor.key,
    body: {
      node_name: "actor",
      machine_fingerprint: "actor",
      roles: ["actor"],
      capabilities: {
        client_version: 3,
        gpu_name: "GPU A",
        actor_backend: "pytorch",
        engine_commit: "a".repeat(40),
        engine_dirty: true,
        driver_version: "570.23",
        torch_version: "2.9.1",
      },
    },
  });
  await learnRound(ctx, learner);
  const backends = ["ort-webgpu", "native-cuda", "ort-webgpu"];
  for (const [i, backend] of backends.entries()) {
    const l = (await lease(ctx, actor, "actor"))!;
    await upload(ctx, actor, l.lease_id, "shard", "moves" + i);
    expect(
      (
        await ctx.request(`/api/v1/tasks/${l.lease_id}/complete`, {
          key: actor.key,
          body: {
            node_id: actor.nodeId,
            report: {
              kind: "self_play_done",
              epoch: 0,
              model_rounds: [1],
              rows_count: 1024,
              evals_spent: 32000,
            },
            timings: {
              run: 8,
              wait_before: 2,
              download: 1,
              upload: 1,
              total: 10,
              gpu_util_pct: 80,
              upload_bytes: 4,
              gpu_model: "private-device",
              actor_backend: backend,
              self_check_outliers: [64, 65, 2][i],
              inference: [1.5, 2, 4][i],
              avg_inference_batch: [8, 24, 16][i],
              unexpected: "10.0.0.1",
            },
          },
        })
      ).status,
    ).toBe(200);
  }
  const l = (await lease(ctx, learner, "learner"))!;
  await prepareRound(ctx, learner, l);
  const timings = {
    wait_before: 2,
    total: 20,
    verify: { replay: 1, recompute: 1, research: 1 },
    train: 12,
    self_check: 1,
    compress: 1,
    upload: 2,
    steps: 4,
    lr: 0.01,
    grad_norm: 0.4,
    gpu_model: "private-device",
  };
  const done = () =>
    ctx.request(`/api/v1/tasks/${l.lease_id}/complete`, {
      key: learner.key,
      body: { node_id: learner.nodeId, report: learnReport(l), timings },
    });
  expect((await Promise.all([done(), done()])).every((r) => r.ok)).toBe(true);
  const get = (p: string) => ctx.request(p, { cookie: admin.cookie });
  const base = `/api/v1/admin/runs/${run.id}/telemetry`;
  expect((await ctx.request(base, { key: actor.key })).status).toBe(403);
  const { rounds } = (await (await get(base + "?from=2&to=2")).json()) as any;
  expect(rounds).toHaveLength(1);
  expect(rounds[0]).toMatchObject({
    learner: {
      node_id: learner.nodeId,
      timings: { other: 1, other_raw: 1, train: 12, gpu_util_pct: null },
    },
    phases: { train: 12, verify: 4, transfer: 3, other: 1 },
    actors: [
      {
        node_id: actor.nodeId,
        actor_backends: ["native-cuda", "ort-webgpu"],
        self_check_outliers: 66,
        inference: 7.5,
        avg_inference_batch: 16,
        shards: 3,
        evals: 180,
        rows: 3072,
        seconds: { run: 24, wait_before: 6 },
        avg_age: 0,
        gpu_util_pct: 80,
        bytes: { upload_bytes: 12 },
        versions: { engine_dirty: true, engine_commit: "a".repeat(40) },
      },
    ],
  });
  const csv = await (await get(base + "?format=csv")).text();
  expect(csv.split("\r\n")).toHaveLength(4);
  expect(csv).toContain('""self_check_outliers"":66');
  expect(csv).toContain('""inference"":7.5');
  expect(csv).toContain('""avg_inference_batch"":16');
  const archive = await (await ctx.request(`/api/v1/runs/${run.id}`)).json() as any;
  // 档案只带训练页要用的部分；每轮用时和机器速度在 /timing
  expect(archive.metrics.at(-1).telemetry).toEqual({ learning: expect.objectContaining({ grad_norm: 0.4, lr: 0.01, steps: 4 }), rows: { [actor.nodeId]: expect.any(Number) } });
  expect(archive).not.toHaveProperty("evaluation_machines");
  const timingRes = await ctx.request(`/api/v1/runs/${run.id}/timing`);
  expect(timingRes.status).toBe(200);
  const timing = await timingRes.clone().json() as any;
  expect(timing.rounds.at(-1)).toEqual({ round: archive.metrics.at(-1).round, phases: { wait: expect.any(Number), train: 12, verify: 4, transfer: 3, other: 1 } });
  expect(timing.rates).toEqual(expect.arrayContaining([
    { node_id: learner.nodeId, role: "learner", rate: 4 / 12 },
    expect.objectContaining({ node_id: actor.nodeId, role: "actor" }),
  ]));
  const zoom = await (await ctx.request(`/api/v1/runs/${run.id}/metrics/1/9`)).json() as any;
  expect(zoom.metrics.at(-1).telemetry).toMatchObject({ rows: archive.metrics.at(-1).telemetry.rows, phases: { train: 12 } });
  expect((await ctx.request("/api/v1/runs/run_nope/timing")).status).toBe(404);
  const pub = [JSON.stringify(archive), await timingRes.text(), await (await ctx.request(`/api/v1/runs/${run.id}/games`)).text()].join("\n");
  for (const privateText of [
    "private-device",
    "ort-webgpu",
    "10.0.0.1",
    "a".repeat(40),
    "telemetry_json",
    "error_text",
  ])
    expect(pub).not.toContain(privateText);
  for (const path of ["/api/v1/dashboard/overview", "/api/v1/admin/state", "/api/v1/me"]) {
    const { nodes } = await (await get(path)).json() as any;
    const card = nodes.find((n: any) => n.id === actor.nodeId);
    expect(card).toMatchObject({ gpu_name: "GPU A", actor_backend: "pytorch" });
    if (path === "/api/v1/dashboard/overview") expect(card).not.toHaveProperty("capabilities_json");
  }
  const failed = (await lease(ctx, actor, "actor"))!;
  expect(
    (
      await ctx.request(`/api/v1/tasks/${failed.lease_id}/fail`, {
        key: actor.key,
        body: {
          node_id: actor.nodeId,
          error: "disk https://host/?sig=secret",
          timings: { total: 3, actor_backend: "ort-cuda", self_check_outliers: 0, bad: 5 },
        },
      })
    ).ok,
  ).toBe(true);
  const { tasks } = (await (
    await get(
      `/api/v1/admin/telemetry/tasks?run=${run.id}&kind=self_play_batch&node=${actor.nodeId}`,
    )
  ).json()) as any;
  expect(tasks).toHaveLength(4);
  expect(tasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ timings: expect.objectContaining({ run: 8, inference: 1.5, avg_inference_batch: 8, other_raw: 0 }) }),
  ]));
  const completedBackends = tasks.filter((r: any) => r.status === "completed").map((r: any) => r.timings.actor_backend);
  expect(completedBackends.sort()).toEqual([...backends].sort());
  expect(tasks.filter((r: any) => r.status === "completed").map((r: any) => r.timings.self_check_outliers))
    .toEqual(expect.arrayContaining([64, null, 2]));
  expect(tasks.find((r: any) => r.status === "failed")).toMatchObject({
    error_text: "disk [url]",
    timings: { total: 3, other: 3, run: null, actor_backend: "ort-cuda", self_check_outliers: 0 },
  });
  expect(
    await db.prepare("SELECT COUNT(*) n FROM round_metrics").first("n"),
  ).toBe(2);
  await db.prepare(`UPDATE round_metrics SET telemetry_json=json_remove(telemetry_json,'$.actors[0].actor_backends',
    '$.actors[0].self_check_outliers','$.actors[0].inference','$.actors[0].avg_inference_batch') WHERE run_id=? AND round=2`)
    .bind(run.id).run();
  const historic = await (await get(base + "?from=2&to=2")).json() as any;
  expect(historic.rounds[0].actors[0].actor_backends).toEqual([]);
  expect(historic.rounds[0].actors[0].self_check_outliers).toBeNull();
  expect(historic.rounds[0].actors[0]).toMatchObject({ inference: null, avg_inference_batch: null });
});

it("preserves registered capabilities and omits invalid backends from public node details", async () => {
  const { ctx, actor } = await setup();
  const capabilities = { client_version: 3, actor_backend: { implementation:"local" } };
  await ctx.request("/api/v1/nodes/register", { key:actor.key, body:{
    node_name:"actor", machine_fingerprint:"actor", roles:["actor"], capabilities,
  } });
  const raw = await ctx.env.DB.prepare("SELECT capabilities_json FROM worker_nodes WHERE id=?").bind(actor.nodeId).first<string>("capabilities_json");
  expect(JSON.parse(raw!)).toEqual(capabilities);
  const { nodes } = await (await ctx.request("/api/v1/dashboard/overview")).json() as any;
  expect(nodes.find((n: any) => n.id === actor.nodeId).actor_backend).toBeNull();
});

it("logs one structured request with real per-request D1 counts and a route without query values", async () => {
  const { ctx, actor, learner } = await setup();
  await learnRound(ctx, learner);
  const log = vi.spyOn(console, "log");
  try {
    await ctx.request("/api/v1/tasks/lease?sig=do-not-log", {
      key: actor.key,
      body: { node_id: actor.nodeId, roles: ["actor"], games: [] },
    });
    const calls = log.mock.calls
      .map((args) => args[0])
      .filter((x) => x?.route === "/api/v1/tasks/lease");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      status: 200,
      node_id: actor.nodeId,
      lease_id: expect.stringMatching(/^lease_/),
      rows_read: expect.any(Number),
      rows_written: expect.any(Number),
    });
    expect(calls[0].rows_read).toBeGreaterThan(0);
    expect(calls[0].rows_written).toBeGreaterThan(0);
    expect(JSON.stringify(calls)).not.toContain("do-not-log");
  } finally {
    log.mockRestore();
  }
});

it("keeps evaluator and verifier observations for the same milestone without publishing their raw data", async () => {
  const { ctx, learner, node, run, admin } = await setup({ target_rounds: 1 });
  await learnRound(ctx, learner);
  const e = await node("katago", ["evaluator"], ["katago"]);
  const task = (await lease(ctx, e, "evaluator"))!;
  const games = [{ moves: [1], result: "win" }];
  await upload(
    ctx,
    e,
    task.lease_id,
    "report",
    JSON.stringify({
      game: "go9",
      milestone: 1,
      games_played: 1,
      wins: 1,
      losses: 0,
      draws: 0,
      win_rate: 1,
      elo_estimate: null,
      games,
      sample_games: [],
    }),
  );
  const submit = async (
    n: typeof e,
    id: string,
    report: Record<string, unknown>,
    timings: unknown,
  ) =>
    ctx.request(`/api/v1/tasks/${id}/complete`, {
      key: n.key,
      body: { node_id: n.nodeId, report, timings },
    });
  expect(
    (
      await submit(
        e,
        task.lease_id,
        { kind: "eval_done", milestone: 1, wall_sec: 4 },
        { run: 3, games: 6, total: 4, gpu_model: "private-evaluator" },
      )
    ).status,
  ).toBe(200);
  const v = (await lease(ctx, learner, "learner"))!;
  expect(
    (
      await submit(
        learner,
        v.lease_id,
        {
          kind: "verify_eval_done",
          milestone: 1,
          outcome: "accepted",
          log_e: null,
          reason: null,
          wall_sec: 2,
        },
        {
          verify: { replay: 0.5, recompute: 1 },
          total: 2,
          gpu_model: "private-verifier",
        },
      )
    ).status,
  ).toBe(200);
  const detail = (await Promise.all(["", "/timing", "/games"].map(async (p) => (await ctx.request(`/api/v1/runs/${run.id}${p}`)).text()))).join("\n");
  // 评测机的速度在 /timing 里：盘数 ÷ 下棋用时
  expect(JSON.parse(detail.split("\n")[1]).rates).toContainEqual({ node_id: e.nodeId, role: "evaluator", rate: 2 });
  expect(detail).not.toMatch(
    /private-(evaluator|verifier)|verify_telemetry|eval_telemetry/,
  );
  const res = await ctx.request(`/api/v1/admin/runs/${run.id}/telemetry`, {
    cookie: admin.cookie,
  });
  const { rounds } = (await res.json()) as any;
  expect(rounds[0].evaluations[0]).toMatchObject({
    evaluator: { node_id: e.nodeId, timings: { run: 3, other: 1 } },
    verifier: {
      node_id: learner.nodeId,
      timings: { verify: { replay: 0.5, recompute: 1 }, other: 0.5 },
    },
  });
});

it("exports a bounded page and a continuation in both formats", async () => {
  const { ctx, learner, run, admin } = await setup();
  await learnRound(ctx, learner);
  await ctx.env.DB.prepare(
    `WITH RECURSIVE i(n) AS(SELECT 2 UNION ALL SELECT n+1 FROM i WHERE n<105)
    INSERT INTO round_metrics(run_id,round,evals_added,total_evals,games_added,rows_added,flops_added,total_flops,loss_total,loss_policy,loss_value,wall_sec,created_at)
    SELECT ?,n,0,n,0,0,0,0,1,.7,.3,0,'2026-12-03T00:00:00Z' FROM i`,
  )
    .bind(run.id)
    .run();
  const get = (q: string) =>
    ctx.request(`/api/v1/admin/runs/${run.id}/telemetry${q}`, {
      cookie: admin.cookie,
    });
  const first = (await (await get("")).json()) as any;
  expect(first.next_from).toBe(101);
  expect(first.rounds).toHaveLength(100);
  expect((await get("?format=csv")).headers.get("x-next-from")).toBe("101");
  expect(
    ((await (await get("?from=101")).json()) as any).rounds.map(
      (r: any) => r.round,
    ),
  ).toEqual([101, 102, 103, 104, 105]);
});

// 第 4040 轮学习机（客户端 v16）实际上报的用时，没有新拆出的字段。
const V16_LEARNER = {"download":0,"decompress":0.131403459,"load_model":0.042154074006248266,"train":39.901580844976706,"publish":0.11278929701074958,"compress":0.504285428,"upload_grant":0.736400696,"upload":2.370060724,"wait_before":0,"total":60.669988766,"avg_game_length":108.9054054054054,"avg_batch_size":512,"gpu_util_pct":95.15094339622641,"gpu_power_w":210.49301886792452,"lr":0.0001719384904513348,"loss_total":2.1621024794876575,"loss_policy":0.8799307318404317,"loss_value":0.7244856976903975,"grad_norm":0.645106044217619,"weight_norm":488.33639497024706,"max_deviation_ratio":0.07858101300506805,"game_length_p10":54,"game_length_p50":100,"game_length_p90":171.4000000000001,"fresh_loss_policy":1.0686675310134888,"fresh_loss_value":0.7196123600006104,"fresh_policy_top1":0.765625,"fresh_value_accuracy":0.65234375,"policy_top1":0.83984375,"evals":556257,"rows":16414,"games":664,"download_bytes":0,"download_raw_bytes":55181336,"upload_bytes":18227832,"upload_raw_bytes":37350486,"gpu_peak_bytes":12427081728,"rss_peak_bytes":11229110272,"steps":128,"replay_window":2884143,"buffer_rows":3652831,"shards_accepted":2,"shards_rejected":0,"spotcheck_moves":0,"first_wins":265,"draws":166,"first_losses":233,"fresh_positions":512,"gpu_model":"NVIDIA GeForce RTX 4070 Ti SUPER","actor_backend":"pytorch","verify":{"replay":0.7072016031306703,"forward":2.237412911839783,"recompute":0,"research":0},"deliver_retries":{"count":0,"seconds":0}};
const round = (timings: unknown, background_delivery = false) =>
  overviewTelemetry(JSON.stringify({ learner: { node_id: "l", versions: {}, wait_reason: null, timings: cleanTimings(timings) }, actors: [], before_learning: 0, background_delivery }))!.phases!;

it("renders a v16 learner round exactly as before the learner steps were timed", () => {
  const t = V16_LEARNER;
  // 和改动前的算法逐位一致：同样的求和顺序。
  const sum = (xs: number[]) => xs.reduce((n, v) => n + v, 0);
  const verify = sum([t.verify.replay, t.verify.forward, t.verify.recompute, t.verify.research]);
  const incoming = sum([t.download, t.decompress]);
  const outgoing = sum([t.compress, t.upload_grant, t.upload]);
  const transfer = incoming + outgoing;
  for (const bg of [false, true]) {
    const phases = round(t, bg);
    expect(phases).toEqual({
      wait: 0, verify, train: t.train, transfer: bg ? incoming : transfer,
      other: t.total - verify - transfer - t.train,
      ...(bg ? { background_transfer: outgoing } : {}),
    });
  }
  const fields = timingFields(cleanTimings(t));
  expect(fields.other_raw).toBeCloseTo(t.total - verify - transfer - t.train - t.publish - t.load_model, 9);
  for (const k of ["p2p", "wait_predecessor", "setup", "metrics", "diag", "cleanup"]) expect(fields).toHaveProperty(k, null);
});

it("splits a learner round's other time into the steps the client timed", () => {
  const t = { ...V16_LEARNER, total: V16_LEARNER.total + 4.5, p2p: 1.5, wait_predecessor: 3, setup: 0.25, metrics: 0.5, diag: 11.75, cleanup: 0.75 };
  const old = round(V16_LEARNER);
  const phases = round(t);
  // 局域网拉取算进传输，等上一轮上传单独一段，“其他”里只剩学习机自己的零碎。
  expect(phases.transfer).toBeCloseTo(old.transfer! + 1.5, 9);
  expect(phases.wait_predecessor).toBe(3);
  expect(phases.other).toBeCloseTo(old.other, 9);
  const parts = phases.other_parts!;
  expect(Object.keys(parts)).toEqual(["diag", "metrics", "setup", "cleanup", "publish", "load_model", "unlisted"]);
  const named = 11.75 + 0.5 + 0.25 + 0.75 + t.publish + t.load_model;
  expect(parts.unlisted).toBeCloseTo(old.other - named, 9);
  const fields = timingFields(cleanTimings(t));
  expect(fields.other_raw).toBeCloseTo(timingFields(cleanTimings(V16_LEARNER)).other_raw! - 11.75 - 0.5 - 0.25 - 0.75, 9);
  // 没等上一轮的轮次不带这一段。
  expect(round({ ...t, wait_predecessor: 0 })).not.toHaveProperty("wait_predecessor");
  expect(round({ ...t, diag: -1, setup: "x" }).other_parts).not.toHaveProperty("diag");
});

it("uses the client's own foreground time instead of guessing which uploads overlapped the next round", () => {
  const base = { total: 60, train: 40, verify: { replay: 2 }, decompress: 1, compress: 1, upload_grant: 1, upload: 8 };
  // 真在后台交付：前台 45 秒，后台交付 15 秒。即使 Hub 按预领记录以为是前台交付，也以客户端的量为准。
  expect(round({ ...base, foreground: 45, background: 15 }, false)).toEqual({
    wait: 0, verify: 2, train: 40, transfer: 1, other: 2, background_transfer: 15,
  });
  // 预领回复丢了，这一轮在前台上传：Hub 记着有下一轮，以前会把 10 秒上传藏进后台；客户端报的前台用时把它留在这一轮。
  expect(round({ ...base, foreground: 60 }, true)).toEqual({ wait: 0, verify: 2, train: 40, transfer: 11, other: 7 });
  // 没报这两项的客户端照旧推断。
  expect(round(base, true)).toEqual({ wait: 0, verify: 2, train: 40, transfer: 1, other: 7, background_transfer: 10 });
});

it("keeps background shard verification out of the round's phases and its 其他", () => {
  const base = { total: 60, train: 40, verify: { replay: 2 }, decompress: 1, compress: 1, upload_grant: 1, upload: 8, foreground: 60 };
  const without = round(base);
  // 后台校验与训练重叠：不改任何前台阶段，也不从“其他”里扣，只作为附带的一项给提示用。
  expect(round({ ...base, verify_background: 9.5 })).toEqual({ ...without, verify_background: 9.5 });
  expect(cleanTimings({ verify_background: 9.5 })).toEqual({ verify_background: 9.5 });
  const fields = timingFields(cleanTimings({ ...base, verify_background: 9.5 }));
  expect(fields).toHaveProperty("verify_background", 9.5);
  expect(fields.other_raw).toBe(timingFields(cleanTimings(base)).other_raw);
  expect(cleanTimings({ verify_background: -1 })).toBeNull();
});
