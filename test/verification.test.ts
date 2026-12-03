import { describe, expect, it } from "vitest";
import { compareNodes } from "../src/node-comparisons";
import { sweepArtifacts } from "../src/uploads";
import { requestUpload, type TestNode, upload } from "./helpers";
import { setup, lease, complete, verdict, prepareRound, learnRound, playShard, type Ctx, type Lease } from "./training";

const overview = async (ctx: Ctx) => await (await ctx.request("/api/v1/dashboard/overview")).json() as any;
const detail = async (ctx: Ctx, run: string) => await (await ctx.request(`/api/v1/runs/${run}`)).json() as any;
const adminState = async (ctx: Ctx, cookie: string) => await (await ctx.request("/api/v1/admin/state", { cookie })).json() as any;
const results = (ctx: Ctx, n: TestNode, l: Lease, overrides = {}) => complete(ctx, n, l.lease_id, {
  kind: "learn_done", resume_sha256: l.resumeHash, shard_verdicts: l.payload.shards.map((s: any) => verdict(s.shard_id, overrides)),
});
const verify = (ctx: Ctx, n: TestNode, l: Lease, ok = true) => complete(ctx, n, l.lease_id, {
  kind: "verify_eval_done", ok, milestone: l.payload.milestone, reason: ok ? null : "第 3 盘重放结果不一致", wall_sec: 1,
});
const fail = (ctx: Ctx, n: TestNode, l: Lease, error = "disk unavailable") =>
  ctx.request(`/api/v1/tasks/${l.lease_id}/fail`, { key: n.key, body: { node_id: n.nodeId, error } });
