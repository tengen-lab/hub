import { expect, it } from "vitest";
import { createTestEnv } from "./helpers";

it("keeps lifetime totals when a run is archived and removes its public entries", async () => {
  const ctx = createTestEnv();
  const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
  const db = ctx.env.DB;
  await db.batch([
    db.prepare(`INSERT INTO training_runs (id, title, game, arm, status, total_evals, total_games, created_at, updated_at)
      VALUES ('current','Current','xiangqi','XQ_b6c512','active',80,2,'2026-10-02','2026-10-02'),
             ('old','Old','xiangqi','XQ_b6c512','active',900,9,'2026-10-01','2026-10-01')`),
    db.prepare(`INSERT INTO eval_results (run_id, milestone, status, games_played, sample_games_json, completed_at, created_at)
      VALUES ('current',640,'completed',1,'[{"game_id":"current-game"}]','2026-10-02','2026-10-02'),
             ('old',624,'completed',1,'[{"game_id":"old-game"}]','2026-10-03','2026-10-03')`),
    db.prepare(`INSERT INTO run_notices (run_id, kind, body, author_user_id, occurred_at, created_at)
      VALUES ('current','restart','Manual note',?1,'2026-10-02','2026-10-02'),
             ('old','note','Archived note',?1,'2026-10-03','2026-10-03'),
             ('current','opening_book','New openings',NULL,'2026-10-04','2026-10-04')`).bind(admin.user.id),
    db.prepare(`WITH RECURSIVE sequence(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM sequence WHERE i<15)
      INSERT INTO run_notices (run_id, kind, body, occurred_at, created_at)
      SELECT 'current','restart','Automatic restart','2026-10-05','2026-10-05' FROM sequence`),
  ]);

  const fetchOverview = async () => (await ctx.request("/api/v1/dashboard/overview")).json<any>();
  const before = await fetchOverview();
  expect(before.latest_sample.run_id).toBe("old");
  expect(before.runs.map((r: { id: string }) => r.id)).toHaveLength(2);
  expect(before.notices.map((n: { body: string }) => n.body)).toEqual(["New openings", "Archived note", "Manual note"]);
  const archive = await ctx.request("/api/v1/admin/runs/old", {
    method: "PATCH", cookie: admin.cookie, body: { status: "archived" },
  });
  expect(archive.status).toBe(200);

  const overview = await fetchOverview();
  expect(overview.runs.map((r: { id: string }) => r.id)).toEqual(["current"]);
  const lifetime = { total_runs: 2, total_evals: 980, total_games: 11, streaming_since: "2026-10-01" };
  expect(before.summary).toMatchObject({ ...lifetime, active_runs: 2 });
  expect(overview.summary).toMatchObject({ ...lifetime, active_runs: 1 });
  expect(overview.latest_sample).toMatchObject({ run_id: "current", record: { game_id: "current-game" } });
  expect(overview.notices.map((n: { body: string }) => n.body)).toEqual(["New openings", "Manual note"]);

  const archived = await (await ctx.request("/api/v1/runs/old")).json<any>();
  expect(archived.run.status).toBe("archived");
  expect(archived.evals[0]).not.toHaveProperty("sample_games_json");
  const games = await (await ctx.request("/api/v1/runs/old/games")).json<any>();
  expect(games.rounds).toEqual([{ milestone: 624, completed_at: "2026-10-03", games: [{ game_id: "old-game" }] }]);
  expect(archived.notices[0].body).toBe("Archived note");
  const current = await (await ctx.request("/api/v1/runs/current")).json<any>();
  expect(current.notices[0].body).toBe("Automatic restart");
});

