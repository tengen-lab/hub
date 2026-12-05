import { expect, it, vi } from "vitest";
import worker from "../src/index";
import { reconcileStorage } from "../src/storage-admin";
import { sweepArtifacts } from "../src/uploads";
import { setup, learnRound, playShard } from "./training";
const day = 86400_000;
async function fixture() {
  const s = await setup({ milestone_interval: 2, max_model_lag_rounds: 1 });
  const { ctx, run, learner, actor, admin } = s;
  await learnRound(ctx, learner);
  for (let i = 2; i <= 4; i++) {
    await playShard(ctx, actor);
    await learnRound(ctx, learner);
  }
  const get = async () =>
    (await (
      await ctx.request("/api/v1/admin/storage", { cookie: admin.cookie })
    ).json()) as any;
  const cleanup = async (
    file_ids: string[],
    dry_run: boolean,
    allow_unrecoverable = false,
    allow_unregistered = false,
  ) =>
    (await (
      await ctx.request("/api/v1/admin/storage/cleanup", {
        cookie: admin.cookie,
        body: { file_ids, dry_run, allow_unrecoverable, allow_unregistered },
      })
    ).json()) as any;
  const patch = (status: string) =>
    ctx.request(`/api/v1/admin/runs/${run.id}`, {
      method: "PATCH",
      cookie: admin.cookie,
      body: { status },
    });
  return { ...s, get, cleanup, patch };
}

it("owns storage totals per kind and requires admin access to preview or delete", async () => {
  const { ctx, run, get, learner, admin, cleanup } = await fixture();
  const d = await get(),
    files = (await ctx.env.ARTIFACT_BUCKET.list()).objects;
  expect(d.total_bytes).toBe(files.reduce((s, f) => s + f.size, 0));
  expect(d.total_files).toBe(files.length);
  expect(d.runs[0].kinds.find((k: any) => k.kind === "actor_model").files).toBe(
    4,
  );
  expect(d.runs[0].kinds.find((k: any) => k.kind === "resume").files).toBe(3);
  expect(d.monthly_usd).toBe(0);
  const denied = await ctx.request("/api/v1/admin/storage", {
    key: learner.key,
  });
  expect(denied.status).toBe(403);
  expect(
    (
      await ctx.request("/api/v1/admin/storage/cleanup", {
        key: learner.key,
        body: { file_ids: ["x"], dry_run: true },
      })
    ).status,
  ).toBe(403);
  for (const bad of [
    { file_ids: [], dry_run: true },
    { file_ids: ["x"] },
    { file_ids: ["x"], dry_run: false, allow_unregistered: "yes" },
    { file_ids: Array(501).fill("x"), dry_run: false },
  ]) {
    expect(
      (
        await ctx.request("/api/v1/admin/storage/cleanup", {
          cookie: admin.cookie,
          body: bad,
        })
      ).status,
    ).toBe(400);
  }
  const rows = d.runs[0].files as any[],
    latest = rows.filter((f) => f.round === 4);
  expect(latest).toHaveLength(2);
  const refused = await cleanup(
    latest.map((f) => f.id),
    false,
    true,
  );
  expect(refused.count).toBe(0);
  expect(refused.rejected).toHaveLength(2);
  const pending = rows.find((f) => f.kind === "actor_model" && f.round === 2);
  expect(pending.protection).toBe("pending_evaluation");
  const free = rows.find((f) => f.kind === "actor_model" && f.round === 1);
  const preview = await cleanup([free.id, pending.id], true);
  expect(preview).toMatchObject({
    count: 1,
    bytes: free.size_bytes,
    file_ids: [free.id],
    rejected: [{ id: pending.id, reason: "pending_evaluation" }],
  });
  expect(await ctx.env.ARTIFACT_BUCKET.head(free.id)).toBeTruthy();
  const deleted = await cleanup([free.id, pending.id], false);
  expect(deleted.count).toBe(1);
  expect(await ctx.env.ARTIFACT_BUCKET.head(free.id)).toBeNull();
  expect((await get()).total_files).toBe(d.total_files - 1);
  expect(
    await ctx.env.DB.prepare(
      "SELECT detail_json FROM audit_log WHERE action='admin.storage.cleanup' ORDER BY id DESC LIMIT 1",
    ).first<string>("detail_json"),
  ).toContain(free.id);
  expect(
    (await ctx.request("/api/v1/admin/state", { cookie: admin.cookie })).status,
  ).toBe(200);
  expect(run.id).toBe(d.runs[0].id);
});