const expire = (ctx: Ctx, l: Lease) =>
  ctx.env.DB.prepare("UPDATE task_leases SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(l.lease_id).run();

async function contributor(ctx: Ctx, admin: string) {
  const bob = await ctx.signupAndLogin("actor@tengen.local");
  await ctx.request(`/api/v1/admin/users/${bob.user.id}/approve`, { cookie: admin, body: { approval_status: "approved" } });
  const key = await ctx.request("/api/v1/account/keys", { cookie: bob.cookie, body: { name: "actor" } });
  return (await key.json() as { key: string }).key;
}

describe("verified self-play", () => {
  it("binds a mini line to its first completed learner and admits only one simultaneous training lease", async () => {
    const { ctx, learner, actor } = await setup({ arm: "mini" });
    const [a, b] = await Promise.all([lease(ctx, learner, "learner", "rust_rollout"), lease(ctx, learner, "learner")]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    await fail(ctx, learner, (a ?? b)!);
    const chosen = (await lease(ctx, learner, "learner", "rust_rollout"))!;
    await prepareRound(ctx, learner, chosen);
    expect((await results(ctx, learner, chosen)).status).toBe(200);
    expect(await lease(ctx, actor, "actor")).toBeNull();
    expect(await lease(ctx, actor, "actor", "rust_rollout")).toBeTruthy();
  });

  it("sends original budgets, all model rounds, and the exact allowed model downloads", async () => {
    const { ctx, run, learner, actor } = await setup({ max_model_lag_rounds: 1 });
    await learnRound(ctx, learner);
    await playShard(ctx, actor); await learnRound(ctx, learner);
    await playShard(ctx, actor); await learnRound(ctx, learner);
    const a = (await lease(ctx, actor, "actor"))!;
    await upload(ctx, actor, a.lease_id, "shard", "modified shard");
    for (const rounds of [undefined, [3, 2], [2, 2], [-1], [1.5]]) {
      expect((await complete(ctx, actor, a.lease_id, { kind: "self_play_done", epoch: 0, model_rounds: rounds })).status).toBe(400);
    }
    const done = () => complete(ctx, actor, a.lease_id, { kind: "self_play_done", epoch: 0, model_rounds: [1, 2, 3], evals_spent: 100 });
    expect((await Promise.all([done(), done()])).filter((r) => r.ok)).toHaveLength(1);
    await ctx.env.DB.prepare("UPDATE training_runs SET evals_per_shard = 900 WHERE id = ?").bind(run.id).run();
    const l = (await lease(ctx, learner, "learner"))!;
    expect(l.payload.shards).toMatchObject([{ node_id: actor.nodeId, target_evals: 16000, model_rounds: [1, 2, 3], check_level: "normal" }]);
    expect(l.payload.verify_models.map((m: any) => m.round)).toEqual([2, 3]);
    for (const m of l.payload.verify_models) {
      expect(m.filename).toBe(`model_r${m.round}.pt`);
      const url = new URL(m.url);
      expect(new TextDecoder().decode(await (await ctx.request(url.pathname + url.search)).arrayBuffer())).toBe(`actor_model_${m.round}`);
    }
    await prepareRound(ctx, learner, l);
    expect((await results(ctx, learner, l, { outcome: "stale", reason: "缺少第 1 轮权重" })).status).toBe(200);
    expect((await detail(ctx, run.id)).recent_shards[0].status).toBe("quarantined");
  });

  it("applies CUSUM once per consumed shard, including the exact threshold, and releases the account after review", async () => {
    const { ctx, admin, node, learner } = await setup();
    const key = await contributor(ctx, admin.cookie);
    const actor = await node("source", ["actor"], [], key);
    const sibling = await node("sibling", ["actor"], [], key);
    await learnRound(ctx, learner);
    const threshold = Math.log(1e6);
    for (const [value, expected] of [[-3, -3], [threshold - 1, threshold - 1], [1, threshold]]) {
      await playShard(ctx, actor);
      const l = (await lease(ctx, learner, "learner"))!;
      await prepareRound(ctx, learner, l);
      if (expected === threshold) await playShard(ctx, actor);
      const completes = await Promise.all([results(ctx, learner, l, { log_e: value }), results(ctx, learner, l, { log_e: value })]);
      expect(completes.filter((r) => r.ok)).toHaveLength(1);
      const n = (await adminState(ctx, admin.cookie)).nodes.find((v: any) => v.id === actor.nodeId);
      expect(n.evidence).toBe(expected);
      expect(n.status === "quarantined").toBe(expected === threshold);
    }
    const newNode = await node("fresh", ["actor"], [], key);
    for (const n of [actor, sibling, newNode]) {
      const res = await ctx.request("/api/v1/tasks/lease", { key, body: { node_id: n.nodeId, roles: ["actor"], games: [] } });
      expect(res.status).toBe(403);
    }
    const source = await ctx.env.DB.prepare("SELECT status, COUNT(*) AS n FROM selfplay_shards WHERE node_id = ? GROUP BY status")
      .bind(actor.nodeId).all();
    expect(source.results).toEqual([{ status: "consumed", n: 3 }, { status: "quarantined", n: 1 }]);
    const audit = await ctx.env.DB.prepare("SELECT actor_user_id, detail_json FROM audit_log WHERE action = 'system.node.quarantine'").all<any>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results[0].actor_user_id).toBeNull();
    expect(JSON.parse(audit.results[0].detail_json)).toMatchObject({ source: "system", evidence: threshold });
    expect((await overview(ctx)).leaderboard.find((u: any) => u.display_name === "actor")).toMatchObject({ evals_contributed: 180, games_contributed: 6 });
    const res = await ctx.request(`/api/v1/admin/nodes/${actor.nodeId}/quarantine`, { cookie: admin.cookie, body: { quarantined: false } });
    expect(res.status).toBe(200);
    expect((await adminState(ctx, admin.cookie)).nodes.find((v: any) => v.id === actor.nodeId)).toMatchObject({ evidence: 0, verification_reason: null });
    expect(await lease(ctx, newNode, "actor")).toBeTruthy();
  });

  it("rejects a damaged shard individually and quarantines the source of inconsistent data, including outstanding work", async () => {
    const { ctx, run, actor, learner, admin } = await setup();
    await learnRound(ctx, learner);
    for (const outcome of ["corrupt", "inconsistent"]) {
      await playShard(ctx, actor);
      const l = (await lease(ctx, learner, "learner"))!;
      await prepareRound(ctx, learner, l);
      const outstanding = (await lease(ctx, actor, "actor"))!;
      expect((await results(ctx, learner, l, { outcome, reason: "修改过的分片", evals_verified: 0, games_verified: 0 })).status).toBe(200);
      const n = (await adminState(ctx, admin.cookie)).nodes.find((n: any) => n.id === actor.nodeId);
      if (outcome === "inconsistent") {
        expect(n.verification_reason).toContain("修改过的分片");
        expect((await fail(ctx, actor, outstanding)).status).toBe(409);
        expect(await lease(ctx, learner, "actor")).toBeTruthy(); // administrator's other node
      } else expect(n.status).not.toBe("quarantined");
    }
    expect((await detail(ctx, run.id)).recent_shards.every((r: any) => r.status === "quarantined")).toBe(true);
  });

  it("stores confirmed outcome strata once and raises or clears the level as the last 32 rounds change", async () => {
    const { ctx, admin, actor, learner, run, node } = await setup();
    await learnRound(ctx, learner);
    const peer = await node("peer", ["actor"]);
    await playShard(ctx, actor); await playShard(ctx, peer);
    const l = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, l);
    const all = l.payload.shards.map((sh: any) => verdict(sh.shard_id, { games_verified: 100,
      outcomes: [{ rule: "standard", model_round: 1, first_wins: sh.node_id === actor.nodeId ? 70 : 30,
        draws: 10, second_wins: sh.node_id === actor.nodeId ? 20 : 60 }] }));
    for (const change of [{ rule: "missing" }, { model_round: 9 }, { draws: 400 }]) {
      const broken = structuredClone(all); Object.assign(broken[0].outcomes[0], change);
      expect((await complete(ctx, learner, l.lease_id, { kind: "learn_done", resume_sha256: l.resumeHash, shard_verdicts: broken })).status).toBe(400);
    }
    const submit = () => complete(ctx, learner, l.lease_id, { kind: "learn_done", resume_sha256: l.resumeHash, shard_verdicts: all });
    expect((await Promise.all([submit(), submit()])).filter((r) => r.ok)).toHaveLength(1);
    expect(await ctx.env.DB.prepare("SELECT SUM(first_wins + draws + second_wins) AS games FROM node_outcomes").first("games")).toBe(200);
    await compareNodes(ctx.env.DB);
    expect((await adminState(ctx, admin.cookie)).comparisons).toHaveLength(2);
    await playShard(ctx, actor);
    const next = (await lease(ctx, learner, "learner"))!;
    expect(next.payload.shards[0].check_level).toBe("high");
    await fail(ctx, learner, next);
    await ctx.env.DB.prepare("UPDATE training_runs SET current_round = 33 WHERE id = ?").bind(run.id).run();
    await compareNodes(ctx.env.DB);
    expect((await adminState(ctx, admin.cookie)).comparisons).toEqual([]);
    expect((await lease(ctx, learner, "learner"))!.payload.shards[0].check_level).toBe("normal");
  });
});