it("leaves the Pikafish tier that does not search out of public results and games", async () => {
  const ctx = createTestEnv();
  const row = (budget: number) => ({ anchor: "Pikafish", kind: "external", our_budget: 64, anchor_budget: budget, rule: null, games: 40, wins: 20, draws: 0, losses: 20, score: 0.5 });
  const game = (nodes: number) => ({ game_id: `n${nodes}`, opponent: `Pikafish (nodes=${nodes})`, moves: [1] });
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(`INSERT INTO training_runs (id, title, game, arm, created_at, updated_at) VALUES ('r','R','xiangqi','XQ_b6c512','2026-12-04','2026-12-04')`),
    ...[[16, [1, 10]], [32, [1]]].map(([milestone, nodes]) => ctx.env.DB.prepare(
      `INSERT INTO eval_results (run_id, milestone, status, games_played, matches_json, sample_games_json, completed_at, created_at)
       VALUES ('r',?1,'completed',40,?2,?3,?4,?4)`).bind(milestone, JSON.stringify((nodes as number[]).map(row)), JSON.stringify((nodes as number[]).map(game)), `2026-12-04T0${Number(milestone) / 16}`)),
  ]);
  const overview = await (await ctx.request("/api/v1/dashboard/overview")).json<any>();
  expect(overview.runs[0].ratings.map((e: any) => e.matches.map((m: any) => m.anchor_budget))).toEqual([[10], []]);
  expect(overview.latest_sample).toMatchObject({ milestone: 16, record: { game_id: "n10" } });
  const detail = await (await ctx.request("/api/v1/runs/r")).json<any>();
  expect(detail.evals.every((e: any) => !("sample_games_json" in e))).toBe(true);
  // 评测汇总、原始战绩、内部编号只在管理接口里
  for (const k of ["summary_json", "matches_json", "user_id", "node_id", "report_key"]) expect(detail.evals.some((e: any) => k in e)).toBe(false);
  expect(detail.evals.map((e: any) => e.matches.length)).toEqual([1, 0]);
  const games = await (await ctx.request("/api/v1/runs/r/games")).json<any>();
  expect(games.rounds.map((e: any) => [e.milestone, e.games.map((g: any) => g.game_id)])).toEqual([[32, []], [16, ["n10"]]]);
  expect(games.next).toBeNull();
  const one = await (await ctx.request("/api/v1/runs/r/games/16")).json<any>();
  expect(one.rounds.map((e: any) => e.games.map((g: any) => g.game_id))).toEqual([["n10"]]);
  expect((await (await ctx.request("/api/v1/runs/r/games/48")).json<any>()).rounds).toEqual([]);
  expect((await ctx.request("/api/v1/runs/nope/games")).status).toBe(404);
  expect((await ctx.request("/api/v1/runs/nope/games/16")).status).toBe(404);
});

it("pages a run's sample games from newest to oldest, eight rounds at a time", async () => {
  const ctx = createTestEnv();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(`INSERT INTO training_runs (id, title, game, arm, created_at, updated_at) VALUES ('p','P','xiangqi','XQ','2026-12-04','2026-12-04')`),
    ...Array.from({ length: 10 }, (_, i) => ctx.env.DB.prepare(
      `INSERT INTO eval_results (run_id, milestone, status, games_played, sample_games_json, completed_at, created_at)
       VALUES ('p',?1,'completed',2,?2,'2026-12-04','2026-12-04')`).bind((i + 1) * 16, JSON.stringify([{ game_id: `g${i + 1}`, opponent: "X", moves: [1] }]))),
    ctx.env.DB.prepare(`INSERT INTO eval_results (run_id, milestone, status, games_played, created_at) VALUES ('p',176,'running',0,'2026-12-04')`),
  ]);
  const first = await (await ctx.request("/api/v1/runs/p/games")).json<any>();
  expect(first.rounds.map((r: any) => r.milestone)).toEqual([160, 144, 128, 112, 96, 80, 64, 48]);
  expect(first.next).toBe(48);
  const second = await (await ctx.request(`/api/v1/runs/p/games/before/${first.next}`)).json<any>();
  expect(second.rounds.map((r: any) => r.milestone)).toEqual([32, 16]);
  expect(second.next).toBeNull();
  expect((await ctx.request("/api/v1/runs/p/games/before/x")).status).toBe(400);});

