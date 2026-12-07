import { expect, it } from "vitest";
import { archiveLadderGames, gunzipBytes } from "../src/ladder-archive";
import { activeLadderNodes, pruneLadderActivity, sweepExpiredLadderLeases } from "../src/public-ladder";
import { getStorage, reconcileStorage } from "../src/storage-admin";
import { createTestEnv } from "./helpers";

const conditions = { cpu: "Test CPU", gpu: null, threads: 1, hash_mb: 64, openings: 50 };
const player = (id: string, extra = {}) => ({
  id, engine: id.split("@")[0], name: id, version: "1", search_limit: "nodes 10", run_id: null, milestone: null, details: { license: "MIT" }, ...extra,
});
const game = (first: string, second: string, opening: number, first_score: number) => ({
  first, second, opening, first_score, ending: "rules", moves: [1, 2, 3], first_ms: 10, second_ms: 20, played_at: "2026-12-04T12:00:00+00:00",
});

async function setup() {
  const ctx = createTestEnv();
  const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
  const mint = async (cookie: string, kind = "worker") =>
    (await (await ctx.request("/api/v1/account/keys", { cookie, body: { name: "k", kind } })).json<{ key: string }>()).key;
  const key = await mint(admin.cookie);
  const post = (body: unknown, k = key) => ctx.request("/api/v1/ladder-runner/results", { key: k, body });
  const read = async () => {
    await (await caches.open("hub-public-v3")).delete("http://127.0.0.1:8787/api/v1/ladder/xiangqi");
    return ctx.request("/api/v1/ladder/xiangqi");
  };
  return { ctx, admin, mint, post, read, key };
}

it("stores each ladder game once and serves directional totals with replays", async () => {
  const { ctx, post, read } = await setup();
  expect((await read()).status).toBe(404);
  const players = [player("a@n10"), player("b@n10")];
  const body = { game: "xiangqi", conditions, players, games: [game("a@n10", "b@n10", 0, 1), game("b@n10", "a@n10", 0, 0.5)] };
  expect(await (await post(body)).json()).toEqual({ ok: true, added: 2 });
  // A retried batch must not count twice; new games in it still do.
  const retry = { ...body, games: [...body.games, game("a@n10", "b@n10", 1, 0)] };
  expect(await (await post(retry)).json()).toEqual({ ok: true, added: 1 });

  const ladder = await (await read()).json<any>();
  expect(ladder).toMatchObject({ game: "xiangqi", conditions });
  expect(ladder.players.map((p: any) => [p.id, p.details])).toEqual([["a@n10", { license: "MIT" }], ["b@n10", { license: "MIT" }]]);
  expect(ladder.pairs).toEqual([
    { first: "a@n10", second: "b@n10", wins: 1, draws: 0, losses: 1, first_ms: 20, second_ms: 40 },
    { first: "b@n10", second: "a@n10", wins: 0, draws: 1, losses: 0, first_ms: 10, second_ms: 20 },
  ]);
  const replays = await (await ctx.request("/api/v1/ladder/games/b@n10/a@n10")).json<any>();
  expect(replays.games.map((g: any) => [g.opening, g.first, g.first_score, g.moves])).toEqual([
    [0, "a@n10", 1, [1, 2, 3]], [0, "b@n10", 0.5, [1, 2, 3]], [1, "a@n10", 0, [1, 2, 3]],
  ]);
});

it("accepts ladder results only from evaluator workers", async () => {
  const { ctx, admin, mint, post } = await setup();
  const body = { game: "xiangqi", conditions, players: [], games: [] };
  expect((await ctx.request("/api/v1/ladder-runner/results", { body })).status).toBe(401);
  const bob = await ctx.signupAndLogin("bob@tengen.local", { name: "Bob" });
  await ctx.request(`/api/v1/admin/users/${bob.user.id}/approve`, { cookie: admin.cookie, body: { approval_status: "approved" } });
  expect((await post(body, await mint(bob.cookie))).status).toBe(403);
  expect((await post(body, await mint(admin.cookie, "admin"))).status).toBe(403);
  expect((await ctx.request("/api/v1/ladder-runner/results", { cookie: admin.cookie, body })).status).toBe(403);
  expect((await post(body)).status).toBe(200);
});

it("rejects malformed results without saving any game", async () => {
  const { ctx, post } = await setup();
  const players = [player("a@n10"), player("b@n10")];
  const ok = game("a@n10", "b@n10", 0, 1);
  const send = (over: object) => post({ game: "xiangqi", conditions, players, games: [ok], ...over });
  for (const over of [
    { game: "chess" }, { conditions: null }, { conditions: { ...conditions, cpu: { name: "x" } } }, { games: [{ ...ok, moves: [99_999] }] }, { games: [{ ...ok, opening: 50 }] }, { players: [player("", {})] }, { players: [player("a@n10", { details: [] })] },
    { games: [ok, { ...ok, first_score: 0.7 }] }, { games: [{ ...ok, moves: [] }] }, { games: [{ ...ok, moves: [1, -2] }] },
    { games: [{ ...ok, second: "a@n10" }] }, { games: [{ ...ok, second: "missing@n1" }] }, { games: [{ ...ok, played_at: "yesterday" }] },
    { games: Array(101).fill(ok) }, { games: [ok, ok] },
  ]) expect((await send(over)).status, JSON.stringify(over).slice(0, 120)).toBe(400);
  expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM ladder_games").first("n")).toBe(0);
  expect((await send({})).status).toBe(200);
  // The same id must keep meaning the same engine, version, budget and checkpoint; a display name may be corrected.
  const next = game("a@n10", "b@n10", 1, 1);
  for (const over of [{ search_limit: "nodes 99" }, { version: "2" }, { milestone: 5 }])
    expect((await send({ players: [player("c@n10"), player("a@n10", over), players[1]], games: [next] })).status).toBe(409);
  // A different game under a used slot is a conflict, not a retry.
  expect((await send({ players: [player("c@n10"), ...players], games: [next, { ...ok, moves: [9] }] })).status).toBe(409);
  expect(await ctx.env.DB.prepare("SELECT (SELECT COUNT(*) FROM ladder_games) || '/' || (SELECT COUNT(*) FROM ladder_players) AS n").first("n")).toBe("1/2");
  expect((await send({ players: [player("a@n10", { name: "A" })], games: [next] })).status).toBe(200);
});

