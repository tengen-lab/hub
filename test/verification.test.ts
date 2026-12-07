import { describe, expect, it } from "vitest";
import { compareNodes } from "../src/node-comparisons";
import { compareEvaluations } from "../src/eval-comparisons";
import type { EvalMatch } from "../src/strength";
import { sweepArtifacts } from "../src/uploads";
import { readEvalReport, type EvalOpponent } from "../src/verification";
import { createTestEnv, requestUpload, type TestNode, upload } from "./helpers";
import { setup, lease, complete, verdict, prepareRound, learnRound, playShard, type Ctx, type Lease } from "./training";

const overview = async (ctx: Ctx) => await (await ctx.request("/api/v1/dashboard/overview")).json() as any;
const detail = async (ctx: Ctx, run: string) => await (await ctx.request(`/api/v1/runs/${run}`)).json() as any;
const adminState = async (ctx: Ctx, cookie: string) => await (await ctx.request("/api/v1/admin/state", { cookie })).json() as any;
const results = (ctx: Ctx, n: TestNode, l: Lease, overrides = {}) => complete(ctx, n, l.lease_id, {
  kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: l.sessionId, shard_verdicts: l.payload.shards.map((s: any) => verdict(s.shard_id, overrides)),
});
const verify = (ctx: Ctx, n: TestNode, l: Lease, ok = true) => complete(ctx, n, l.lease_id, {
  kind: "verify_eval_done", outcome: ok ? "accepted" : "rejected", reason_code: ok ? null : "violation", log_e: null, milestone: l.payload.milestone, reason: ok ? null : "第 3 盘重放结果不一致", wall_sec: 1,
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
      expect((await complete(ctx, actor, a.lease_id, { kind: "self_play_done", rows_count: 1024, epoch: 0, model_rounds: rounds })).status).toBe(400);
    }
    const done = () => complete(ctx, actor, a.lease_id, { kind: "self_play_done", rows_count: 1024, epoch: 0, model_rounds: [1, 2, 3], evals_spent: 100 });
    expect((await Promise.all([done(), done()])).filter((r) => r.ok)).toHaveLength(2);
    await ctx.env.DB.prepare("UPDATE node_run_speeds SET actor_evals=1000 WHERE run_id=?").bind(run.id).run();
    const l = (await lease(ctx, learner, "learner"))!;
    expect(l.payload.shards).toMatchObject([{ node_id: actor.nodeId, target_evals: a.payload.target_evals, model_rounds: [1, 2, 3], check_level: "normal" }]);
    expect(l.payload.verify_models.map((m: any) => m.round)).toEqual([2, 3]);
    for (const m of l.payload.verify_models) {
      expect(m.filename).toBe(`model_r${m.round}.pt`);
      const url = new URL(m.url);
      expect(new TextDecoder().decode(await (await ctx.request(url.pathname + url.search)).arrayBuffer())).toBe(`actor_model_${m.round}`);
    }
    await prepareRound(ctx, learner, l);
    expect((await results(ctx, learner, l, { outcome: "rejected", reason_code: "stale", reason: "缺少第 1 轮权重" })).status).toBe(200);
    expect((await detail(ctx, run.id)).recent_shards[0].status).toBe("quarantined");
  });

  it("applies CUSUM once per consumed shard, including the exact threshold, and releases the account after review", async () => {
    const { ctx, admin, node, learner } = await setup();
    const key = await contributor(ctx, admin.cookie);
    const actor = await node("source", ["actor"], [], key);
    const sibling = await node("sibling", ["actor"], [], key);
    await learnRound(ctx, learner);
    const threshold = Math.log(2e6);
    for (const [value, expected] of [[-3, -3], [threshold - 1, threshold - 1], [1, threshold]]) {
      await playShard(ctx, actor);
      const l = (await lease(ctx, learner, "learner"))!;
      await prepareRound(ctx, learner, l);
      if (expected === threshold) await playShard(ctx, actor);
      const completes = await Promise.all([results(ctx, learner, l, { log_e: value }), results(ctx, learner, l, { log_e: value })]);
      expect(completes.filter((r) => r.ok)).toHaveLength(2);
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
    for (const code of ["corrupt", "violation"]) {
      await playShard(ctx, actor);
      const l = (await lease(ctx, learner, "learner"))!;
      await prepareRound(ctx, learner, l);
      const outstanding = (await lease(ctx, actor, "actor"))!;
      expect((await results(ctx, learner, l, { outcome: "rejected", reason_code: code, reason: "修改过的分片", evals_verified: 0, games_verified: 0 })).status).toBe(200);
      const n = (await adminState(ctx, admin.cookie)).nodes.find((n: any) => n.id === actor.nodeId);
      if (code === "violation") {
        expect(n.verification_reason).toContain("修改过的分片");
        expect((await fail(ctx, actor, outstanding)).status).toBe(409);
        expect(await lease(ctx, learner, "actor")).toBeTruthy(); // administrator's other node
      } else {
        expect(n.status).not.toBe("quarantined");
        expect((await fail(ctx, actor, outstanding)).status).toBe(200);
      }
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
      expect((await complete(ctx, learner, l.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: l.sessionId, shard_verdicts: broken })).status).toBe(400);
    }
    const submit = () => complete(ctx, learner, l.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: l.sessionId, shard_verdicts: all });
    expect((await Promise.all([submit(), submit()])).filter((r) => r.ok)).toHaveLength(2);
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
    for (const v of [undefined, 1, 2, "2", 2.5]) {
      const r = await cap(v); expect(r.status).toBe(426);
      expect(await r.json()).toEqual({ error: "client_outdated", min_client_version: 3 });
    }
    const l = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, l);
    const set = (version: number) => ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH",
      body: { min_client_version: version } });
    expect((await set(-1)).status).toBe(400);
    expect((await set(4)).status).toBe(200);
    const blocked = await ctx.request("/api/v1/tasks/lease", { key: actor.key, body: { node_id: actor.nodeId, roles: ["actor"], games: [] } });
    expect(blocked.status).toBe(426); expect(await blocked.json()).toEqual({ error: "client_outdated", min_client_version: 4 });
    expect((await results(ctx, learner, l)).status).toBe(200);
    expect((await cap(4)).status).toBe(200);
    await set(3);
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
  const r = await complete(ctx, n, l.lease_id, { kind: "eval_done", milestone: l.payload.milestone, wall_sec: 2 });
  expect(r.status).toBe(200);
  return l;
}