it("gives admins the full evaluation records the public archive leaves out", async () => {
  const ctx = createTestEnv();
  const admin = await ctx.signupAndLogin("admin@tengen.local");
  const summary = { wins: 3, internal_rows: [{ games: 2 }] };
  const matches = [{ anchor: "Pikafish", kind: "external", our_budget: 64, anchor_budget: 100, rule: null, games: 4, wins: 3, draws: 0, losses: 1, score: 0.75 }];
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(`INSERT INTO training_runs (id, title, game, arm, created_at, updated_at) VALUES ('a','A','xiangqi','XQ','2026-12-04','2026-12-04')`),
    ...Array.from({ length: 21 }, (_, i) => ctx.env.DB.prepare(
      `INSERT INTO eval_results (run_id, milestone, status, games_played, summary_json, matches_json, sample_games_json, completed_at, created_at)
       VALUES ('a',?1,'completed',4,?2,?3,'[{"game_id":"x"}]','2026-12-04','2026-12-04')`).bind(i + 1, JSON.stringify(summary), JSON.stringify(matches))),
  ]);
  const base = "/api/v1/admin/runs/a/evaluations";
  expect([401, 403]).toContain((await ctx.request(base)).status);
  const page = await (await ctx.request(base, { cookie: admin.cookie })).json<any>();
  expect(page.evaluations).toHaveLength(20);
  expect(page.next_from).toBe(21);
  expect(page.evaluations[0]).toMatchObject({ milestone: 1, summary, matches });
  expect("sample_games_json" in page.evaluations[0]).toBe(false);
  const rest = await (await ctx.request(`${base}?from=${page.next_from}`, { cookie: admin.cookie })).json<any>();
  expect(rest.evaluations.map((e: any) => e.milestone)).toEqual([21]);
  expect(rest.next_from).toBeNull();
  expect((await ctx.request("/api/v1/admin/runs/nope/evaluations", { cookie: admin.cookie })).status).toBe(404);
  expect((await ctx.request(`${base}?from=-1`, { cookie: admin.cookie })).status).toBe(400);
});

it("stamps every API response with the running build so open pages can tell they are stale", async () => {
  const ctx = createTestEnv();
  for (const path of ["/api/v1/dashboard/overview", "/api/v1/auth-meta", "/api/v1/runs/nope"]) {
    expect((await ctx.request(path)).headers.get("x-hub-build")).toBe("0");
  }
});

it("sums measured self-play rates only for online actors on the run they are playing", async () => {
  const ctx = createTestEnv();
  const admin = await ctx.signupAndLogin("admin@tengen.local");
  const db = ctx.env.DB;
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 60_000).toISOString();
  const old = "2020-01-01T00:00:00.000Z";
  await db.prepare(`INSERT INTO training_runs (id, title, game, arm, created_at, updated_at)
    VALUES ('first','First','xiangqi','XQ_b6c512',?1,?1),('second','Second','xiangqi','XQ_b6c512',?1,?1)`).bind(now).run();
  for (const [id, role, seen] of [
    ["a", "actor", now], ["b", "actor", now], ["new", "actor", now],
    ["learner", "learner", now], ["judge", "evaluator", now], ["offline", "actor", old], ["idle", null, now],
  ] as const) {
    const lease = role ? `job-${id}` : null;
    await db.prepare(`INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, roles_json, capabilities_json,
      last_seen_at, created_at, last_sps, current_lease_id)
      VALUES (?1,?2,?1,?1,'[]','{}',?3,?3,9999,?4)`).bind(id, admin.user.id, seen, lease).run();
    if (lease) {
      await db.prepare(`INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, payload_json,
        leased_at, heartbeat_at, expires_at, last_sps)
        VALUES (?1,?2,?3,?4,?5,'leased','{}',?6,?6,?7,427)`)
        .bind(lease, id === "b" ? "second" : "first", id, admin.user.id, role, seen, expires).run();
    }
  }
  await db.prepare(`INSERT INTO node_run_speeds (run_id, node_id, actor_evals, actor_seconds, learner_seconds)
    VALUES ('first','a',60000,10,NULL),('second','b',50000,5,NULL),('second','new',90000,3,NULL),
           ('first','learner',90000,3,61.2),('first','judge',90000,3,NULL),
           ('first','offline',90000,3,NULL),('first','idle',90000,3,NULL)`).run();
  const { summary, nodes } = await (await ctx.request("/api/v1/dashboard/overview")).json<any>();
  expect(summary.live_sps).toBe(16000);
  expect(Object.fromEntries(nodes.map((n: { id: string; actor_sps: number | null }) => [n.id, n.actor_sps])))
    .toEqual({ a: 6000, b: 10000, new: null, learner: null, judge: null, offline: null, idle: null });
  expect(nodes.find((n: { id: string }) => n.id === "learner").learner_round_seconds).toBe(61.2);
});