it("offers the newest evaluated checkpoint whose file still exists", async () => {
  const { ctx, key } = await setup();
  const db = ctx.env.DB;
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO training_runs (id, title, game, arm, seed, status, created_at, updated_at) VALUES
    ('live','Live','xiangqi','XQ_b6c512',17,'active',?1,?1),('old','Old','xiangqi','XQ_b4c384',18,'archived',?1,?1),('go','Go','go9','mini',1,'active',?1,?1)`).bind(now).run();
  await db.batch([
    db.prepare("DROP TRIGGER grant_active_upload"),
    ...["live/16", "live/32", "live/40", "live/48", "old/16"].map((id) => db.prepare(
      `INSERT INTO uploads (id, run_id, lease_id, user_id, kind, round, size_bytes, sha256, status, created_at, grant_times, last_grant_at)
       VALUES (?1, ?2, ?1, 'u', 'actor_model', 1, 1, 'f', ?3, ?4, '[]', ?4)`).bind(id, id.split("/")[0], id === "live/48" ? "deleted" : "committed", now)),
    ...[["live", 16, "completed"], ["live", 32, "completed"], ["live", 40, "completed"], ["live", 48, "completed"], ["live", 64, "running"], ["old", 16, "completed"]].map(([run, m, s]) =>
      db.prepare("INSERT INTO eval_results (run_id, milestone, status, checkpoint_key, checkpoint_sha256, completed_at, created_at) VALUES (?1,?2,?3,?4,'f',?5,?5)")
        .bind(run, m, s, `${run}/${m}`, now)),
  ]);
  // Round 40 was rolled back after it had been evaluated.
  await db.prepare("UPDATE uploads SET invalidated=1 WHERE id='live/40'").run();
  const res = await ctx.request("/api/v1/ladder-runner/checkpoints/xiangqi", { key });
  const { checkpoints } = await res.json<any>();
  expect(checkpoints).toEqual([{
    run_id: "live", title: "Live", arm: "XQ_b6c512", seed: 17, milestone: 32, completed_at: now, sha256: "f", download: expect.stringContaining("live/32"),
  }]);
});

it("keeps offering the generation on the ladder until every search budget of it is rated precisely", async () => {
  const { ctx, key } = await setup();
  const db = ctx.env.DB;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare("DROP TRIGGER grant_active_upload"),
    db.prepare("INSERT INTO training_runs (id, title, game, arm, seed, status, created_at, updated_at) VALUES ('live','Live','xiangqi','XQ_b6c512',17,'active',?1,?1)").bind(now),
    ...[16, 32, 48].map((m) => db.prepare(
      `INSERT INTO uploads (id, run_id, lease_id, user_id, kind, round, size_bytes, sha256, status, created_at, grant_times, last_grant_at)
       VALUES (?1, 'live', ?1, 'u', 'actor_model', ?2, 1, 'f', 'committed', ?3, '[]', ?3)`).bind(`live/${m}`, m, now)),
    ...[16, 32, 48].map((m) => db.prepare(
      "INSERT INTO eval_results (run_id, milestone, status, checkpoint_key, checkpoint_sha256, completed_at, created_at) VALUES ('live',?1,'completed',?2,?3,?4,?4)")
      .bind(m, `live/${m}`, `sha${m}`, now)),
  ]);
  const offered = async () =>
    (await (await ctx.request("/api/v1/ladder-runner/checkpoints/xiangqi", { key })).json<any>()).checkpoints.map((c: any) => [c.milestone, c.sha256]);
  const enter = (m: number, at = now) => db.batch([64, 800].map((evals) => db.prepare(
    `INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at)
     VALUES (?1, 'xiangqi', 'live', 'Live', ?2, ?3, 'live', ?2, '{}', ?4)`).bind(`live:r${m}@e${evals}`, m, `evals ${evals}`, at)));
  // Three engines that already know their ratings well; our tiers score 50% against two of them, split across both colours.
  await db.batch([
    ...["a", "b", "c"].map((e) => db.prepare(
      `INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at)
       VALUES (?1, 'xiangqi', ?2, ?2, '1', 'nodes 10', NULL, NULL, '{}', ?3)`).bind(`${e}@n10`, e, now)),
    ...[["a@n10", "b@n10"], ["b@n10", "c@n10"], ["a@n10", "c@n10"]].map(([x, y]) => db.prepare(
      "INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms) VALUES ('xiangqi', ?1, ?2, 1000, 0, 1000, 1, 1)").bind(x, y)),
  ]);
  const add = (first: string, second: string, wins: number, losses: number) => db.prepare(
    `INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms) VALUES ('xiangqi', ?1, ?2, ?3, 0, ?4, 1, 1)
     ON CONFLICT (game, first, second) DO UPDATE SET wins=wins+excluded.wins, losses=losses+excluded.losses`).bind(first, second, wins, losses);
  const play = (id: string, games: number) => db.batch([
    add(id, "a@n10", Math.ceil(games / 4), Math.floor(games / 4)),
    add("b@n10", id, Math.ceil(games / 4), Math.floor(games / 4)),
  ]);

  // Nothing on the ladder yet: the newest evaluated weight enters.
  expect(await offered()).toEqual([[48, "sha48"]]);

  // Round 32 entered earlier and has not finished rating: newer weights wait.
  await enter(32);
  expect(await offered()).toEqual([[32, "sha32"]]);
  await play("live:r32@e64", 400);
  await play("live:r32@e800", 96);
  expect(await offered()).toEqual([[32, "sha32"]]);
  // 104 games are enough to show the tier as rated, but its error (about ±55) is still above the target.
  await play("live:r32@e800", 8);
  expect(await offered()).toEqual([[32, "sha32"]]);
  await play("live:r32@e800", 280);
  expect(await offered()).toEqual([[48, "sha48"]]);

  // An older half-rated generation is never brought back once a newer one entered.
  await enter(48);
  await db.prepare("DELETE FROM ladder_pairs WHERE first LIKE 'live:r32%' OR second LIKE 'live:r32%'").run();
  expect(await offered()).toEqual([[48, "sha48"]]);
  await db.batch([
    db.prepare("INSERT INTO uploads (id, run_id, lease_id, user_id, kind, round, size_bytes, sha256, status, created_at, grant_times, last_grant_at) VALUES ('live/64','live','live/64','u','actor_model',64,1,'f','committed',?1,'[]',?1)").bind(now),
    db.prepare("INSERT INTO eval_results (run_id, milestone, status, checkpoint_key, checkpoint_sha256, completed_at, created_at) VALUES ('live',64,'completed','live/64','sha64',?1,?1)").bind(now),
  ]);
  expect(await offered()).toEqual([[48, "sha48"]]);

  // A tier nobody plays cannot hold the ladder forever.
  await db.prepare("UPDATE ladder_players SET created_at=?1 WHERE milestone=48").bind(new Date(Date.now() - 13 * 3600_000).toISOString()).run();
  expect(await offered()).toEqual([[64, "sha64"]]);
  await db.prepare("UPDATE ladder_players SET created_at=?1 WHERE milestone=48").bind(now).run();
  expect(await offered()).toEqual([[48, "sha48"]]);

  // A rolled-back generation gives way to the newest usable weight.
  await db.prepare("UPDATE uploads SET invalidated=1 WHERE id='live/48'").run();
  expect(await offered()).toEqual([[64, "sha64"]]);

  // Leases follow the same choice: only the held generation's networks are dispatched.
  await db.prepare("UPDATE uploads SET invalidated=0 WHERE id='live/48'").run();
  const lease = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "gpu", count: 4, max_openings: 4, players: [player("a@n10", { engine: "a" })], available_engines: ["a"], allow_networks: true, evals: [64, 800] },
  })).json<any>();
  expect(lease.checkpoints.map((c: any) => c.milestone)).toEqual([48]);
  expect(lease.leases.length).toBeGreaterThan(0);
  expect(lease.leases.every((l: any) => [l.first, l.second].some((id: string) => id.startsWith("live:r48@")))).toBe(true);
});

it("plays our weights at the search budgets set through the admin API, switching generations as soon as they change", async () => {
  const { ctx, admin, key } = await setup();
  const db = ctx.env.DB;
  const now = new Date().toISOString();
  const earlier = new Date(Date.now() - 3600_000).toISOString();
  await db.batch([
    db.prepare("DROP TRIGGER grant_active_upload"),
    db.prepare("INSERT INTO training_runs (id, title, game, arm, seed, status, created_at, updated_at) VALUES ('live','Live','xiangqi','XQ_b6c512',17,'active',?1,?1)").bind(now),
    ...[32, 48, 64].map((m) => db.prepare(
      `INSERT INTO uploads (id, run_id, lease_id, user_id, kind, round, size_bytes, sha256, status, created_at, grant_times, last_grant_at)
       VALUES (?1, 'live', ?1, 'u', 'actor_model', ?2, 1, 'f', 'committed', ?3, '[]', ?3)`).bind(`live/${m}`, m, now)),
    ...[32, 48].map((m) => db.prepare(
      "INSERT INTO eval_results (run_id, milestone, status, checkpoint_key, checkpoint_sha256, completed_at, created_at) VALUES ('live',?1,'completed',?2,?3,?4,?4)")
      .bind(m, `live/${m}`, `sha${m}`, now)),
    ...["a", "b", "c"].map((e) => db.prepare(
      `INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at)
       VALUES (?1, 'xiangqi', ?2, ?2, '1', 'nodes 10', NULL, NULL, '{}', ?3)`).bind(`${e}@n10`, e, earlier)),
    ...[["a@n10", "b@n10"], ["b@n10", "c@n10"], ["a@n10", "c@n10"]].map(([x, y]) => db.prepare(
      "INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms) VALUES ('xiangqi', ?1, ?2, 1000, 0, 1000, 1, 1)").bind(x, y)),
  ]);
  const offered = async () =>
    (await (await ctx.request("/api/v1/ladder-runner/checkpoints/xiangqi", { key })).json<any>()).checkpoints.map((c: any) => [c.milestone, c.evals ?? null]);
  const enter = (m: number, evals: number[], at: string) => db.batch(evals.map((e) => db.prepare(
    `INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at)
     VALUES (?1, 'xiangqi', 'live', 'Live', ?2, ?3, 'live', ?2, '{}', ?4)`).bind(`live:r${m}@e${e}`, m, `evals ${e}`, at)));
  const play = (id: string, games: number) => db.batch(["a@n10", "b@n10"].map((opp) => db.prepare(
    "INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms) VALUES ('xiangqi', ?1, ?2, ?3, 0, ?3, 1, 1)")
    .bind(id, opp, games / 4)));
  const setTiers = (body: unknown, auth: { cookie?: string; key?: string } = { cookie: admin.cookie }) =>
    ctx.request("/api/v1/admin/ladder/xiangqi/tiers", { ...auth, method: "PUT", body });

  // Nothing set: a new generation gets no budgets (the machine uses its own), one on the ladder keeps the ones it has.
  expect(await offered()).toEqual([[48, null]]);
  await enter(32, [64, 800], earlier);
  expect(await offered()).toEqual([[32, [64, 800]]]);

  // Setting 129 and 1025 takes effect at once: round 32, still rating its old tiers, gives way to the newest evaluated weight.
  await play("live:r32@e64", 400);
  expect((await setTiers({ evals: [0] })).status).toBe(400);
  expect((await setTiers({ evals: [129, 129] })).status).toBe(400);
  expect((await setTiers({ evals: [129, 1025] }, { key })).status).toBe(403);
  const set = await (await setTiers({ evals: [1025, 129] })).json<any>();
  expect(set.current).toEqual([129, 1025]);
  expect(set.history.map((h: any) => h.evals)).toEqual([[129, 1025]]);
  expect(await offered()).toEqual([[48, [129, 1025]]]);
  // Its games and tiers stay where they were.
  expect((await db.prepare("SELECT COUNT(*) AS n FROM ladder_players WHERE milestone=32").first<{ n: number }>())!.n).toBe(2);
  const audit = await db.prepare("SELECT detail_json FROM audit_log WHERE action='admin.ladder.tiers'").first<{ detail_json: string }>();
  expect(JSON.parse(audit!.detail_json).evals).toEqual([129, 1025]);

  // A machine still on its old flags registers 64 and 800 for it: those tiers get no games and do not count towards rating.
  const entered = new Date().toISOString();
  await enter(48, [64, 800], entered);
  await enter(48, [129, 1025], entered);
  await db.batch([
    db.prepare("INSERT INTO eval_results (run_id, milestone, status, checkpoint_key, checkpoint_sha256, completed_at, created_at) VALUES ('live',64,'completed','live/64','sha64',?1,?1)").bind(now),
  ]);
  await play("live:r48@e64", 400);
  await play("live:r48@e800", 400);
  expect(await offered()).toEqual([[48, [129, 1025]]]);
  const lease = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "gpu", count: 8, max_openings: 4, available_engines: ["a", "b", "c"], allow_networks: true, evals: [64, 129, 800, 1025] },
  })).json<any>();
  const ours = lease.leases.flatMap((l: any) => [l.first, l.second]).filter((id: string) => id.startsWith("live:"));
  expect(ours.length).toBeGreaterThan(0);
  expect(ours.every((id: string) => /@e(129|1025)$/.test(id))).toBe(true);
  await play("live:r48@e129", 400);
  await play("live:r48@e1025", 400);
  expect(await offered()).toEqual([[64, [129, 1025]]]);
});

it("stops dispatching pairs whose outcome is no longer in doubt once they have met", async () => {
  const { ctx, key } = await setup();
  const db = ctx.env.DB;
  const lease = async (ids: string[]) => (await (await ctx.request("/api/v1/ladder-runner/lease", {
    key, body: { game: "xiangqi", node_id: "cpu", count: 16, max_openings: 124, players: ids.map((id) => player(id, { engine: id[0] })) },
  })).json<any>()).leases.map((l: any) => [l.first, l.second].sort().join("-"));
  expect(await lease(["a@n10", "b@n10"])).toContain("a@n10-b@n10");
  await db.prepare("DELETE FROM ladder_leases").run();
  // a beat b 60-0 and close to a hundred openings are still unplayed: no more games for this pair.
  await db.prepare("INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms) VALUES ('xiangqi', 'a@n10', 'b@n10', 60, 0, 0, 1, 1)").run();
  expect(await lease(["a@n10", "b@n10"])).toEqual([]);
  // An even pair keeps playing, and a newcomer meets everyone once however lopsided it may turn out.
  await db.prepare("INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms) VALUES ('xiangqi', 'b@n10', 'c@n10', 30, 0, 30, 1, 1)").run();
  const pairs = new Set(await lease(["a@n10", "b@n10", "c@n10", "d@n10"]));
  expect(pairs.has("a@n10-b@n10")).toBe(false);
  expect(pairs.has("b@n10-c@n10")).toBe(true);
  expect(["a@n10-d@n10", "b@n10-d@n10", "c@n10-d@n10"].every((p) => pairs.has(p))).toBe(true);
});

it("never pairs two of our weights, not even ones that have not met", async () => {
  const { ctx, key } = await setup();
  const db = ctx.env.DB;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare("DROP TRIGGER grant_active_upload"),
    db.prepare("INSERT INTO training_runs (id, title, game, arm, seed, status, created_at, updated_at) VALUES ('live','Live','xiangqi','XQ_b6c512',17,'active',?1,?1)").bind(now),
    db.prepare(`INSERT INTO uploads (id, run_id, lease_id, user_id, kind, round, size_bytes, sha256, status, created_at, grant_times, last_grant_at)
      VALUES ('live/64','live','live/64','u','actor_model',64,1,'f','committed',?1,'[]',?1)`).bind(now),
    db.prepare("INSERT INTO eval_results (run_id, milestone, status, checkpoint_key, checkpoint_sha256, completed_at, created_at) VALUES ('live',64,'completed','live/64','f',?1,?1)").bind(now),
    ...["a", "b"].map((e) => db.prepare(
      `INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at)
       VALUES (?1, 'xiangqi', ?2, ?2, '1', 'nodes 10', NULL, NULL, '{}', ?3)`).bind(`${e}@n10`, e, now)),
    ...[64, 800].map((evals) => db.prepare(
      `INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at)
       VALUES (?1, 'xiangqi', 'live', 'Live', '64', ?2, 'live', 64, '{}', ?3)`).bind(`live:r64@e${evals}`, `evals ${evals}`, now)),
    db.prepare("INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms) VALUES ('xiangqi', 'a@n10', 'b@n10', 50, 0, 50, 1, 1)"),
  ]);
  const lease = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key, body: { game: "xiangqi", node_id: "gpu", count: 16, max_openings: 4, available_engines: ["a", "b"], allow_networks: true, evals: [64, 800] },
  })).json<any>();
  const pairs = new Set(lease.leases.map((l: any) => [l.first, l.second].sort().join("-")));
  expect(pairs.has("live:r64@e64-live:r64@e800")).toBe(false);
  expect(["a@n10-live:r64@e64", "a@n10-live:r64@e800", "b@n10-live:r64@e64", "b@n10-live:r64@e800"].every((p) => pairs.has(p))).toBe(true);
});

it("holds back new games from a machine while it is evaluating a milestone", async () => {
  const { ctx, admin, key } = await setup();
  const db = ctx.env.DB;
  const now = new Date().toISOString(), expires = new Date(Date.now() + 600_000).toISOString();
  await db.batch([
    db.prepare("INSERT INTO training_runs (id, title, game, arm, seed, status, created_at, updated_at) VALUES ('live','Live','xiangqi','XQ_b6c512',17,'active',?1,?1)").bind(now),
    db.prepare(`INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, roles_json, capabilities_json, status, last_seen_at, created_at, current_lease_id)
      VALUES ('gpu', ?1, 'gpu', 'fp_gpu', '["evaluator"]', '{"client_version":3}', 'online', ?2, ?2, 'job_eval')`).bind(admin.user.id, now),
    db.prepare(`INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, milestone, payload_json, leased_at, heartbeat_at, expires_at, task_kind)
      VALUES ('job_eval', 'live', 'gpu', ?1, 'evaluator', 'leased', 16, '{"kind":"eval_milestone"}', ?2, ?2, ?3, 'eval_milestone')`).bind(admin.user.id, now, expires),
  ]);
  const lease = async (node: string) => (await (await ctx.request("/api/v1/ladder-runner/lease", {
    key, body: { game: "xiangqi", node_id: node, count: 4, max_openings: 4, players: ["a@n10", "b@n10"].map((id) => player(id, { engine: id[0] })) },
  })).json<any>());
  // The evaluating machine gets nothing new; another machine keeps playing.
  const busy = await lease("gpu");
  expect(busy.leases).toEqual([]);
  expect(Array.isArray(busy.checkpoints)).toBe(true);
  expect((await lease("cpu")).leases.length).toBeGreaterThan(0);
  await db.prepare("DELETE FROM ladder_leases").run();
  // Once the evaluation lease is gone, it plays again.
  await db.prepare("UPDATE task_leases SET expires_at=?1 WHERE id='job_eval'").bind(new Date(Date.now() - 1000).toISOString()).run();
  expect((await lease("gpu")).leases.length).toBeGreaterThan(0);
});

it("lists our games against other engines, filtered in the path and scored from our side", async () => {
  const { ctx, post } = await setup();
  const db = ctx.env.DB;
  await db.prepare(`INSERT INTO training_runs (id, title, game, arm, created_at, updated_at) VALUES ('r','R','xiangqi','XQ_b6c512','2026-12-04','2026-12-04')`).run();
  const ours = player("r:r800@e64", { engine: "r", run_id: "r", milestone: 800, search_limit: "evals 64" });
  const older = player("r:r752@e64", { engine: "r", run_id: "r", milestone: 752, search_limit: "evals 64" });
  const at = (g: ReturnType<typeof game>, minute: number) => ({ ...g, played_at: `2026-12-05T12:${10 + minute}:00+00:00` });
  await post({ game: "xiangqi", conditions, players: [ours, older, player("a@n10", { name: "象眼" }), player("b@n10")], games: [
    at(game(ours.id, "a@n10", 0, 1), 1), at(game("a@n10", ours.id, 0, 1), 2), at(game("b@n10", ours.id, 0, 0), 3),
    at(game("a@n10", "b@n10", 0, 1), 4), at(game(ours.id, older.id, 0, 1), 5),
  ] });
  const sample = (game_id: string, opponent: string, result: string) => ({ game_id, opponent, result, rule: "standard", tengen_color: "white", moves: [4] });
  await db.prepare(`INSERT INTO eval_results (run_id, milestone, status, games_played, sample_games_json, completed_at, created_at)
    VALUES ('r',816,'completed',4,?1,'2026-12-04T00:00:00Z','2026-12-04')`).bind(JSON.stringify([
    sample("s1", "Pikafish (nodes=100)", "draw"), sample("s2", "Pikafish (nodes=1)", "win"), sample("s3", "Checkpoint r800", "loss"),
  ])).run();
  const read = async (path: string) => (await ctx.request(`/api/v1/ladder/library/xiangqi/${path}`)).json<any>();

  const all = await read("rivals/all/all/all/1");
  expect(all.games.map((g: any) => [g.opponent, g.search_limit, g.milestone, g.first, g.score, g.arm, g.moves])).toEqual([
    ["b@n10", "nodes 10", 800, false, 1, "XQ_b6c512", [1, 2, 3]], ["象眼", "nodes 10", 800, false, 0, "XQ_b6c512", [1, 2, 3]],
    ["象眼", "nodes 10", 800, true, 1, "XQ_b6c512", [1, 2, 3]], ["Pikafish", "nodes 100", 816, false, 0.5, "XQ_b6c512", [4]],
  ]);
  const tally = [
    { opponent: "象眼", wins: 1, draws: 0, losses: 1 }, { opponent: "Pikafish", wins: 0, draws: 1, losses: 0 }, { opponent: "b@n10", wins: 1, draws: 0, losses: 0 },
  ];
  expect(all.tally).toEqual(tally);
  const wins = await read(`rivals/win/all/${encodeURIComponent("象眼")}/1`);
  expect(wins.games.map((g: any) => g.id)).toEqual(["r:r800@e64|a@n10|0"]);
  expect(wins.tally).toEqual(tally);
  expect((await read("rivals/all/all/all/2")).games).toEqual([]);
  expect((await read("checkpoints/all/all/all/1")).games.map((g: any) => [g.opponent, g.search_limit, g.score])).toEqual([["Checkpoint r800", null, 0]]);
  for (const path of ["other/all/all/all/1", "rivals/won/all/all/1", "rivals/all/won/all/1", "rivals/all/all/all/0", "rivals/all/all/all/x"])
    expect((await ctx.request(`/api/v1/ladder/library/xiangqi/${path}`)).status).toBe(400);
});

it("takes an archived run off the ladder and out of the library but keeps its games", async () => {
  const { ctx, post, read, key } = await setup();
  const db = ctx.env.DB;
  await db.prepare(`INSERT INTO training_runs (id, title, game, arm, status, created_at, updated_at)
    VALUES ('old','Old','xiangqi','XQ_b4c384','archived','2026-12-04','2026-12-04'), ('live','Live','xiangqi','XQ_b6c512','active','2026-12-04','2026-12-04')`).run();
  const of = (run: string) => player(`${run}:r16@e64`, { engine: run, run_id: run, milestone: 16, search_limit: "evals 64" });
  await post({ game: "xiangqi", conditions, players: [of("old"), of("live"), player("a@n10")], games: [
    game("old:r16@e64", "a@n10", 0, 1), game("a@n10", "live:r16@e64", 0, 1),
  ] });
  expect((await (await read()).json<any>()).players.map((p: any) => p.id).sort()).toEqual(["a@n10", "live:r16@e64"]);
  const library = await (await ctx.request("/api/v1/ladder/library/xiangqi/rivals/all/all/all/1")).json<any>();
  expect(library.games.map((g: any) => g.run_id)).toEqual(["live"]);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM ladder_games").first("n")).toBe(2);
  expect((await (await ctx.request("/api/v1/ladder-runner/checkpoints/xiangqi", { key })).json<any>()).archived).toEqual(["old"]);
});

it("records how a decisive game ended and can list only those won on the board", async () => {
  const { ctx, post } = await setup();
  await ctx.env.DB.prepare("INSERT INTO training_runs (id, title, game, arm, created_at, updated_at) VALUES ('r','R','xiangqi','XQ_b6c512','2026-12-04','2026-12-04')").run();
  const ours = player("r:r800@e64", { engine: "r", run_id: "r", milestone: 800, search_limit: "evals 64" });
  const [mateScore, mate] = [0, [10, 586, 421, 1438, 512, 1355, 31, 29, 1367, 421]];
  const [foulScore, foul] = [0, [421, 160, 31, 179, 0, 377, 160, 773, 35, 323, 512, 1601, 1355, 1525, 1289, 114, 1361, 279, 1289, 114, 1361, 279]];
  await post({ game: "xiangqi", conditions, players: [ours, player("a@n10")], games: [
    { ...game(ours.id, "a@n10", 0, mateScore), moves: mate }, { ...game(ours.id, "a@n10", 1, foulScore), moves: foul },
    { ...game(ours.id, "a@n10", 2, 1), ending: "resign" },
  ] });
  const read = async (ending: string) => (await (await ctx.request(`/api/v1/ladder/library/xiangqi/rivals/all/${ending}/all/1`)).json<any>());
  expect((await read("all")).games.map((g: any) => g.ending).sort()).toEqual(["mate", "perpetual_check", "resign"]);
  const board = await read("board");
  expect(board.games.map((g: any) => g.ending)).toEqual(["mate"]);
  expect(board.tally.map((t: any) => t.wins + t.draws + t.losses)).toEqual([1]);
});

it("archives old games as immutable R2 chunks, preserves library tallies, accounts in storage, protects from orphans, and stays idempotent", async () => {
  const { ctx, admin, post, read } = await setup();
  const db = ctx.env.DB;
  await db.prepare(
    "INSERT INTO training_runs (id, title, game, arm, created_at, updated_at) VALUES ('r','R','xiangqi','XQ_b6c512','2026-10-01','2026-10-01')",
  ).run();
  const ours = player("r:r800@e64", { engine: "r", run_id: "r", milestone: 800, search_limit: "evals 64" });
  const a = player("a@n10", { name: "象眼" });
  const b = player("b@n10", { name: "悟空" });
  // 使用相对固定且远离当前时间的历史月份，避免真实时钟漂移导致测试不稳定。
  const oldAt = (day: number) => `2025-05-${String(day).padStart(2, "0")}T10:00:00Z`;
  const recentMs = Date.now() - 2 * 86_400_000;
  const recentAt = new Date(recentMs).toISOString();
  const nowMs = Date.now();

  // 4 engine-vs-engine old games + 9 Tengen-vs-a old games (4 wins incl. 1 mate, 3 draws, 2 losses incl. 1 mate) + 1 recent game.
  const batch = [
    { ...game("a@n10", "b@n10", 0, 1), ending: "resign", played_at: oldAt(1) },
    { ...game("b@n10", "a@n10", 0, 0), ending: "resign", played_at: oldAt(2) },
    { ...game("a@n10", "b@n10", 1, 0.5), ending: "rules", played_at: oldAt(3) },
    { ...game("b@n10", "a@n10", 1, 1), ending: "resign", played_at: oldAt(4) },
    // 4 Tengen wins (so library tally 4W/3D/2L would become fake 2W/2D/2L if computed from pruned ladder_games)
    { ...game(ours.id, "a@n10", 0, 1), ending: "mate", played_at: oldAt(5) },
    { ...game(ours.id, "a@n10", 1, 1), ending: "resign", played_at: oldAt(6) },
    { ...game(ours.id, "a@n10", 2, 1), ending: "resign", played_at: oldAt(7) },
    { ...game(ours.id, "a@n10", 9, 1), ending: "resign", played_at: oldAt(8) },
    // 3 Tengen draws
    { ...game(ours.id, "a@n10", 3, 0.5), ending: "rules", played_at: oldAt(9) },
    { ...game(ours.id, "a@n10", 4, 0.5), ending: "rules", played_at: oldAt(10) },
    { ...game(ours.id, "a@n10", 5, 0.5), ending: "rules", played_at: oldAt(11) },
    // 2 Tengen losses: opening 6 mate, opening 7 resign
    { ...game("a@n10", ours.id, 6, 1), ending: "mate", played_at: oldAt(12) },
    { ...game("a@n10", ours.id, 7, 1), ending: "resign", played_at: oldAt(13) },
    // 1 recent engine game (< 14 days) must stay untouched in D1
    { ...game("a@n10", "b@n10", 2, 1), ending: "resign", played_at: recentAt },
  ];
  expect(await (await post({ game: "xiangqi", conditions, players: [ours, a, b], games: batch })).json()).toEqual({ ok: true, added: 14 });

  const summary = await archiveLadderGames(ctx.env, { now: nowMs });
  expect(summary.archived_games).toBe(13);
  expect(summary.pinned_games).toBe(6);
  expect(summary.pruned_games).toBe(7); // 4 engine-only + 3 non-representative Tengen games
  expect(summary.skipped_locked).toBe(false);
  expect(summary.chunks).toHaveLength(1);
  expect(summary.chunks[0]).toMatchObject({ game: "xiangqi", month: "2025-05", game_count: 13 });
  expect(summary.chunks[0].object_key).toMatch(/^ladder\/archives\/xiangqi\/2025-05\/.+\.jsonl\.gz$/);

  // Remaining D1 hot rows = 6 pinned Tengen games + 1 recent game = 7.
  expect(await db.prepare("SELECT COUNT(*) AS n FROM ladder_games").first("n")).toBe(7);
  const pinnedRows = (await db.prepare("SELECT first, second, opening, ending FROM ladder_games WHERE pinned = 1 ORDER BY opening").all<any>()).results;
  expect(pinnedRows.map((r) => [r.opening, r.ending])).toEqual([
    [0, "mate"], [4, "rules"], [5, "rules"], [6, "mate"], [7, "resign"], [9, "resign"],
  ]);

  // Public library tally must still reflect full 4W / 3D / 2L from ladder_pairs, while available_games matches the 6 browsable hot rows!
  const lib = await (await ctx.request("/api/v1/ladder/library/xiangqi/rivals/all/all/all/1")).json<any>();
  expect(lib.tally).toEqual([{ opponent: "象眼", wins: 4, draws: 3, losses: 2 }]);
  expect(lib.available_games).toBe(6);
  expect(lib.games).toHaveLength(6);

  // Public archives API lists immutable chunks and signed download serves all 13 games.
  const archivesRes = await (await ctx.request("/api/v1/ladder/archives/xiangqi")).json<any>();
  expect(archivesRes.archives).toHaveLength(1);
  const firstArchive = archivesRes.archives[0];
  const dl = await ctx.request(new URL(firstArchive.download).pathname + new URL(firstArchive.download).search);
  expect(dl.status).toBe(200);
  const raw = new TextDecoder().decode(await gunzipBytes(new Uint8Array(await dl.arrayBuffer())));
  expect(raw.trim().split("\n")).toHaveLength(13);

  // Pair totals stay intact and re-uploading an archived+pruned game does NOT double-count.
  const ladderBefore = await (await read()).json<any>();
  const retryArchived = await post({ game: "xiangqi", conditions, players: [a, b], games: [batch[0]] });
  expect(await retryArchived.json()).toEqual({ ok: true, added: 0 });
  const ladderAfter = await (await read()).json<any>();
  expect(ladderAfter.pairs).toEqual(ladderBefore.pairs);

  // Late-arriving game creates a NEW immutable chunk; the first chunk URL & content stay unchanged.
  const lateGame = { ...game("a@n10", "b@n10", 10, 1), ending: "resign", played_at: oldAt(20) };
  expect(await (await post({ game: "xiangqi", conditions, players: [a, b], games: [lateGame] })).json()).toEqual({ ok: true, added: 1 });
  // Malformed JSON to admin archive returns 400 (never silently falls back to archiving all games).
  const badJsonRes = await ctx.request("/api/v1/admin/ladder/archive", {
    method: "POST",
    cookie: admin.cookie,
    headers: { "content-type": "application/json" },
    body: "{bad-json",
  } as any);
  expect(badJsonRes.status).toBe(400);

  // retention_days=0 is rejected to avoid wiping the entire hot table by mistake.
  const zeroRetRes = await ctx.request("/api/v1/admin/ladder/archive", {
    cookie: admin.cookie,
    body: { game: "xiangqi", retention_days: 0 },
  });
  expect(zeroRetRes.status).toBe(400);

  const adminRes = await ctx.request("/api/v1/admin/ladder/archive", {
    cookie: admin.cookie,
    body: { game: "xiangqi", retention_days: 14, max_games: 500 },
  });
  expect(adminRes.status).toBe(200);
  const adminBody = await adminRes.json<any>();
  expect(adminBody).toMatchObject({ ok: true, archived_games: 1, pruned_games: 1, pinned_games: 0 });
  expect(adminBody.chunks).toHaveLength(1);
  expect(adminBody.chunks[0].object_key).not.toBe(firstArchive.object_key);

  // Admin archive action is written to audit_log.
  const auditRow = await db.prepare("SELECT action, target_id FROM audit_log WHERE action = 'admin.ladder.archive'").first<any>();
  expect(auditRow).toEqual({ action: "admin.ladder.archive", target_id: "xiangqi" });

  // Storage overview accounts for ladder_archives bytes & count, and reconcileStorage never marks them as orphans.
  await reconcileStorage(ctx.env, nowMs, true);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM storage_orphans").first("n")).toBe(0);
  const storage = await getStorage(ctx.env);
  expect(storage.ladder_archives.files).toBe(2);
  expect(storage.ladder_archives.bytes).toBeGreaterThan(0);
  expect(storage.total_files).toBe(2);
  expect(storage.total_bytes).toBe(storage.ladder_archives.bytes);
});

it("handles opening=63, non-ISO played_at, pipe-containing ids, concurrent archive lock, and ignore_conflicts", async () => {
  const { ctx, post, read } = await setup();
  const db = ctx.env.DB;
  const cond64 = { ...conditions, openings: 64 };
  // Pipe characters in player ids must never collide in archive keys.
  const p1 = player("a|b@n10", { engine: "a" });
  const p2 = player("c@n10", { engine: "c" });
  const p3 = player("a@n10", { engine: "a" });
  const p4 = player("b|c@n10", { engine: "b" });
  const g63 = { ...game(p1.id, p2.id, 63, 1), played_at: "1 Oct 2025 10:00:00 GMT" };
  const gPipe = { ...game(p3.id, p4.id, 63, 0), played_at: "2025-10-02T10:00:00Z" };

  expect(await (await post({ game: "xiangqi", conditions: cond64, players: [p1, p2, p3, p4], games: [g63, gPipe] })).json()).toEqual({ ok: true, added: 2 });
  // played_at normalized to ISO-8601 UTC.
  const storedAt = await db.prepare("SELECT played_at FROM ladder_games WHERE first = ?1 AND opening = 63").bind(p1.id).first<string>("played_at");
  expect(storedAt).toBe("2025-10-01T10:00:00.000Z");

  // ignore_conflicts=true skips already-stored slots with different moves instead of returning 409.
  const conflictSkip = await post({
    game: "xiangqi",
    conditions: cond64,
    ignore_conflicts: true,
    players: [],
    games: [{ ...g63, moves: [9, 8, 7] }],
  });
  expect(conflictSkip.status).toBe(200);
  expect(await conflictSkip.json()).toEqual({ ok: true, added: 0 });

  // Concurrent archive calls: holding a lock skips cleanly without dropping or overwriting games.
  const nowMs = Date.parse("2026-01-01T00:00:00Z");
  await db.prepare("INSERT INTO ladder_archive_locks (game, owner, expires_at) VALUES ('xiangqi', 'other', '2026-01-01T00:10:00.000Z')").run();
  const lockedRun = await archiveLadderGames(ctx.env, { now: nowMs });
  expect(lockedRun).toMatchObject({ archived_games: 0, skipped_locked: true });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM ladder_games").first("n")).toBe(2);

  // Once lock expires, archive writes both pipe-id games into month 2025-10 with zero collision.
  const doneRun = await archiveLadderGames(ctx.env, { now: Date.parse("2026-01-01T00:20:00Z") });
  expect(doneRun).toMatchObject({ archived_games: 2, pruned_games: 2, skipped_locked: false });
  expect(doneRun.chunks[0].month).toBe("2025-10");
  expect(doneRun.chunks[0].game_count).toBe(2);

  // Re-uploading opening=63 after pruning must NOT double-count into ladder_pairs!
  const before = await (await read()).json<any>();
  expect(await (await post({ game: "xiangqi", conditions: cond64, players: [], games: [g63] })).json()).toEqual({ ok: true, added: 0 });
  const after = await (await read()).json<any>();
  expect(after.pairs).toEqual(before.pairs);
});

it("dispatches disjoint distributed leases with valid checkpoints, BT orientation, concurrent fallback, renewal, and expiry", async () => {
  const { ctx, key, post } = await setup();
  const db = ctx.env.DB;
  const nowIso = new Date().toISOString();
  await db.batch([
    db.prepare("DROP TRIGGER grant_active_upload"),
    db.prepare("INSERT INTO training_runs (id, title, game, arm, status, created_at, updated_at) VALUES ('live','Live','xiangqi','XQ_b6c512','active',?1,?1)").bind(nowIso),
    db.prepare(`INSERT INTO uploads (id, run_id, lease_id, user_id, kind, round, size_bytes, sha256, status, created_at, grant_times, last_grant_at)
      VALUES ('live/64','live','live/64','u','actor_model',64,1,'f','committed',?1,'[]',?1),
             ('live/32','live','live/32','u','actor_model',32,1,'e','committed',?1,'[]',?1)`).bind(nowIso),
    db.prepare(`INSERT INTO eval_results (run_id, milestone, status, checkpoint_key, checkpoint_sha256, completed_at, created_at)
      VALUES ('live',64,'completed','live/64','f',?1,?1), ('live',32,'completed','live/32','e',?1,?1)`).bind(nowIso),
  ]);
  const players = [
    player("a@n10", { engine: "a" }),
    player("b@n10", { engine: "b" }),
    player("c@n10", { engine: "c" }),
    player("live:r64@e64", { engine: "live", run_id: "live", milestone: 64, search_limit: "evals 64" }),
    player("live:r32@e64", { engine: "live", run_id: "live", milestone: 32, search_limit: "evals 64" }),
    player("live:r99@e64", { engine: "live", run_id: "live", milestone: 99, search_limit: "evals 64" }),
  ];

  // Default allow_networks=false: CPU node omits allow_networks and must not receive network pairs.
  const lease1Res = await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "cpu-node-1", count: 1, max_openings: 4, players, available_engines: ["a", "b"] },
  });
  expect(lease1Res.status).toBe(200);
  const lease1 = await lease1Res.json<any>();
  expect(lease1.leases.map((l: any) => [l.first, l.second, l.opening])).toEqual([
    ["a@n10", "b@n10", 0],
    ["b@n10", "a@n10", 0],
  ]);

  // Renew Node 1's lease extends expires_at and returns renewed_ids; shorter TTL never shrinks existing expiry.
  const renewRes = await ctx.request("/api/v1/ladder-runner/lease/renew", {
    key,
    body: { node_id: "cpu-node-1", lease_ids: lease1.leases.map((l: any) => l.lease_id), lease_ttl_sec: 3600 },
  });
  expect(renewRes.status).toBe(200);
  const renewBody = await renewRes.json<any>();
  expect(renewBody).toMatchObject({ ok: true, renewed: 2 });
  expect(renewBody.renewed_ids.sort()).toEqual(lease1.leases.map((l: any) => l.lease_id).sort());
  const beforeShortExp = await db.prepare("SELECT expires_at FROM ladder_leases WHERE id = ?1").bind(lease1.leases[0].lease_id).first<string>("expires_at");
  await ctx.request("/api/v1/ladder-runner/lease/renew", {
    key,
    body: { node_id: "cpu-node-1", lease_ids: [lease1.leases[0].lease_id], lease_ttl_sec: 60 },
  });
  const afterShortExp = await db.prepare("SELECT expires_at FROM ladder_leases WHERE id = ?1").bind(lease1.leases[0].lease_id).first<string>("expires_at");
  expect(afterShortExp).toBe(beforeShortExp);

  // Node 2 gets opening=1 (disjoint from Node 1).
  const lease2 = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "cpu-node-2", count: 1, max_openings: 4, available_engines: ["a", "b"] },
  })).json<any>();
  expect(lease2.leases.map((l: any) => [l.first, l.second, l.opening])).toEqual([
    ["a@n10", "b@n10", 1],
    ["b@n10", "a@n10", 1],
  ]);

  // GPU node only receives live:r64@e64 (the single active downloadable checkpoint), NEVER retired r32 or missing r99.
  const lease3 = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "gpu-node-1", count: 2, max_openings: 4, available_engines: ["a"], allow_networks: true, evals: [64] },
  })).json<any>();
  expect(lease3.checkpoints.map((c: any) => c.milestone)).toEqual([64]);
  expect(lease3.leases.every((l: any) => l.first === "live:r64@e64" || l.second === "live:r64@e64")).toBe(true);

  // Submitting Node 1's results releases its leases and records openings_lo bit 0.
  expect(await (await post({
    game: "xiangqi",
    conditions,
    players: [],
    games: [game("a@n10", "b@n10", 0, 1), game("b@n10", "a@n10", 0, 0)],
  })).json()).toEqual({ ok: true, added: 2 });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM ladder_leases WHERE opening = 0 AND first IN ('a@n10','b@n10') AND second IN ('a@n10','b@n10')").first("n")).toBe(0);

  // Expire Node 2's lease -> next node reclaims opening=1 (not opening=0 which is done!).
  await db.prepare("UPDATE ladder_leases SET expires_at = '2020-01-01T00:00:00Z' WHERE node_id = 'cpu-node-2'").run();
  const lease4 = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "cpu-node-3", count: 1, max_openings: 4, available_engines: ["a", "b"] },
  })).json<any>();
  expect(lease4.leases.map((l: any) => [l.first, l.second, l.opening])).toEqual([
    ["a@n10", "b@n10", 1],
    ["b@n10", "a@n10", 1],
  ]);

  // Bradley-Terry Fisher gain orientation check: A-B (A wins 0/5), A-C (A wins 2/5), B-C (B wins 1/5).
  // B is strongest (beats A 5-0, loses to C 1-4 -> wait C beats B 4-1 and C beats A 3-2 -> B and C are closest/highest uncertainty? Actually A-C is 2-3 (closest to 50%) vs B-C 1-4).
  // Verify deterministic, consistent selection after results exist (no DFS orientation inversion).
  await db.prepare("DELETE FROM ladder_leases").run();
  await db.prepare("DELETE FROM ladder_games").run();
  await db.prepare("DELETE FROM ladder_pairs").run();
  const btGames = [
    // A vs B: A wins 0 of 5
    ...[0, 1, 2, 3, 4].map((o) => game("a@n10", "b@n10", o, 0)),
    // A vs C: A wins 2 of 5
    ...[0, 1].map((o) => game("a@n10", "c@n10", o, 1)),
    ...[2, 3, 4].map((o) => game("a@n10", "c@n10", o, 0)),
    // B vs C: B wins 1 of 5
    game("b@n10", "c@n10", 0, 1),
    ...[1, 2, 3, 4].map((o) => game("b@n10", "c@n10", o, 0)),
  ];
  expect(await (await post({ game: "xiangqi", conditions, players: [], games: btGames })).json()).toEqual({ ok: true, added: 15 });
  const btLease = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "bt-node", count: 1, max_openings: 10, available_engines: ["a", "b", "c"] },
  })).json<any>();
  // With A < B < C (A:0-5 vs B, 2-3 vs C; B:5-0 vs A, 1-4 vs C), B and C are both high-ranked and closest in BT strength; B-C has highest Fisher info gain.
  expect([btLease.leases[0].first, btLease.leases[0].second].sort()).toEqual(["b@n10", "c@n10"]);
});

it("supports idle_fill ladder leases, keeps dedicated_games separate, and releases unplayed leases cleanly", async () => {
  const { ctx, admin, mint } = await setup();
  const db = ctx.env.DB;
  const nowIso = new Date().toISOString();
  const key = await mint(admin.cookie);
  const bob = await ctx.signupAndLogin("bob@tengen.local", { name: "Bob" });
  await ctx.request(`/api/v1/admin/users/${bob.user.id}/approve`, {
    cookie: admin.cookie,
    body: { approval_status: "approved", can_evaluate: true },
  });
  const bobKey = await mint(bob.cookie);

  await db.batch([
    db.prepare(`INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, roles_json, capabilities_json, status, last_seen_at, created_at)
      VALUES ('dedicated-eval', ?1, 'ded', 'fp_ded', '["evaluator"]', '{"client_version":13,"external_engines":["pikafish"]}', 'online', ?2, ?2),
             ('idle-joiner', ?1, 'idlej', 'fp_idlej', '["actor","evaluator"]', '{"client_version":13,"external_engines":["pikafish"]}', 'idle', ?2, ?2)`).bind(admin.user.id, nowIso),
  ]);

  const players = [player("a@n10", { engine: "a" }), player("b@n10", { engine: "b" }), player("c@n10", { engine: "c" })];
  const badFill = await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "idle-joiner", count: 1, max_openings: 4, available_engines: ["a", "b"], idle_fill: "yes" },
  });
  expect(badFill.status).toBe(400);

  const dedRes = await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "dedicated-eval", count: 1, max_openings: 4, players, available_engines: ["a", "b"] },
  });
  expect(dedRes.status).toBe(200);
  const dedBody = await dedRes.json<any>();
  expect(dedBody.leases).toHaveLength(2);

  const idleRes = await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "idle-joiner", count: 1, max_openings: 4, available_engines: ["a", "b"], idle_fill: true },
  });
  expect(idleRes.status).toBe(200);
  const idleBody = await idleRes.json<any>();
  expect(idleBody.leases).toHaveLength(2);
  expect(idleBody.leases[0].opening).toBe(1);

  const presenceMap = await activeLadderNodes(db);
  const dedPresence = presenceMap.get(`${admin.user.id}\0dedicated-eval`)!;
  const idlePresence = presenceMap.get(`${admin.user.id}\0idle-joiner`)!;
  expect(dedPresence).toMatchObject({ active_games: 2, dedicated_games: 2 });
  expect(idlePresence).toMatchObject({ active_games: 2, dedicated_games: 0 });

  // Dashboard shows both dedicated and idle-fill ladder runners as online ladder evaluators.
  const ov = await (await ctx.request("/api/v1/dashboard/overview")).json<any>();
  const ovIdle = ov.nodes.find((n: any) => n.id === "idle-joiner");
  expect(ovIdle).toMatchObject({ status: "online", current_role: "evaluator", ladder_game: "xiangqi", ladder_active_games: 2 });

  // Cross-account release cannot touch another user's leases.
  const foreignRel = await ctx.request("/api/v1/ladder-runner/lease/release", {
    key: bobKey,
    body: { node_id: "idle-joiner" },
  });
  expect(foreignRel.status).toBe(200);
  expect(await foreignRel.json()).toEqual({ ok: true, released: 0 });

  // Release a specific lease ID, then release remaining leases for the node.
  const oneRel = await ctx.request("/api/v1/ladder-runner/lease/release", {
    key,
    body: { node_id: "idle-joiner", lease_ids: [idleBody.leases[0].lease_id] },
  });
  expect(await oneRel.json()).toEqual({ ok: true, released: 1 });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM ladder_leases WHERE node_id = 'idle-joiner'").first("n")).toBe(1);

  const allRel = await ctx.request("/api/v1/ladder-runner/lease/release", {
    key,
    body: { node_id: "idle-joiner" },
  });
  expect(await allRel.json()).toEqual({ ok: true, released: 1 });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM ladder_leases WHERE node_id = 'idle-joiner'").first("n")).toBe(0);

  // Opening 1 is immediately available for re-leasing once released.
  const reclaim = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "cpu-node-2", count: 1, max_openings: 4, available_engines: ["a", "b"] },
  })).json<any>();
  expect(reclaim.leases.map((l: any) => l.opening)).toEqual([1, 1]);
});

it("records each machine's ladder spans for the swimlane: one row per span, closed when the last lease goes", async () => {
  const { ctx, admin, mint, post } = await setup();
  const db = ctx.env.DB;
  const nowIso = new Date().toISOString();
  const key = await mint(admin.cookie);
  const bob = await ctx.signupAndLogin("bob@tengen.local", { name: "Bob" });
  await ctx.request(`/api/v1/admin/users/${bob.user.id}/approve`, { cookie: admin.cookie, body: { approval_status: "approved", can_evaluate: true } });
  const bobKey = await mint(bob.cookie);
  await db.batch([
    db.prepare(`INSERT INTO training_runs (id, title, game, arm, seed, status, current_round, created_at, updated_at)
      VALUES ('live', 'Live', 'xiangqi', 'XQ_b6c512', 17, 'active', 16, ?1, ?1)`).bind(nowIso),
    db.prepare(`INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, roles_json, capabilities_json, status, last_seen_at, created_at)
      VALUES ('l4', ?1, 'colab-l4', 'fp_l4', '["actor","evaluator"]', '{"client_version":13}', 'online', ?2, ?2),
             ('ti', ?1, '1080ti', 'fp_ti', '["evaluator"]', '{"client_version":13}', 'online', ?2, ?2)`).bind(admin.user.id, nowIso),
    // l4 评测过这条线，1080ti 没有
    db.prepare(`INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, milestone, payload_json, leased_at, heartbeat_at, expires_at, task_kind)
      VALUES ('e16', 'live', 'l4', ?1, 'evaluator', 'leased', 16, '{}', ?2, ?2, ?3, 'eval_milestone')`).bind(admin.user.id, nowIso, new Date(Date.now() + 600_000).toISOString()),
    db.prepare(`UPDATE task_leases SET status = 'failed', completed_at = ?1 WHERE id = 'e16'`).bind(nowIso),
  ]);
  const players = [player("a@n10", { engine: "a" }), player("b@n10", { engine: "b" }), player("c@n10", { engine: "c" })];
  const lease = async (node_id: string, k = key) => (await (await ctx.request("/api/v1/ladder-runner/lease", {
    key: k, body: { game: "xiangqi", node_id, count: 1, max_openings: 8, players, available_engines: ["a", "b", "c"], idle_fill: true },
  })).json<any>()).leases as { lease_id: string; first: string; second: string; opening: number }[];
  const spans = async (node: string) => (await db.prepare("SELECT started_at, ended_at FROM ladder_activity WHERE node_id = ?1 ORDER BY started_at").bind(node).all<{ started_at: string; ended_at: string | null }>()).results;
  const finish = (ls: { first: string; second: string; opening: number }[]) =>
    post({ game: "xiangqi", conditions, players, ignore_conflicts: true, games: ls.map((l) => game(l.first, l.second, l.opening, 1)) });

  // 领到两盘：开一段，起点是这一段真正开始的时刻，不早于租约的 leased_at
  const first = await lease("l4");
  expect(first).toHaveLength(2);
  const leasedAt = await db.prepare("SELECT leased_at FROM ladder_leases WHERE node_id = 'l4' LIMIT 1").first<string>("leased_at");
  const [opened] = await spans("l4");
  expect(opened.ended_at).toBeNull();
  expect(opened.started_at >= leasedAt!).toBe(true);
  const started = opened.started_at;
  // 再领一批，仍是同一段，不再写
  const more = await lease("l4");
  expect(more.length).toBeGreaterThan(0);
  expect(await spans("l4")).toHaveLength(1);

  // 没登记的节点、别人的节点编号都不记
  expect((await lease("cpu-only")).length).toBeGreaterThan(0);
  expect((await lease("ti", bobKey)).length).toBeGreaterThan(0);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM ladder_activity WHERE node_id IN ('cpu-only', 'ti')").first("n")).toBe(0);

  // 别的账号冒用 l4 的编号领单：不算进盘数，也不让这一段一直开着
  const foreign = await lease("l4", bobKey);
  expect(foreign.length).toBeGreaterThan(0);
  const live = await (await ctx.request("/api/v1/runs/live/timing")).json<any>();
  expect(live.ladder).toEqual([{ node_id: "l4", started_at: started, ended_at: null, games: first.length + more.length }]);

  // 交回一部分：手上还有，这一段不结束
  expect(await (await finish(first)).json<any>()).toMatchObject({ ok: true });
  expect((await spans("l4"))[0].ended_at).toBeNull();
  // 最后的退还：结束，退还计数不含触发器的写入；冒用的那几盘还在，也照样结束
  const released = await (await ctx.request("/api/v1/ladder-runner/lease/release", { key, body: { node_id: "l4" } })).json<any>();
  expect(released).toEqual({ ok: true, released: more.length });
  const [closed] = await spans("l4");
  expect(closed.ended_at).not.toBeNull();
  expect(closed.ended_at! >= closed.started_at).toBe(true);
  await ctx.request("/api/v1/ladder-runner/lease/release", { key: bobKey, body: { node_id: "l4" } });

  // 结束后马上又领到：记真实起止，另起一段，不续上；交回最后一盘的结果（平常的收尾路径）也会结束
  const again = await lease("l4");
  const [, second] = await spans("l4");
  expect(second).toMatchObject({ ended_at: null });
  expect(second.started_at > closed.ended_at! || second.started_at === closed.ended_at).toBe(true);
  await finish(again);
  expect((await spans("l4"))[1].ended_at).not.toBeNull();
  // 第三次领单自然开出第三段，下面都用这一段
  await lease("l4");
  const third = (await spans("l4"))[2];
  expect(third.ended_at).toBeNull();
  const current = third.started_at;

  // 资源页：进行中的一段带着手上的盘数。只有登记过的 l4 有记录；画在哪条泳道上由网页按这条线的任务决定
  const timing = await (await ctx.request("/api/v1/runs/live/timing")).json<any>();
  expect(timing.ladder).toHaveLength(3);
  expect(timing.ladder.every((s: any) => s.node_id === "l4")).toBe(true);
  expect(timing.ladder.at(-1)).toEqual({ node_id: "l4", started_at: current, ended_at: null, games: expect.any(Number) });
  expect(timing.ladder.at(-1).games).toBeGreaterThan(0);
  expect(timing.ladder.slice(0, 2).map((s: any) => s.games)).toEqual([0, 0]);

  // 租约过期但还没清理：读的时候按最后一份租约的到期时间收尾
  const expired = new Date(Date.parse(current) + 1).toISOString();
  await db.prepare("UPDATE ladder_leases SET expires_at = ?1 WHERE node_id = 'l4'").bind(expired).run();
  expect((await (await ctx.request("/api/v1/runs/live/timing")).json<any>()).ladder.at(-1)).toEqual({ node_id: "l4", started_at: current, ended_at: expired, games: 0 });
  // 清理过期租约：结束时间是到期时间，不是清理的时间；返回的是删掉的租约数
  const held = await db.prepare("SELECT COUNT(*) AS n FROM ladder_leases WHERE node_id = 'l4'").first<number>("n");
  const others = await db.prepare("SELECT COUNT(*) AS n FROM ladder_leases WHERE node_id <> 'l4' AND expires_at <= ?1").bind(new Date().toISOString()).first<number>("n");
  expect(await sweepExpiredLadderLeases(db)).toBe(held! + others!);
  expect((await spans("l4"))[2]).toEqual({ started_at: current, ended_at: expired });

  // 实际结束早于窗口的那段不返回：库里仍记作进行中、但租约早已过期（清理还没跑）
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  await db.prepare("UPDATE ladder_activity SET ended_at = ?1 WHERE node_id = 'l4' AND started_at <> ?2").bind(ago(45), current).run();
  await db.prepare("UPDATE ladder_activity SET started_at = ?1, ended_at = NULL WHERE node_id = 'l4' AND started_at = ?2").bind(ago(50), current).run();
  await db.prepare(`INSERT INTO ladder_leases (id, game, first, second, opening, node_id, user_id, leased_at, expires_at)
    VALUES ('stale', 'xiangqi', 'a@n10', 'c@n10', 7, 'l4', ?1, ?2, ?3)`).bind(admin.user.id, ago(50), ago(40)).run();
  expect((await (await ctx.request("/api/v1/runs/live/timing")).json<any>()).ladder).toEqual([]);
  await sweepExpiredLadderLeases(db);
  await lease("l4");
  expect(await spans("l4")).toHaveLength(4);

  // 定时清理只删结束超过一小时的段
  expect(await pruneLadderActivity(db, Date.now() + 2 * 3600_000)).toBe(3);
  expect(await spans("l4")).toMatchObject([{ ended_at: null }]);
});

it("keeps a ladder session when a release lands between two lease groups of one request", async () => {
  // 一次领单分几组写入，各组共用同一个 leased_at。第一组写完后另一请求把这台机器的租约全退了，
  // 原请求接着写第二组：第二组要开一段新的，不能和刚结束的那段撞上而被领单语句的 OR IGNORE 吞掉。
  const { ctx, admin, mint } = await setup();
  const db = ctx.env.DB;
  const nowIso = new Date().toISOString();
  const key = await mint(admin.cookie);
  await db.batch([
    db.prepare(`INSERT INTO training_runs (id, title, game, arm, seed, status, current_round, created_at, updated_at)
      VALUES ('live', 'Live', 'xiangqi', 'XQ_b6c512', 17, 'active', 16, ?1, ?1)`).bind(nowIso),
    db.prepare(`INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, roles_json, capabilities_json, status, last_seen_at, created_at)
      VALUES ('l4', ?1, 'colab-l4', 'fp_l4', '["actor","evaluator"]', '{"client_version":13}', 'online', ?2, ?2)`).bind(admin.user.id, nowIso),
  ]);
  const players = [player("a@n10", { engine: "a" }), player("b@n10", { engine: "b" }), player("c@n10", { engine: "c" })];
  const firstGroup = (await (await ctx.request("/api/v1/ladder-runner/lease", {
    key, body: { game: "xiangqi", node_id: "l4", count: 1, max_openings: 8, players, available_engines: ["a", "b", "c"], idle_fill: true },
  })).json<any>()).leases;
  expect(firstGroup).toHaveLength(2);
  const leasedAt = await db.prepare("SELECT leased_at FROM ladder_leases WHERE node_id = 'l4' LIMIT 1").first<string>("leased_at");
  expect(await (await ctx.request("/api/v1/ladder-runner/lease/release", { key, body: { node_id: "l4" } })).json()).toEqual({ ok: true, released: 2 });

  // 原领单请求的第二组：同一个 leased_at，和领单接口同样的 INSERT OR IGNORE
  const expires = new Date(Date.now() + 600_000).toISOString();
  for (const [id, first, second] of [["ll_g2a", "a@n10", "c@n10"], ["ll_g2b", "c@n10", "a@n10"]]) {
    await db.prepare(`INSERT OR IGNORE INTO ladder_leases (id, game, first, second, opening, node_id, user_id, leased_at, expires_at, idle_fill)
      SELECT ?1, 'xiangqi', ?2, ?3, 0, 'l4', ?4, ?5, ?6, 1`).bind(id, first, second, admin.user.id, leasedAt, expires).run();
  }
  const sessions = (await db.prepare("SELECT started_at, ended_at FROM ladder_activity WHERE node_id = 'l4' ORDER BY started_at").all<{ started_at: string; ended_at: string | null }>()).results;
  expect(sessions).toHaveLength(2);
  expect(sessions[0].ended_at).not.toBeNull();
  expect(sessions[1].ended_at).toBeNull();
  const timing = await (await ctx.request("/api/v1/runs/live/timing")).json<any>();
  expect(timing.ladder.at(-1)).toMatchObject({ node_id: "l4", ended_at: null, games: 2 });
});

it("does not penalize idle_fill ladder nodes in milestone evaluation yield planning", async () => {
  const { ctx, admin, mint } = await setup();
  const db = ctx.env.DB;
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 600_000).toISOString();
  const key = await mint(admin.cookie);
  await db.batch([
    db.prepare(`INSERT INTO training_runs (id, title, game, arm, seed, status, current_round, created_at, updated_at)
      VALUES ('live', 'Live', 'xiangqi', 'XQ_b6c512', 17, 'active', 16, ?1, ?1)`).bind(nowIso),
    db.prepare(`INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, gpu_name, roles_json, capabilities_json, status, last_seen_at, created_at)
      VALUES ('fast-idle', ?1, 'fast-idle', 'fp_fast', 'NVIDIA L4', '["actor","evaluator"]', '{"client_version":13,"external_engines":["pikafish"],"internal_eval":true,"eval_opponent_pairs":true}', 'idle', ?2, ?2),
             ('slow-ded', ?1, 'slow-ded', 'fp_slow', 'NVIDIA GeForce GTX 1080 Ti', '["evaluator"]', '{"client_version":13,"external_engines":["pikafish"],"internal_eval":true,"eval_opponent_pairs":true}', 'idle', ?2, ?2)`).bind(admin.user.id, nowIso),
    db.prepare(`INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, model_round, payload_json, leased_at, heartbeat_at, expires_at, task_kind)
      VALUES ('l16', 'live', 'fast-idle', ?1, 'learner', 'leased', 16, '{"kind":"learn_round"}', ?2, ?2, ?3, 'learn_round')`).bind(admin.user.id, nowIso, expIso),
    db.prepare(`INSERT INTO uploads (id, lease_id, run_id, user_id, kind, round, sha256, size_bytes, status, created_at, grant_times, last_grant_at)
      VALUES ('live/16', 'l16', 'live', ?1, 'actor_model', 16, 'abc', 100, 'committed', ?2, '[]', ?2)`).bind(admin.user.id, nowIso),
    db.prepare(`UPDATE task_leases SET status = 'completed', completed_at = ?1 WHERE id = 'l16'`).bind(nowIso),
    db.prepare(`INSERT INTO eval_results (run_id, milestone, status, checkpoint_key, checkpoint_sha256, created_at)
      VALUES ('live', 16, 'pending', 'live/16', 'abc', ?1)`).bind(nowIso),
    db.prepare("INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at) VALUES ('a@n10','xiangqi','a','a','1','nodes 10',NULL,NULL,'{}',?1),('b@n10','xiangqi','b','b','1','nodes 10',NULL,NULL,'{}',?1)").bind(nowIso),
  ]);

  // fast-idle holds an idle_fill=1 ladder lease; slow-ded holds a dedicated idle_fill=0 ladder lease.
  await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "fast-idle", count: 1, max_openings: 4, available_engines: ["a", "b"], idle_fill: true },
  });
  await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "slow-ded", count: 1, max_openings: 4, available_engines: ["a", "b"], idle_fill: false },
  });

  // Since fast-idle is only opportunistic idle-fill (dedicated_games = 0) and not busy on an actor shard,
  // its eval cost is 0, whereas slow-ded pays full dedicated ladder opportunity cost, so fast-idle gets the milestone!
  const lease = await (await ctx.request("/api/v1/tasks/lease", {
    key,
    body: { node_id: "fast-idle", roles: ["actor", "evaluator"], games: ["xiangqi"], driver: "pytorch" },
  })).json<any>();
  expect(lease.lease?.payload?.kind).toBe("eval_milestone");
});

it("respects quarantined node status and admin_roles_json during ladder leasing", async () => {
  const { ctx, admin, mint } = await setup();
  const db = ctx.env.DB;
  const nowIso = new Date().toISOString();
  const key = await mint(admin.cookie);
  await db.batch([
    db.prepare(`INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, gpu_name, roles_json, admin_roles_json, capabilities_json, status, last_seen_at, created_at)
      VALUES ('q-node', ?1, 'q-node', 'fp_q', 'NVIDIA L4', '["actor","evaluator"]', NULL, '{}', 'quarantined', ?2, ?2),
             ('actor-only-admin', ?1, 'actor-only-admin', 'fp_a', 'NVIDIA L4', '["actor","evaluator"]', '["actor"]', '{}', 'idle', ?2, ?2)`).bind(admin.user.id, nowIso),
    db.prepare("INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at) VALUES ('a@n20','xiangqi','a','a','1','nodes 10',NULL,NULL,'{}',?1),('b@n20','xiangqi','b','b','1','nodes 10',NULL,NULL,'{}',?1)").bind(nowIso),
  ]);

  // Quarantined nodes receive no ladder leases regardless of idle_fill.
  for (const idle_fill of [false, true]) {
    const res = await (await ctx.request("/api/v1/ladder-runner/lease", {
      key,
      body: { game: "xiangqi", node_id: "q-node", count: 1, max_openings: 4, available_engines: ["a", "b"], idle_fill },
    })).json<any>();
    expect(res.leases).toEqual([]);
  }

  // Nodes whose admin_roles_json excludes 'evaluator' get no idle-fill leases, while explicit dedicated ladder still works.
  const idleBlocked = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "actor-only-admin", count: 1, max_openings: 4, available_engines: ["a", "b"], idle_fill: true },
  })).json<any>();
  expect(idleBlocked.leases).toEqual([]);

  const explicitOk = await (await ctx.request("/api/v1/ladder-runner/lease", {
    key,
    body: { game: "xiangqi", node_id: "actor-only-admin", count: 1, max_openings: 4, available_engines: ["a", "b"], idle_fill: false },
  })).json<any>();
  expect(explicitOk.leases.length).toBe(2);
});