it.each(["resume", "actor_model"])(
  "requires separate confirmation for the archive's recovery %s, allowing the other files through",
  async (kind) => {
    const { ctx, get, cleanup, patch } = await fixture();
    await patch("archived");
    const r = (await get()).runs[0];
    const critical = r.files.find((x: any) => x.kind === kind && x.round === 4),
      older = r.files.find((x: any) => x.kind === "resume" && x.round === 1);
    const ids = [critical.id, older.id];
    const preview = await cleanup(ids, true);
    expect(preview).toMatchObject({
      count: 2,
      makes_unrecoverable: true,
      unrecoverable_files: [{ id: critical.id, run_id: r.id }],
    });
    const partial = await cleanup(ids, false);
    expect(partial).toMatchObject({
      count: 1,
      file_ids: [older.id],
      rejected: [{ id: critical.id, reason: "confirmation_required" }],
    });
    expect((await get()).runs[0].restore_blocked).toBe(0);
    expect((await patch("active")).status).toBe(200);
    await patch("archived");
    expect((await cleanup([critical.id], false, true)).count).toBe(1);
    expect(await ctx.env.ARTIFACT_BUCKET.head(critical.id)).toBeNull();
    const err = await patch("active");
    expect(err.status).toBe(409);
    expect(await err.json()).toEqual({ error: "archived_run_unrecoverable" });
    expect((await get()).runs[0].restore_blocked).toBe(1);
  },
);

it("serializes restoring an archive with deletion of its recovery checkpoint after an earlier preview", async () => {
  const { ctx, get, cleanup, patch } = await fixture();
  await patch("archived");
  const r = (await get()).runs[0],
    id = r.files.find((x: any) => x.kind === "resume" && x.round === 4).id;
  expect((await cleanup([id], true)).count).toBe(1);
  const [restore, del] = await Promise.all([
    patch("active"),
    cleanup([id], false, true),
  ]);
  expect(Number(restore.ok) + del.count).toBe(1);
  expect(Boolean(await ctx.env.ARTIFACT_BUCKET.head(id))).toBe(restore.ok);
  const final = (await get()).runs[0];
  expect([final.status, final.restore_blocked]).toEqual(
    restore.ok ? ["active", 0] : ["archived", 1],
  );
});

it("reconciles observed sizes and orphan ages, and clears stale inventory after external removal", async () => {
  const { ctx, get, cleanup } = await fixture();
  const t = Date.now() + 100;
  await ctx.env.ARTIFACT_BUCKET.put("extra", "orphan");
  const before = await get();
  await reconcileStorage(ctx.env, t, true);
  const first = await get();
  expect(first.inventory).toMatchObject({ orphan_files: 1, orphan_bytes: 6 });
  expect(first.total_bytes).toBe(before.total_bytes + 6);
  expect((await cleanup(["@orphan/extra"], false)).rejected[0].reason).toBe(
    "orphan_too_new",
  );
  await ctx.env.ARTIFACT_BUCKET.put("extra", "resized");
  await reconcileStorage(ctx.env, t + day, true);
  expect((await get()).inventory.orphan_bytes).toBe(7);
  await sweepArtifacts(ctx.env, t + 2 * day);
  expect(await ctx.env.ARTIFACT_BUCKET.head("extra")).toBeTruthy();
  const clock = vi.spyOn(Date, "now").mockReturnValue(t + 2 * day);
  try {
    const ids = ["@orphan/extra"];
    expect(await cleanup(ids, true)).toMatchObject({ count: 1, bytes: 7, unregistered_files: ids });
    expect(await cleanup(ids, false, true)).toMatchObject({ count: 0, rejected: [{ id: ids[0], reason: "unregistered_confirmation_required" }] });
    expect(await ctx.env.ARTIFACT_BUCKET.head("extra")).toBeTruthy();
    expect(await cleanup(ids, false, false, true)).toMatchObject({ count: 1, file_ids: ids });
    expect(await ctx.env.ARTIFACT_BUCKET.head("extra")).toBeNull();
  } finally {
    clock.mockRestore();
  }
  expect((await get()).inventory.orphan_files).toBe(0);
  const live = first.runs[0].files.find((f: any) => f.kind === "resume");
  await ctx.env.ARTIFACT_BUCKET.delete(live.id);
  await reconcileStorage(ctx.env, t + 3 * day, true);
  expect(
    (await get()).runs[0].files.find((f: any) => f.id === live.id).stored_bytes,
  ).toBeNull();
});