it("shows nodes holding active public ladder leases as online without mutating worker_nodes", async () => {
  const ctx = createTestEnv();
  const admin = await ctx.signupAndLogin("admin@tengen.local");
  const other = await ctx.signupAndLogin("other@tengen.local");
  const db = ctx.env.DB;
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 600_000).toISOString();
  const expired = new Date(Date.now() - 60_000).toISOString();
  const old = "2020-01-01T00:00:00.000Z";

  await db.batch([
    db.prepare(`INSERT INTO training_runs (id, title, game, arm, created_at, updated_at)
      VALUES ('run1','Xiangqi','xiangqi','XQ_b6c512',?1,?1)`).bind(now),
    db.prepare(`INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, roles_json, capabilities_json,
      status, last_seen_at, created_at, current_lease_id)
      VALUES ('n-ladder',?1,'1080ti','fp-1','["evaluator"]','{}','online',?2,?2,NULL),
             ('n-both',?1,'pve-dl-2080ti','fp-2','["actor","evaluator"]','{}','online',?3,?3,'lease-actor'),
             ('n-expired',?1,'old-eval','fp-3','["evaluator"]','{}','online',?2,?2,NULL),
             ('n-quarantined',?1,'bad-eval','fp-4','["evaluator"]','{}','quarantined',?2,?2,NULL),
             ('n-spoofed',?1,'other-eval','fp-5','["evaluator"]','{}','online',?2,?2,NULL)`)
      .bind(admin.user.id, old, now),
    db.prepare(`INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, payload_json, leased_at, heartbeat_at, expires_at, last_sps)
      VALUES ('lease-actor','run1','n-both',?1,'actor','leased','{}',?2,?2,?3,3500)`)
      .bind(admin.user.id, now, future),
    db.prepare(`INSERT INTO node_run_speeds (run_id, node_id, actor_evals, actor_seconds, learner_seconds)
      VALUES ('run1','n-both',36000,10,NULL)`),
    db.prepare(`INSERT INTO ladder_leases (id, game, first, second, opening, node_id, user_id, leased_at, expires_at)
      VALUES ('ll-1','xiangqi','p1','p2',0,'n-ladder',?1,?2,?3),
             ('ll-2','xiangqi','p1','p2',1,'n-ladder',?1,?2,?3),
             ('ll-3','xiangqi','p1','p2',2,'n-both',?1,?2,?3),
             ('ll-4','xiangqi','p1','p2',3,'n-expired',?1,?2,?4),
             ('ll-5','xiangqi','p1','p2',4,'n-quarantined',?1,?2,?3),
             ('ll-6','xiangqi','p1','p2',5,'n-spoofed',?5,?2,?3)`)
      .bind(admin.user.id, now, future, expired, other.user.id),
  ]);

  const overview = await (await ctx.request("/api/v1/dashboard/overview")).json<any>();
  expect(overview.summary.online_nodes).toBe(2);
  expect(overview.summary.live_sps).toBe(3600);
  expect(overview.leaderboard.find((u: any) => u.user_id === admin.user.id).active_nodes).toBe(2);
  const byId = Object.fromEntries(overview.nodes.map((n: any) => [n.id, n]));
  expect(byId["n-ladder"]).toMatchObject({
    status: "online",
    current_role: "evaluator",
    current_run_id: null,
    ladder_game: "xiangqi",
    ladder_active_games: 2,
    last_seen_at: now,
  });
  expect(byId["n-both"]).toMatchObject({
    status: "online",
    current_role: "actor",
    current_run_id: "run1",
    actor_sps: 3600,
    ladder_game: "xiangqi",
    ladder_active_games: 1,
  });
  expect(byId["n-expired"]).toMatchObject({ status: "offline", ladder_game: null, ladder_active_games: 0 });
  expect(byId["n-quarantined"]).toMatchObject({ status: "quarantined", ladder_game: null, ladder_active_games: 0 });
  expect(byId["n-spoofed"]).toMatchObject({ status: "offline", ladder_game: null, ladder_active_games: 0 });
  // Online ladder node is sorted ahead of offline nodes.
  expect(overview.nodes.slice(0, 2).map((n: any) => n.id).sort()).toEqual(["n-both", "n-ladder"]);

  // Admin state and /api/v1/me reflect the same active ladder status.
  const adminState = await (await ctx.request("/api/v1/admin/state", { cookie: admin.cookie })).json<any>();
  expect(adminState.nodes.find((n: any) => n.id === "n-ladder")).toMatchObject({
    status: "online",
    current_role: "evaluator",
    ladder_game: "xiangqi",
    ladder_active_games: 2,
  });
  const me = await (await ctx.request("/api/v1/me", { cookie: admin.cookie })).json<any>();
  expect(me.nodes.find((n: any) => n.id === "n-ladder")).toMatchObject({
    status: "online",
    current_role: "evaluator",
    ladder_game: "xiangqi",
    ladder_active_games: 2,
  });

  // worker_nodes itself was never mutated (scheduler isolation).
  const rawRow = await db.prepare("SELECT last_seen_at, current_role FROM worker_nodes WHERE id = 'n-ladder'").first<{ last_seen_at: string; current_role: string | null }>();
  expect(rawRow).toEqual({ last_seen_at: old, current_role: null });
});