describe("evaluation verification", () => {
  it("requires leased pairs and checks every Gomoku rule even when pair counts differ", async () => {
    const { env } = createTestEnv();
    const opponents: EvalOpponent[] = [1, 2].map(pairs => ({
      milestone: 3 - pairs, sha256: String(pairs).repeat(64), object_key: `model-${pairs}`, pairs,
    }));
    const rows = opponents.flatMap(o => ["freestyle", "standard", "renju"].map(rule => ({
      opponent_milestone: o.milestone, opponent_sha256: o.sha256, weights: "raw",
      our_evals: 64, opponent_evals: 64, rule_name: rule, pairs: o.pairs!, games: 2 * o.pairs!,
      wins: o.pairs!, draws: 0, losses: o.pairs!, score: 0.5,
    })));
    const external = { wins: 1, draws: 0, losses: 1, games: 2, score: 0.5, rule_name: "freestyle" };
    const games = [{ result: "win" }, { result: "loss" }, ...rows.flatMap(r =>
      Array.from({ length: r.games }, (_, i) => ({
        opponent: `Checkpoint r${r.opponent_milestone}`, rule: r.rule_name, result: i % 2 ? "win" : "loss",
      })))];
    const body = {
      milestone: 3, game: "gomoku15_multirule", games_played: 2, wins: 1, draws: 0, losses: 1, win_rate: 0.5 as number | null,
      elo_estimate: null, sample_games: [], rapfi_rows: [external], internal_rows: rows, games,
    };
    const read = async (fields: Partial<typeof body>, assigned = opponents) => {
      const data = new TextEncoder().encode(JSON.stringify({ ...body, ...fields }));
      const id = "report";
      await env.ARTIFACT_BUCKET.put(id, data);
      const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
        b => b.toString(16).padStart(2, "0")).join("");
      return readEvalReport(env, { id, object_key: id, kind: "report", sha256, size_bytes: data.length },
        body.game, body.milestone, true, assigned);
    };
    expect(await read({})).toMatchObject({ played: 2, matches: [
      { kind: "external", games: 2 },
      ...rows.map(r => ({ kind: "internal", rule: r.rule_name, games: r.games, opponent_milestone: r.opponent_milestone })),
    ] });
    expect((await read({}, [{ ...opponents[0], pairs: 2 }, opponents[1]])).error).toBeDefined();
    expect((await read({ internal_rows: [{ ...rows[0], rule_name: "renju" }, ...rows.slice(1)] })).error).toBeDefined();
    expect((await read({ games_played: 0, wins: 0, losses: 0, win_rate: null,
      rapfi_rows: [], internal_rows: [], games: [] }, [])).error).toBeDefined();
    expect((await read({ games_played: 0, wins: 0, losses: 0, win_rate: null,
      rapfi_rows: [], games: games.slice(2) })).error).toBeDefined();
  });

  it("accepts zero external games only for leased Xiangqi pairs and validates each opponent's results", async () => {
    const { env } = createTestEnv();
    const opponents = [1, 2].map(pairs => ({
      milestone: 3 - pairs, sha256: String(pairs).repeat(64), object_key: `model-${pairs}`, pairs,
    }));
    const rows = opponents.map(o => ({
      opponent_milestone: o.milestone, opponent_sha256: o.sha256, weights: "raw",
      our_evals: 64, opponent_evals: 64, pairs: o.pairs, games: 2 * o.pairs,
      wins: o.pairs, draws: 0, losses: o.pairs, score: 0.5,
    }));
    const games = rows.flatMap(r => Array.from({ length: r.games }, (_, i) => ({
      opponent: `Checkpoint r${r.opponent_milestone}`, rule: "standard", result: i % 2 ? "win" : "loss",
    })));
    const body = {
      milestone: 3, game: "xiangqi", games_played: 0, wins: 0, draws: 0, losses: 0, win_rate: null,
      engine: null, elo_estimate: null, ladder_version: 3, sample_games: [],
      pikafish_rows: [], katago_rows: [], rapfi_rows: [], internal_rows: rows, games,
    };
    const read = async (fields: Record<string, unknown> = {}, assigned: EvalOpponent[] = opponents) => {
      const report = { ...body, ...fields };
      const data = new TextEncoder().encode(JSON.stringify(report));
      const id = "report";
      await env.ARTIFACT_BUCKET.put(id, data);
      const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
        b => b.toString(16).padStart(2, "0")).join("");
      return readEvalReport(env, { id, object_key: id, kind: "report", sha256, size_bytes: data.length },
        report.game, body.milestone, true, assigned);
    };
    expect(await read()).toMatchObject({ played: 0, totalGames: 6, rate: null });
    expect((await read({}, opponents.map(({ pairs: _, ...o }) => o))).error).toBeDefined();
    for (const fields of [
      { game: "go9" }, { engine: undefined }, { engine: { name: "pikafish" } },
      { elo_estimate: 1 }, { ladder_version: 2 }, { ladder_version: undefined }, { pikafish_rows: undefined },
    ]) {
      expect((await read(fields)).error).toBeDefined();
    }
    // The report-wide counts still match after moving one win and one loss between opponents.
    const changed = games.map((g, i) => i === 0 ? { ...g, result: "win" } : i === 3 ? { ...g, result: "loss" } : g);
    expect((await read({ games: changed })).error).toBeDefined();
  });

  it("compares repeat evaluations using the same external strata", () => {
    const external: EvalMatch = { anchor: "Pikafish", kind: "external", rule: null, our_budget: 64,
      anchor_budget: 10, games: 100, wins: 50, draws: 20, losses: 30, score: 0.6 };
    const internal: EvalMatch = { ...external, anchor: "Checkpoint r8", kind: "internal", anchor_budget: 64,
      opponent_milestone: 8, wins: 80, draws: 10, losses: 10, score: 0.85 };
    expect(compareEvaluations([external, internal], [external])?.p).toBe(1);
    expect(compareEvaluations([internal], [internal])).toBeNull();
    expect(compareEvaluations([external, { ...external, anchor_budget: 500 }], [external])).toBeNull();
  });

  it("offers the first and fourth available checkpoints and pins those exact files through verification", async () => {
    const { ctx, run, learner, actor, node, admin } = await setup({ target_rounds: 6, milestone_interval: 1, max_model_lag_rounds: 0 });
    const db = ctx.env.DB;
    const legacy = await node("old-evaluator", ["evaluator"], ["katago"]);
    for (let round = 1; round <= 6; round++) {
      if (round > 1) await playShard(ctx, actor);
      await learnRound(ctx, learner);
      if (round < 6) await db.prepare("UPDATE eval_results SET status='completed' WHERE run_id=? AND milestone=?").bind(run.id, round).run();
    }
    const oldLease = (await lease(ctx, legacy, "evaluator"))!;
    expect(oldLease.payload.milestone).toBe(6);
    expect(oldLease.payload.opponents).toBeUndefined();
    await fail(ctx, legacy, oldLease);

    const evaluator = await node("internal-evaluator", ["evaluator"], ["katago"], undefined, true);
    const l = (await lease(ctx, evaluator, "evaluator"))!;
    const opponents = l.payload.opponents as { milestone: number; checkpoint_download: { url: string; sha256: string; size_bytes: number; filename: string } }[];
    expect(opponents.map(o => o.milestone)).toEqual([5, 2]);
    for (const o of opponents) expect(o).not.toHaveProperty("pairs");
    const keys = opponents.map(o => decodeURIComponent(new URL(o.checkpoint_download.url).pathname.split("/blobs/")[1]));
    expect(await db.prepare("SELECT opponents_json FROM eval_results WHERE milestone=6").first("opponents_json"))
      .toBe(JSON.stringify(opponents.map((o, i) => ({ milestone: o.milestone, sha256: o.checkpoint_download.sha256, object_key: keys[i] }))));
    for (const o of opponents) expect((await ctx.request(o.checkpoint_download.url)).ok).toBe(true);

    const r = report();
    const internal_rows = opponents.map(o => ({ opponent_milestone: o.milestone, opponent_sha256: o.checkpoint_download.sha256,
      weights: "raw", our_evals: 16, opponent_evals: 16, games: 2, pairs: 1, wins: 1, draws: 0, losses: 1, score: 0.5 }));
    const games = [...r.games, ...internal_rows.flatMap((row, i) => ["win", "loss"].map(result =>
      ({ ...r.games[0], opponent: `Checkpoint r${row.opponent_milestone}`, tier: 1 + i, result })))];
    await upload(ctx, evaluator, l.lease_id, "report", JSON.stringify({ ...r, milestone: 6, games, internal_rows }));
    expect((await complete(ctx, evaluator, l.lease_id, { kind: "eval_done", milestone: 6, wall_sec: 2 })).ok).toBe(true);
    expect(await lease(ctx, learner, "learner")).toBeNull();

    const cleanup = async () => await (await ctx.request("/api/v1/admin/storage/cleanup", {
      cookie: admin.cookie, body: { file_ids: [keys[1]], dry_run: false },
    })).json();
    expect(await cleanup()).toMatchObject({ count: 0, rejected: [{ id: keys[1], reason: "pending_evaluation" }] });
    const patchRun = (status: string) => ctx.request(`/api/v1/admin/runs/${run.id}`, {
      cookie: admin.cookie, method: "PATCH", body: { status },
    });
    expect((await patchRun("archived")).ok).toBe(true);
    expect(await cleanup()).toMatchObject({ count: 0, rejected: [{ id: keys[1], reason: "pending_evaluation" }] });
    expect((await patchRun("completed")).ok).toBe(true);
    await db.prepare("UPDATE uploads SET retired_at='2000-01-01', milestone_at='2000-01-01' WHERE id=?").bind(keys[1]).run();
    await sweepArtifacts(ctx.env);
    expect(await ctx.env.ARTIFACT_BUCKET.head(keys[1])).not.toBeNull();

    const verifier = await node("internal-verifier", ["learner"], [], undefined, true);
    const v = (await lease(ctx, verifier, "learner"))!;
    expect(v.payload.kind).toBe("verify_eval");
    expect(v.payload.opponents.map((o: typeof opponents[number]) => ({ ...o, checkpoint_download: { ...o.checkpoint_download, url: null } })))
      .toEqual(opponents.map(o => ({ ...o, checkpoint_download: { ...o.checkpoint_download, url: null } })));
    expect((await verify(ctx, verifier, v)).ok).toBe(true);
    expect(await db.prepare("SELECT status,games_played FROM eval_results WHERE milestone=6").first()).toEqual({ status: "completed", games_played: 100 });
    expect((await overview(ctx)).leaderboard[0].eval_matches_contributed).toBe(104);
    expect((await detail(ctx, run.id)).evals.at(-1).matches).toMatchObject([
      { kind: "external", games: 100 },
      { kind: "internal", opponent_milestone: 5, games: 2, score: 0.5 },
      { kind: "internal", opponent_milestone: 2, games: 2, score: 0.5 },
    ]);
    expect(await cleanup()).toMatchObject({ count: 1 });
  });

  it("leases the ten newest available checkpoints and publishes an internal-only Xiangqi report", async () => {
    const { ctx, run, learner, actor, node, admin } = await setup({
      game: "xiangqi", arm: "XQ_b3c320", target_rounds: 14, milestone_interval: 1, max_model_lag_rounds: 0,
    });
    const db = ctx.env.DB;
    const evaluator = await node("pairs-evaluator", ["evaluator"], [], undefined, true, true);
    await learnRound(ctx, learner);
    expect(await lease(ctx, evaluator, "evaluator")).toBeNull(); // r1 still needs Pikafish.
    for (let round = 2; round <= 13; round++) {
      await playShard(ctx, actor);
      await learnRound(ctx, learner);
    }
    await db.prepare("UPDATE eval_results SET status='completed' WHERE run_id=? AND milestone<13").bind(run.id).run();
    await db.prepare(`UPDATE uploads SET invalidated=1 WHERE id=(
      SELECT checkpoint_key FROM eval_results WHERE run_id=? AND milestone=11)`).bind(run.id).run();
    const history = [{ kind: "internal", opponent_milestone: 10, score: 1, games: 400 }];
    await db.prepare("UPDATE eval_results SET matches_json=? WHERE run_id=? AND milestone=12").bind(JSON.stringify(history), run.id).run();
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { spot_check_prob: 1 } });
    await node("other-evaluator", ["evaluator"], ["pikafish"], undefined, true);

    const legacyVerifier = await node("legacy-verifier", ["learner"], [], undefined, true);
    await node("pairs-actor", ["actor"], [], undefined, true, true);
    const incompatible = await node("wrong-driver", ["learner"], [], undefined, true, true);
    await db.prepare("UPDATE worker_nodes SET dispatch_json=? WHERE id=?")
      .bind(JSON.stringify({ roles: ["learner"], games: ["xiangqi"], driver: "rust_rollout" }), incompatible.nodeId).run();
    const offline = await node("offline-verifier", ["learner"], [], undefined, true, true);
    await db.prepare("UPDATE worker_nodes SET last_seen_at='2000-01-01' WHERE id=?").bind(offline.nodeId).run();
    const excluding = await node("excluding-verifier", ["learner"], [], undefined, true, true);
    const excluded = await ctx.request("/api/v1/tasks/lease", { key: excluding.key, body: {
      node_id: excluding.nodeId, roles: ["learner"], games: [], live_sessions: [], exclude_runs: [run.id],
    } });
    expect(await excluded.json()).toMatchObject({ lease: null });
    expect(await lease(ctx, evaluator, "evaluator")).toBeNull();
    const fallbackEvaluator = await node("pairs-with-pikafish", ["evaluator"], ["pikafish"], undefined, true, true);
    const fallback = (await lease(ctx, fallbackEvaluator, "evaluator"))!;
    expect(fallback.payload.milestone).toBe(13);
    expect(fallback.payload.opponents.map((o: EvalOpponent) => [o.milestone, o.pairs])).toEqual([[12, undefined], [8, undefined]]);
    await fail(ctx, fallbackEvaluator, fallback);

    const warm = await node("learner", ["learner"], [], undefined, true, true);
    warm.sessions = learner.sessions;
    const firstLease = (await lease(ctx, evaluator, "evaluator"))!;
    expect(firstLease.payload).toMatchObject({ kind: "eval_milestone", milestone: 13 });
    expect(firstLease.payload.opponents).toHaveLength(1);
    const assigned = JSON.parse((await db.prepare("SELECT opponents_json FROM eval_results WHERE run_id=? AND milestone=13")
      .bind(run.id).first<string>("opponents_json"))!) as { milestone: number; pairs: number; sha256: string }[];
    expect(assigned.map(o => o.milestone)).toEqual([12, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    expect(assigned[0].pairs).toBe(50);
    expect(assigned.reduce((n, o) => n + o.pairs, 0)).toBe(80);
    expect(firstLease.payload.opponents[0]).toMatchObject({
      milestone: assigned[0].milestone,
      pairs: assigned[0].pairs,
      checkpoint_download: { sha256: assigned[0].sha256 },
    });

    const expectedMatches: { kind: "internal"; games: number; opponent_milestone: number }[] = [];
    for (let idx = 0; idx < assigned.length; idx++) {
      const l = idx === 0 ? firstLease : (await lease(ctx, evaluator, "evaluator"))!;
      expect(l.payload).toMatchObject({ kind: "eval_milestone", milestone: 13 });
      const [opp] = l.payload.opponents as { milestone: number; pairs: number; checkpoint_download: { sha256: string } }[];
      expect(opp.milestone).toBe(assigned[idx].milestone);
      expect(opp.pairs).toBe(assigned[idx].pairs);
      const row = {
        opponent_milestone: opp.milestone, opponent_sha256: opp.checkpoint_download.sha256,
        weights: "raw", our_evals: 64, opponent_evals: 64, games: 2 * opp.pairs, pairs: opp.pairs,
        wins: 0, draws: 2 * opp.pairs, losses: 0, score: 0.5,
      };
      expectedMatches.push({ kind: "internal", games: row.games, opponent_milestone: row.opponent_milestone });
      const games = Array.from({ length: row.games }, (_, i) => ({
        game_id: `m13_t0_g${i}`, opponent: `Checkpoint r${row.opponent_milestone}`, rule: "standard",
        result: "draw", tengen_color: i % 2 ? "white" : "black", moves: [1], moves_uci: ["a0a1"],
      }));
      await upload(ctx, evaluator, l.lease_id, "report", JSON.stringify({
        milestone: 13, game: "xiangqi", games_played: 0, win_rate: null, elo_estimate: null, wins: 0, draws: 0, losses: 0,
        engine: null, ladder_version: 3, games, sample_games: [games[0]], internal_rows: [row], pikafish_rows: [],
      }));
      expect((await complete(ctx, evaluator, l.lease_id, { kind: "eval_done", milestone: 13, wall_sec: 2 })).ok).toBe(true);
      if (idx === 0) expect(await lease(ctx, legacyVerifier, "learner")).toBeNull();
      const v = (await lease(ctx, warm, "learner"))!;
      expect(v.payload).toMatchObject({
        kind: "verify_eval", milestone: 13,
        opponents: [{
          milestone: opp.milestone, pairs: opp.pairs, checkpoint_download: { sha256: opp.checkpoint_download.sha256 },
        }],
      });
      expect((await verify(ctx, warm, v)).ok).toBe(true);
    }
    expect(await db.prepare("SELECT status,games_played,win_rate,fixed_score,slice_count FROM eval_results WHERE run_id=? AND milestone=13 AND attempt=1")
      .bind(run.id).first()).toEqual({ status: "completed", games_played: 0, win_rate: null, fixed_score: null, slice_count: 10 });
    expect(await db.prepare("SELECT id FROM eval_results WHERE run_id=? AND milestone=13 AND attempt=2").bind(run.id).first()).toBeNull();
    expect((await overview(ctx)).leaderboard[0].eval_matches_contributed).toBe(160);
    expect((await detail(ctx, run.id)).evals.at(-1)).toMatchObject({
      status: "completed",
      matches: expectedMatches,
    });
    const savedGames = ((await (await ctx.request(`/api/v1/runs/${run.id}/games/13`)).json()) as any).rounds[0].games;
    expect(savedGames).toHaveLength(6);
    expect(new Set(savedGames.map((g: any) => g.game_id)).size).toBe(6);
    expect(savedGames[0]).toMatchObject({
      game_id: `${run.id}_m13_t0_g0`,
      opponent: "Checkpoint r12",
      rule: "standard",
      result: "draw",
      ending: "rules",
    });
    expect((await overview(ctx)).latest_sample).toMatchObject({ milestone: 13, record: { game_id: `${run.id}_m13_t0_g0`, opponent: "Checkpoint r12" } });
  });

  it("verifies without yielding to a learner holding another run's session", async () => {
    const { ctx, run, admin, learner, node } = await setup({ milestone_interval: 1 });
    await learnRound(ctx, learner);
    const created = await ctx.request("/api/v1/admin/runs", { cookie: admin.cookie, body: {
      game: "go9", arm: "b3c128", milestone_interval: 2,
    } });
    const otherRun = (await created.json() as { run: { id: string } }).run.id;
    const other = await node("other-learner", ["learner"]);
    expect((await learnRound(ctx, other)).payload.run.id).toBe(otherRun);
    const evaluator = await node("engine", ["evaluator"], ["katago"]);
    await submitReport(ctx, evaluator, JSON.stringify(report()));

    const v = await lease(ctx, learner, "learner");
    expect(v?.payload).toMatchObject({ kind: "verify_eval", run: { id: run.id }, milestone: 1 });
  });

  it("verifies a finished evaluation before the next round even when games are ready to learn", async () => {
    const { ctx, learner, actor, node } = await setup({ milestone_interval: 1 });
    const evaluator = await node("engine", ["evaluator"], ["katago"]);
    await learnRound(ctx, learner);
    await submitReport(ctx, evaluator, JSON.stringify(report()));
    await playShard(ctx, actor, 65536);
    const v = (await lease(ctx, learner, "learner"))!;
    expect(v.payload.kind).toBe("verify_eval");
    expect((await verify(ctx, learner, v)).ok).toBe(true);
    expect((await lease(ctx, learner, "learner"))!.payload).toMatchObject({ kind: "learn_round", target_round: 2 });
  });

  it("returns orphan evaluations and verifications to their original queues", async () => {
    const { ctx, learner, node, admin } = await setup({ target_rounds:1 });
    const evaluator = await node("engine", ["evaluator"], ["katago"]);
    await ctx.request("/api/v1/admin/settings", {cookie:admin.cookie, method:"PATCH", body:{spot_check_prob:1}});
    await learnRound(ctx, learner);
    const state = () => ctx.env.DB.prepare("SELECT status,node_id,report_key FROM eval_results").first();
    const old = (await lease(ctx, evaluator, "evaluator"))!;
    expect(await state()).toMatchObject({status:"running", node_id:evaluator.nodeId});
    expect(await lease(ctx, evaluator, "actor")).toBeNull();
    expect(await state()).toEqual({status:"pending", node_id:null, report_key:null});
    expect(await ctx.env.DB.prepare("SELECT status,current_role FROM node_presence WHERE id=?").bind(evaluator.nodeId).first())
      .toEqual({status:"idle",current_role:null});
    const replacement = await submitReport(ctx, evaluator, JSON.stringify(report()));
    expect(replacement.lease_id).not.toBe(old.lease_id);
    const pending = await state();
    expect(pending).toMatchObject({status:"awaiting_verification", node_id:evaluator.nodeId, report_key:expect.any(String)});
    const lost = (await lease(ctx, learner, "learner"))!;
    expect(lost.payload.kind).toBe("verify_eval");
    expect(await lease(ctx, learner, "actor")).toBeNull();
    expect(await state()).toEqual(pending);
    expect((await verify(ctx, learner, lost)).status).toBe(409);
    const current = (await lease(ctx, learner, "learner"))!;
    expect((await verify(ctx, learner, current)).ok).toBe(true);
    expect(await state()).toMatchObject({status:"completed"});
  });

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
    expect((await complete(ctx, learner, first.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, shard_verdicts: [] })).status).toBe(400);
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
    const receipt = await ctx.env.DB.prepare("SELECT payload_json FROM task_leases WHERE id=?")
      .bind(active.lease_id).first<string>("payload_json");
    expect(receipt).not.toMatch(/https?:|sig=|X-Amz-/i);
    expect(JSON.parse(receipt!)).toMatchObject({ files: expect.arrayContaining([
      decodeURIComponent(new URL(active.payload.report_download.url).pathname.replace("/api/v1/blobs/", "")),
      decodeURIComponent(new URL(active.payload.checkpoint_download.url).pathname.replace("/api/v1/blobs/", "")),
    ]) });
    const u = new URL(active.payload.report_download.url);
    const file = await (await ctx.request(u.pathname + u.search)).arrayBuffer();
    expect(JSON.parse(new TextDecoder().decode(file))).toEqual(report());
    const both = await Promise.all([verify(ctx, winner, active), verify(ctx, winner, active)]);
    expect(both.filter((r) => r.ok)).toHaveLength(2);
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
    const checked = (await adminState(ctx, admin.cookie)).nodes.find((r: any) => r.id === n.nodeId);
    if (cause === "replay") expect(checked.verification_reason).toContain("评测");
    else expect(checked).toMatchObject({ verification_reason: null, evidence: 0 });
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
    const { ctx, run, learner, actor, node, admin } = await setup({ target_rounds: 2, milestone_interval: 1 });
    const first = await node("first", ["evaluator"], ["katago"], undefined, true);
    const second = await node("second", ["evaluator"], ["katago"], undefined, true);
    await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { spot_check_prob: 1 } });
    await learnRound(ctx, learner);
    await ctx.env.DB.prepare("UPDATE eval_results SET status='completed' WHERE run_id=? AND milestone=1").bind(run.id).run();
    await playShard(ctx, actor);
    await learnRound(ctx, learner);
    const verifier = await node("verifier", ["learner"], [], undefined, true);
    const submit = async (evaluator: TestNode, wins: number) => {
      const l = (await lease(ctx, evaluator, "evaluator"))!;
      expect(l.payload.milestone).toBe(2);
      const [opponent] = l.payload.opponents;
      const r = report(wins);
      const internal_rows = [{ opponent_milestone: 1, opponent_sha256: opponent.checkpoint_download.sha256,
        weights: "raw", our_evals: 16, opponent_evals: 16, games: 2, pairs: 1, wins: 1, draws: 0, losses: 1, score: 0.5 }];
      const games = [...r.games, ...["win", "loss"].map(result => ({ ...r.games[0], opponent: "Checkpoint r1", result }))];
      await upload(ctx, evaluator, l.lease_id, "report", JSON.stringify({ ...r, milestone: 2, games, internal_rows }));
      expect((await complete(ctx, evaluator, l.lease_id, { kind: "eval_done", milestone: 2, wall_sec: 2 })).ok).toBe(true);
    };
    const credit = async () => (await overview(ctx)).leaderboard[0].eval_matches_contributed;
    await submit(first, 70);
    expect((await verify(ctx, verifier, (await lease(ctx, verifier, "learner"))!)).status).toBe(200);
    expect(await credit()).toBe(102);
    expect(await lease(ctx, first, "evaluator")).toBeNull();
    await submit(second, choice === "agree" ? 70 : 20);
    expect((await overview(ctx)).runs[0].latest_win_rate).toBe(0.75);
    const repeat = (await lease(ctx, verifier, "learner"))!;
    expect(repeat.payload.kind).toBe("verify_eval");
    expect((await verify(ctx, verifier, repeat)).status).toBe(200);
    expect(await credit()).toBe(204);
    if (choice === "agree") {
      expect((await detail(ctx, run.id)).evals.at(-1)).toMatchObject({ status: "completed", win_rate: 0.75, repeat_p: 1 });
    } else {
      const ov = await overview(ctx);
      expect(ov.latest_sample).toBeNull();
      expect(ov.runs[0]).toMatchObject({ latest_win_rate: null, ratings: [{ milestone: 1 }] });
      expect((await detail(ctx, run.id)).evals.at(-1)).toMatchObject({ status: "disputed", matches: [] });
      const d = (await adminState(ctx, admin.cookie)).disputes[0];
      expect(d.repeat_p).toBeLessThan(0.001);
      const url = `/api/v1/admin/evaluations/${d.id}/resolve`;
      expect((await ctx.request(url, { key: first.key, body: { decision: choice } })).status).toBe(403);
      const send = () => ctx.request(url, { cookie: admin.cookie, body: { decision: choice } });
      expect((await Promise.all([send(), send()])).map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await adminState(ctx, admin.cookie)).disputes).toHaveLength(0);
      if (choice === "discard") expect((await detail(ctx, run.id)).evals.at(-1)).toMatchObject({ status: "pending" });
      else expect((await overview(ctx)).runs[0].latest_win_rate).toBe(choice === "first" ? 0.75 : 0.25);
      expect(await credit()).toBe(choice === "discard" ? 0 : 102);
      expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'admin.eval.resolve'").first("n")).toBe(1);
    }
  });
});