it("rechecks a new shard reference after preview and keeps the file on the scheduled path too", async () => {
  const { ctx, actor, get, cleanup } = await fixture();
  const { id } = (await get()).runs[0].files.find(
    (f: any) => f.kind === "actor_model" && f.round === 1,
  );
  expect((await cleanup([id], true)).count).toBe(1);
  const { lease, complete } = await import("./training");
  const { upload } = await import("./helpers");
  const l = (await lease(ctx, actor, "actor"))!;
  await upload(ctx, actor, l.lease_id, "shard", "cross-round games");
  expect(
    (
      await complete(ctx, actor, l.lease_id, {
        kind: "self_play_done", rows_count: 1024,
        epoch: 0,
        model_rounds: [1, 4],
      })
    ).status,
  ).toBe(200);
  expect((await cleanup([id], false)).rejected).toEqual([
    { id, reason: "shard_verification" },
  ]);
  await sweepArtifacts(ctx.env, Date.now() + 35 * day);
  expect(await ctx.env.ARTIFACT_BUCKET.head(id)).toBeTruthy();
});

it("lets an admin delete a published historical weight while keeping its rating and replay", async () => {
  const { ctx, run, get, cleanup } = await fixture();
  const sample = [{ opponent: "test", moves: [1, 2], result: "win" }];
  await ctx.env.DB.prepare(
    "UPDATE eval_results SET status='completed',win_rate=1,games_played=1,sample_games_json=?,matches_json='[]',completed_at=? WHERE run_id=? AND milestone=2",
  )
    .bind(JSON.stringify(sample), new Date().toISOString(), run.id)
    .run();
  const model = (await get()).runs[0].files.find(
    (f: any) => f.round === 2 && f.kind === "actor_model",
  );
  expect((await cleanup([model.id], false)).count).toBe(1);
  await worker.scheduled({ scheduledTime: Date.now() + 4 * day } as ScheduledController, ctx.env);
  expect(await ctx.env.DB.prepare("SELECT id FROM uploads WHERE id=?").bind(model.id).first()).toBeNull();
  const r = (await (await ctx.request(`/api/v1/runs/${run.id}`)).json()) as any;
  expect(r.evals.find((e: any) => e.milestone === 2)).toMatchObject({
    status: "completed",
    checkpoint_key: null,
    win_rate: 1,
  });
  const games = (await (await ctx.request(`/api/v1/runs/${run.id}/games/2`)).json()) as any;
  expect(games.rounds[0].games).toEqual(sample);
});

it("preserves every R2 object across hourly sweeps and daily inventories after the upload registry is lost", async () => {
  const { ctx, get } = await fixture();
  const files = async () => (await ctx.env.ARTIFACT_BUCKET.list()).objects.map(o => [o.key, o.etag, o.size]);
  const original = await files();
  expect(original.length).toBeGreaterThan(3);
  await ctx.env.DB.prepare("DELETE FROM uploads").run();
  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  for (const offset of [2, 2.5, 3, 8, 30]) {
    const t = midnight.getTime() + offset * day;
    await worker.scheduled({ scheduledTime: t } as ScheduledController, ctx.env);
    expect(await files()).toEqual(original);
    if (offset === 2) {
      // A lost response to a manual deletion must never turn its mark into an automatic R2 deletion.
      await ctx.env.DB.prepare("UPDATE storage_orphans SET deleting=1,cleanup_id='interrupted',claimed_at=? WHERE object_key=?")
        .bind(new Date(t).toISOString(), original[0][0]).run();
    }
  }
  const stats = await get();
  expect(stats.inventory.orphan_files).toBe(original.length);
  expect(stats.total_bytes).toBe(original.reduce((n, row) => n + Number(row[2]), 0));
});
