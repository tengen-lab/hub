import { expect, it } from "vitest";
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