describe("verification decisions", () => {
  const reject = (code: string, log_e: number | null = null) => ({ outcome: "rejected", reason_code: code, reason: code,
    evals_verified: 0, games_verified: 0, log_e });

  it("preserves pending data on verifier self-test failure and treats duplicate games and occasional deviations separately", async () => {
    const { ctx, learner, actor, run, admin } = await setup();
    await learnRound(ctx, learner); await playShard(ctx, actor);
    const failed = (await lease(ctx, learner, "learner"))!;
    expect((await fail(ctx, learner, failed, "verifier_self_test_failed changed control accepted")).status).toBe(200);
    expect((await detail(ctx, run.id)).recent_shards[0]).toMatchObject({ status: "pending", verdict: null });
    expect((await adminState(ctx, admin.cookie)).nodes.find((n: any) => n.id === learner.nodeId).self_check_failure).toContain("verifier_self_test_failed");
    const resumed = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, resumed);
    for (const bad of [reject("corrupt", 4), reject("stale", 4), reject("numeric"), reject("inconsistent")]) {
      expect((await results(ctx, learner, resumed, bad)).status).toBe(400);
    }
    expect((await results(ctx, learner, resumed, { games_skipped: 3, games_verified: 1 })).status).toBe(200);
    expect((await detail(ctx, run.id)).recent_shards[0]).toMatchObject({ status: "consumed", games_skipped: 3 });
    await playShard(ctx, actor);
    const numeric = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, numeric);
    await results(ctx, learner, numeric, reject("numeric", Math.log(50)));
    expect((await detail(ctx, run.id)).recent_shards[0]).toMatchObject({ status: "quarantined", reason_code: "numeric" });
    expect((await adminState(ctx, admin.cookie)).nodes.find((n: any) => n.id === actor.nodeId)).toMatchObject({
      verification_reason: null, evidence: Math.log(50), games_contributed: 1,
    });
  });

  it("keeps account evidence when a contributor rotates machines and clears the whole account after review", async () => {
    const { ctx, node, learner, admin } = await setup();
    const key = await contributor(ctx, admin.cookie), nodes = [];
    await learnRound(ctx, learner);
    for (let i = 0; i < 4; i++) {
      const n = await node(`rotated-${i}`, ["actor"], [], key); nodes.push(n);
      await playShard(ctx, n);
      const l = (await lease(ctx, learner, "learner"))!; await prepareRound(ctx, learner, l);
      expect((await results(ctx, learner, l, reject("numeric", Math.log(50)))).status).toBe(200);
      const account = (await adminState(ctx, admin.cookie)).users.find((u: any) => u.email === "actor@tengen.local");
      expect(account.evidence).toBeCloseTo((i + 1) * Math.log(50));
      expect(Boolean(account.verification_reason)).toBe(i === 3);
    }
    const account = (await adminState(ctx, admin.cookie)).users.find((u: any) => u.email === "actor@tengen.local");
    expect(account.verification_node).toBe(nodes[3].nodeId);
    expect(await ctx.env.DB.prepare("SELECT * FROM verification_counts").first()).toEqual({ total: 1, flagged: 1 });
    await ctx.env.DB.prepare("DELETE FROM worker_nodes WHERE id=?").bind(nodes[3].nodeId).run();
    const fresh = await node("brand-new", ["actor"], [], key);
    expect((await ctx.request("/api/v1/tasks/lease", { key, body: { node_id: fresh.nodeId, roles: ["actor"], games: [] } })).status).toBe(403);
    const reset = await ctx.request(`/api/v1/admin/users/${account.id}/verification/release`, { cookie: admin.cookie, body: {} });
    expect(reset.status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT SUM(evidence) AS total FROM worker_nodes WHERE user_id=?").bind(account.id).first("total")).toBe(0);
    expect(await ctx.env.DB.prepare("SELECT evidence FROM user_profiles WHERE user_id=?").bind(account.id).first("evidence")).toBe(0);
    expect(await lease(ctx, fresh, "actor")).toBeTruthy();
  });

  it("detects one persistently deviating machine despite nine normal peers on the same account", async () => {
    const { ctx, learner, node, admin } = await setup({ samples_per_round: 20480 });
    await learnRound(ctx, learner);
    const key = await contributor(ctx, admin.cookie);
    const nodes = await Promise.all(Array.from({ length: 10 }, (_, i) => node(`box-${i}`, ["actor"], [], key)));
    for (let round = 0; round < 4; round++) {
      for (const n of nodes) await playShard(ctx, n);
      const l = (await lease(ctx, learner, "learner"))!; await prepareRound(ctx, learner, l);
      const verdicts = l.payload.shards.map((s: any) => verdict(s.shard_id, s.node_id === nodes[0].nodeId
        ? reject("numeric", Math.log(50)) : { log_e: Math.log(0.5 / 0.99) }));
      expect(verdicts).toHaveLength(10);
      expect((await complete(ctx, learner, l.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: l.sessionId, shard_verdicts: verdicts })).status).toBe(200);
    }
    const state = await adminState(ctx, admin.cookie);
    const account = state.users.find((u: any) => u.email === "actor@tengen.local");
    expect(account.verification_node).toBe(nodes[0].nodeId);
    expect(account.evidence).toBeLessThan(Math.log(2e6));
    expect(state.nodes.find((n: any) => n.id === nodes[0].nodeId).evidence).toBeGreaterThan(Math.log(2e6));
    expect(state.gate.opened_at).toBeNull();
  });

  it("opens the global gate only above half, pauses affected lines, holds later decisions, and releases them individually", async () => {
    const { ctx, run, learner, node, admin } = await setup({ samples_per_round: 8192 });
    const producers = await Promise.all([0, 1, 2, 3].map((i) => node("box" + i, ["actor"])));
    await learnRound(ctx, learner);
    for (const n of producers) await playShard(ctx, n);
    const l = (await lease(ctx, learner, "learner"))!; await prepareRound(ctx, learner, l);
    expect((await complete(ctx, learner, l.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: l.sessionId,
      shard_verdicts: l.payload.shards.map((s: any) => verdict(s.shard_id, producers.slice(0, 2).some((n) => n.nodeId === s.node_id)
        ? reject("violation") : { outcome: "deferred" })) })).status).toBe(200);
    let state = await adminState(ctx, admin.cookie);
    expect(state.gate.opened_at).toBeNull();
    expect(await ctx.env.DB.prepare("SELECT * FROM verification_counts").first()).toEqual({ flagged: 2, total: 4 });
    const l2 = (await lease(ctx, learner, "learner"))!; await prepareRound(ctx, learner, l2);
    expect((await complete(ctx, learner, l2.lease_id, { kind: "learn_done", rows_added: 0, samples_trained: 0, session_id: l2.sessionId,
      shard_verdicts: l2.payload.shards.map((s: any) => verdict(s.shard_id, s.node_id === producers[2].nodeId
        ? reject("violation") : { outcome: "deferred" })) })).status).toBe(200);
    state = await adminState(ctx, admin.cookie);
    expect(state.gate.reason).toContain("4 个提交单位中有 3 个");
    expect(state.runs.find((r: any) => r.id === run.id).status).toBe("paused");
    expect(state.nodes.find((n: any) => n.id === producers[2].nodeId)).toMatchObject({ verification_reason: null, verification_review: expect.any(String) });
    const resume = () => ctx.request(`/api/v1/admin/runs/${run.id}`, { cookie: admin.cookie, method: "PATCH", body: { status: "active" } });
    expect((await resume()).status).toBe(409);
    await ctx.request("/api/v1/admin/runs", { cookie: admin.cookie, body: { game: "go9", arm: "b3c128", samples_per_round: 4096 } });
    await learnRound(ctx, learner);
    await playShard(ctx, producers[3]);
    const other = (await lease(ctx, learner, "learner"))!; await prepareRound(ctx, learner, other);
    expect((await results(ctx, learner, other, reject("numeric", 15))).status).toBe(200);
    expect((await detail(ctx, other.payload.run.id)).run.status).toBe("active");
    const released = await ctx.request("/api/v1/admin/verification/release", { cookie: admin.cookie, body: {} });
    expect(released.status).toBe(200); expect((await released.json() as any).pending_review).toHaveLength(2);
    expect((await resume()).status).toBe(200);
    state = await adminState(ctx, admin.cookie);
    expect(state.nodes.filter((n: any) => n.status === "quarantined")).toHaveLength(2);
    for (const [i, confirm] of [[2, true], [3, false]] as const) {
      expect((await ctx.request(`/api/v1/admin/nodes/${producers[i].nodeId}/quarantine`, { cookie: admin.cookie,
        body: { quarantined: confirm } })).status).toBe(200);
    }
    state = await adminState(ctx, admin.cookie);
    expect(state.nodes.find((n: any) => n.id === producers[2].nodeId).status).toBe("quarantined");
    expect(state.nodes.find((n: any) => n.id === producers[3].nodeId)).toMatchObject({ verification_review: null, evidence: 0 });
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='system.node.quarantine'").first("n")).toBe(2);
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='admin.verification.release'").first("n")).toBe(1);
  });

  it("prefers a different evaluator after rejection and holds only the milestone after three rejected reports", async () => {
    const { ctx, run, node, admin, learner } = await setup({ milestone_interval: 1 });
    const first = await node("eval-A", ["evaluator"], ["katago"]), second = await node("eval-B", ["evaluator"], ["katago"]);
    await learnRound(ctx, learner);
    for (const [i, n] of [first, second, first].entries()) {
      if (i > 0) expect(await lease(ctx, i === 1 ? first : second, "evaluator")).toBeNull();
      await submitReport(ctx, n, JSON.stringify(report()));
      const v = (await lease(ctx, learner, "learner"))!;
      const rep = { kind: "verify_eval_done", milestone: 1, outcome: "rejected", reason_code: "numeric", reason: "偏差 0.01", log_e: Math.log(2), wall_sec: 1 };
      expect((await complete(ctx, learner, v.lease_id, rep)).status).toBe(200);
    }
    expect(await lease(ctx, second, "evaluator")).toBeNull();
    expect((await detail(ctx, run.id)).evals[0].status).toBe("needs_review");
    expect((await detail(ctx, run.id)).run.status).toBe("active");
    const st = await adminState(ctx, admin.cookie);
    expect(st.nodes.find((n: any) => n.id === first.nodeId).evidence).toBeCloseTo(2 * Math.log(2));
    expect(st.nodes.find((n: any) => n.id === second.nodeId).evidence).toBeCloseTo(Math.log(2));
    const retry = `/api/v1/admin/evaluations/${st.blocked_evaluations[0].id}/retry`;
    expect((await ctx.request(retry, { key: first.key, body: {} })).status).toBe(403);
    expect((await ctx.request(retry, { cookie: admin.cookie, body: {} })).status).toBe(200);
    await submitReport(ctx, second, JSON.stringify(report()));
    const v = (await lease(ctx, learner, "learner"))!;
    expect((await verify(ctx, learner, v)).status).toBe(200);
    expect((await detail(ctx, run.id)).evals[0].status).toBe("completed");
  });
});

it("stops an administrator's single node at ln(10^6) and needs five shards at a constant log_e of 3", async () => {
  const { ctx, actor, learner, admin } = await setup();
  await learnRound(ctx, learner);
  for (let i = 1; i <= 5; i++) {
    await playShard(ctx, actor);
    const l = (await lease(ctx, learner, "learner"))!;
    await prepareRound(ctx, learner, l);
    expect((await results(ctx, learner, l, { log_e: 3 })).status).toBe(200);
    const state = await adminState(ctx, admin.cookie);
    expect(Boolean(state.nodes.find((n: any) => n.id === actor.nodeId).verification_reason)).toBe(i === 5);
    expect(state.users[0]).toMatchObject({ verification_reason: null, evidence: 0 });
  }
  expect(await lease(ctx, learner, "actor")).toBeTruthy();
});