describe("client requirements", () => {
  it("checks version on registration and leasing, lets an older lease finish, and shows device failures without quarantine", async () => {
    const { ctx, admin, learner, actor } = await setup();
    const cap = (version?: unknown) => ctx.request("/api/v1/nodes/register", { key: learner.key, body: {
      node_name: "new", machine_fingerprint: "new", roles: ["actor"], capabilities: { client_version: version },
    } });
    for (const v of [undefined, 1, "2", 2.5]) {
      const r = await cap(v); expect(r.status).toBe(426);
      expect(await r.json()).toEqual({ error: "client_outdated", min_client_version: 2 });
    }
    const l = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, l);
    const set = (version: number) => ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH",
      body: { min_client_version: version } });
    expect((await set(-1)).status).toBe(400);
    expect((await set(3)).status).toBe(200);
    const blocked = await ctx.request("/api/v1/tasks/lease", { key: actor.key, body: { node_id: actor.nodeId, roles: ["actor"], games: [] } });
    expect(blocked.status).toBe(426); expect(await blocked.json()).toEqual({ error: "client_outdated", min_client_version: 3 });
    expect((await results(ctx, learner, l)).status).toBe(200);
    expect((await cap(3)).status).toBe(200);
    await set(2);
    const a = (await lease(ctx, actor, "actor"))!;
    expect((await fail(ctx, actor, a, "device_self_check_failed delta=0.05")).status).toBe(200);
    expect((await adminState(ctx, admin.cookie)).nodes.find((n: any) => n.id === actor.nodeId))
      .toMatchObject({ verification_reason: null, self_check_failure: "device_self_check_failed delta=0.05" });
    expect(await lease(ctx, actor, "actor")).toBeTruthy();
  });
});