it("returns every task that finished inside the swimlane window, however many, and none older", async () => {
  const ctx = createTestEnv();
  const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
  const db = ctx.env.DB;
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  await db.batch([
    db.prepare(`INSERT INTO training_runs (id, title, game, arm, status, created_at, updated_at) VALUES ('busy','Busy','xiangqi','XQ_b6c512','active',?1,?1)`).bind(iso(now)),
    db.prepare(`WITH RECURSIVE q(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM q WHERE i<5)
      INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, roles_json, capabilities_json, status, last_seen_at, created_at)
      SELECT 'w'||i, ?1, 'w'||i, 'fp'||i, '["actor"]', '{}', 'online', ?2, ?2 FROM q`).bind(admin.user.id, iso(now)),
    // 250 个窗口内结束的任务（超过原来的 200 个上限），外加 1 个窗口外的
    db.prepare(`WITH RECURSIVE q(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM q WHERE i<251)
      INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, model_round, payload_json, leased_at, heartbeat_at, expires_at)
      SELECT 't'||i, 'busy', 'w'||(1+i%5), ?1, 'actor', 'leased', 1, '{}', ?2, ?2, ?3 FROM q`).bind(admin.user.id, iso(now - 40 * 60_000), iso(now + 600_000)),
    db.prepare(`UPDATE task_leases SET status='completed', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', ?1, '+' || (CAST(substr(id, 2) AS INTEGER) * 5) || ' seconds')
      WHERE run_id = 'busy' AND id <> 't251'`).bind(iso(now - 25 * 60_000)),
    db.prepare(`UPDATE task_leases SET status='completed', completed_at = ?1 WHERE id = 't251'`).bind(iso(now - 35 * 60_000)),
  ]);
  const detail = await (await ctx.request("/api/v1/runs/busy")).json<any>();
  expect(detail.recent_tasks).toHaveLength(250);
  expect(detail.recent_tasks.some((t: any) => t.id === "t251")).toBe(false);
});
