import { expect, it } from "vitest";
import { MAX_ACTIVE_LEASES_PER_USER } from "../src/uploads";
import { learnRound, setup } from "./training";

it("leases the last account slot atomically, heartbeats and recovers slots at the full limit", async () => {
  const limit = MAX_ACTIVE_LEASES_PER_USER;
  const { ctx, run, actor, learner, admin } = await setup();
  const db = ctx.env.DB;
  await learnRound(ctx, learner);
  const other = await ctx.request("/api/v1/admin/runs", { cookie: admin.cookie, body: { game: "go9", arm: "mini" } });
  const historyRun = ((await other.json()) as any).run.id;
  const now = new Date().toISOString(), expires = new Date(Date.now() + 600_000).toISOString();
  await db.batch([
    db.prepare(
      `WITH RECURSIVE slots(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM slots WHERE i < ?1)
       INSERT INTO worker_nodes (id, user_id, node_name, machine_fingerprint, roles_json, capabilities_json, status, last_seen_at, created_at)
       SELECT 'box_'||i, ?2, 'box_'||i, 'fp_'||i, '["actor"]', '{"client_version":3}', 'online', ?3, ?3 FROM slots`,
    ).bind(limit - 1, admin.user.id, now),
    db.prepare(
      `INSERT INTO task_leases (id, run_id, node_id, user_id, role, status, model_round, payload_json, leased_at, heartbeat_at, expires_at)
       SELECT 'job_'||id, ?1, id, user_id, 'actor', 'leased', 1, '{"kind":"self_play_batch"}', ?2, ?2, ?3
       FROM worker_nodes WHERE machine_fingerprint LIKE 'fp_%'`,
    ).bind(historyRun, now, expires),
  ]);
  const take = async () => (await (await ctx.request("/api/v1/tasks/lease", { key: actor.key,
    body: { node_id: actor.nodeId, roles: ["actor"], games: [], run_id: run.id } })).json()) as any;
  const start = Date.now();
  const pair = await Promise.all([take(), take()]);
  expect(pair.filter((r) => r.lease)).toHaveLength(1);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM task_leases WHERE user_id=? AND status='leased'").bind(admin.user.id).first("n")).toBe(limit);
  expect(await take()).toMatchObject({ lease: null, reason: "too_many_active_leases" });
  const beforeHeartbeat = Date.now();
  const renewed = await ctx.request("/api/v1/tasks/job_box_1/heartbeat", { key: actor.key,
    body: { node_id: "box_1", evals_done: 77, games_done: 4, sps: 123 } });
  expect(await renewed.json()).toMatchObject({ ok: true, cancel: false });
  expect(await db.prepare("SELECT last_evals_done FROM task_leases WHERE id='job_box_1'").first("last_evals_done")).toBe(77);
  await db.prepare("UPDATE task_leases SET expires_at='2000-01-01T00:00:00.000Z' WHERE id='job_box_2'").run();
  const beforeOverview = Date.now();
  const ov = await (await ctx.request("/api/v1/dashboard/overview")).json() as any;
  expect(ov.nodes).toHaveLength(limit + 1);
  expect(ov.summary.online_nodes).toBe(limit + 1);
  expect(await db.prepare("SELECT status FROM task_leases WHERE id='job_box_2'").first("status")).toBe("leased"); // public reads never write
  expect((await take()).lease).toBeTruthy();
  expect(await db.prepare("SELECT status FROM task_leases WHERE id='job_box_2'").first("status")).toBe("expired");
  console.log(`capacity=${limit} nodes=${ov.nodes.length} concurrent claims + cap check=${beforeHeartbeat - start}ms heartbeat + fixture expiry=${beforeOverview - beforeHeartbeat}ms overview + re-lease=${Date.now() - beforeOverview}ms`);
});