function report(wins = 60, game = "go9") {
  const sample = { game_id: "g1", opponent: "KataGo", rule: "standard", tengen_color: "black", result: "win", moves: [1] };
  return { milestone: 1, game, win_rate: (wins + 5) / 100, games_played: 100, elo_estimate: null,
    wins, draws: 10, losses: 90 - wins, sample_games: [sample], games: Array.from({ length: 100 }, (_, i) =>
      ({ ...sample, game_id: `g${i + 1}`, result: i < wins ? "win" : i < wins + 10 ? "draw" : "loss" })),
    katago_rows: [{ our_evals: 16, opponent: "KataGo", opponent_visits: 8, games: 100, wins, draws: 10, losses: 90 - wins }] };
}

async function submitReport(ctx: Ctx, n: TestNode, json: string) {
  const l = (await lease(ctx, n, "evaluator"))!;
  await upload(ctx, n, l.lease_id, "report", json);
  const r = await complete(ctx, n, l.lease_id, { kind: "eval_done", milestone: 1, wall_sec: 2 });
  expect(r.status).toBe(200);
  return l;
}

describe("evaluation verification", () => {
  it("keeps results private through failed, expired and concurrent verify leases on a completed run", async () => {
    const { ctx, run, learner, node, admin } = await setup({ target_rounds: 1 });
    const evaluator = await node("engine", ["evaluator"], ["katago"]);
    const secondLearner = await node("trainer2", ["learner"]);
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { spot_check_prob: 1 } });
    await learnRound(ctx, learner);
    await submitReport(ctx, evaluator, JSON.stringify(report()));
    const first = (await lease(ctx, learner, "learner"))!;
    expect(first.payload.kind).toBe("verify_eval");
    for (const kind of ["report", "actor_model", "resume", "meta", "milestone"]) {
      expect((await requestUpload(ctx, learner, first.lease_id, kind, "x")).status).toBe(400);
    }
    expect((await complete(ctx, learner, first.lease_id, { kind: "learn_done", shard_verdicts: [] })).status).toBe(400);
    const heartbeat = await ctx.request(`/api/v1/tasks/${first.lease_id}/heartbeat`, { key: learner.key,
      body: { node_id: learner.nodeId, evals_done: 0, games_done: 0, sps: 0 } });
    expect(await heartbeat.json()).toMatchObject({ cancel: false });
    expect((await fail(ctx, learner, first)).status).toBe(200);
    const publicStatus = async () => (await detail(ctx, run.id)).evals[0];
    expect(await publicStatus()).toEqual({ id: expect.any(Number), milestone: 1, status: "awaiting_verification", completed_at: null, matches: [] });
    expect((await overview(ctx)).latest_sample).toBeNull();
    expect((await overview(ctx)).runs[0]).toMatchObject({ latest_win_rate: null, ratings: [{ matches: [], elo_estimate: null }] });
    const dead = (await lease(ctx, learner, "learner"))!;
    await expire(ctx, dead);
    expect((await verify(ctx, learner, dead)).status).toBe(409);
    const [a, b] = await Promise.all([lease(ctx, learner, "learner"), lease(ctx, secondLearner, "learner")]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect((await fail(ctx, learner, dead)).status).toBe(409);
    const winner = a ? learner : secondLearner;
    const active = (a ?? b)!;
    expect(active.payload).toMatchObject({ milestone: 1, config_overrides: {}, report_download: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    const u = new URL(active.payload.report_download.url);
    const file = await (await ctx.request(u.pathname + u.search)).arrayBuffer();
    expect(JSON.parse(new TextDecoder().decode(file))).toEqual(report());
    const both = await Promise.all([verify(ctx, winner, active), verify(ctx, winner, active)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(await publicStatus()).toMatchObject({ status: "completed", win_rate: 0.65, games_played: 100 });
    expect((await overview(ctx)).latest_sample.record.game_id).toBe("g1");
    expect(await lease(ctx, evaluator, "evaluator")).toBeNull();
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM eval_results").first("n")).toBe(1);
  });

  it.each(["replay", "fingerprint", "size", "json", "fields"])("requeues the milestone and abandons the report after %s failure", async (cause) => {
    const { ctx, learner, node, run, admin } = await setup({ target_rounds: 1 });
    const n = await node("bad-eval", ["evaluator"], ["katago"]);
    await learnRound(ctx, learner);
    const json = cause === "json" ? "{" : JSON.stringify({ ...report(), ...(cause === "fields" ? { games: [] } : {}) });
    const l = await submitReport(ctx, n, json);
    const v = (await lease(ctx, learner, "learner"))!;
    const key = await ctx.env.DB.prepare("SELECT object_key FROM uploads WHERE lease_id = ?").bind(l.lease_id).first<string>("object_key");
    if (cause === "fingerprint") await ctx.env.ARTIFACT_BUCKET.put(key!, json.replace("KataGo", "kataGo"));
    if (cause === "size") await ctx.env.ARTIFACT_BUCKET.put(key!, "x");
    expect((await verify(ctx, learner, v, cause !== "replay")).status).toBe(200);
    expect((await adminState(ctx, admin.cookie)).nodes.find((r: any) => r.id === n.nodeId).verification_reason).toContain("评测");
    expect((await detail(ctx, run.id)).evals).toMatchObject([{ status: "pending", matches: [] }]);
    const next = (await lease(ctx, await node("good-eval", ["evaluator"], ["katago"]), "evaluator"))!;
    expect(next.payload.milestone).toBe(1);
    expect(await sweepArtifacts(ctx.env, Date.now() + 2 * 86400_000)).toBe(1);
    expect(await ctx.env.ARTIFACT_BUCKET.head(key!)).toBeNull();
  });

  it("publishes non-engine games directly from the file", async () => {
    const { ctx, learner, node, run } = await setup({ game: "othello8", target_rounds: 1 });
    await learnRound(ctx, learner);
    const { games, ...r } = report(60, "othello8");
    await submitReport(ctx, await node("othello", ["evaluator"]), JSON.stringify(r));
    expect((await detail(ctx, run.id)).evals[0]).toMatchObject({ status: "completed", win_rate: 0.65 });
    expect(await lease(ctx, learner, "learner")).toBeNull();
  });

  it.each(["agree", "first", "second", "discard"])("requires an independent verified repeat and handles %s", async (choice) => {
    const { ctx, run, learner, node, admin } = await setup({ target_rounds: 1 });
    const first = await node("first", ["evaluator"], ["katago"]), second = await node("second", ["evaluator"], ["katago"]);
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { spot_check_prob: 1 } });
    await learnRound(ctx, learner);
    await submitReport(ctx, first, JSON.stringify(report(70)));
    expect((await verify(ctx, learner, (await lease(ctx, learner, "learner"))!)).status).toBe(200);
    expect(await lease(ctx, first, "evaluator")).toBeNull();
    await submitReport(ctx, second, JSON.stringify(report(choice === "agree" ? 70 : 20)));
    expect((await overview(ctx)).runs[0].latest_win_rate).toBe(0.75);
    const repeat = (await lease(ctx, learner, "learner"))!;
    expect(repeat.payload.kind).toBe("verify_eval");
    expect((await verify(ctx, learner, repeat)).status).toBe(200);
    if (choice === "agree") {
      expect((await detail(ctx, run.id)).evals).toMatchObject([{ status: "completed", win_rate: 0.75, repeat_p: 1 }]);
    } else {
      const ov = await overview(ctx);
      expect(ov.latest_sample).toBeNull();
      expect(ov.runs[0]).toMatchObject({ latest_win_rate: null, ratings: [] });
      expect((await detail(ctx, run.id)).evals).toMatchObject([{ status: "disputed", matches: [] }]);
      const d = (await adminState(ctx, admin.cookie)).disputes[0];
      expect(d.repeat_p).toBeLessThan(0.001);
      const url = `/api/v1/admin/evaluations/${d.id}/resolve`;
      expect((await ctx.request(url, { key: first.key, body: { decision: choice } })).status).toBe(403);
      const send = () => ctx.request(url, { cookie: admin.cookie, body: { decision: choice } });
      expect((await Promise.all([send(), send()])).map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await adminState(ctx, admin.cookie)).disputes).toHaveLength(0);
      if (choice === "discard") expect((await detail(ctx, run.id)).evals).toMatchObject([{ status: "pending" }]);
      else expect((await overview(ctx)).runs[0].latest_win_rate).toBe(choice === "first" ? 0.75 : 0.25);
      expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'admin.eval.resolve'").first("n")).toBe(1);
    }
  });
});
