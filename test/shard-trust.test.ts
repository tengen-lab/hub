import { describe, expect, it } from "vitest";
import type { VerificationMode } from "../src/types";
import { putBlob, requestUpload, upload, type TestNode } from "./helpers";
import { complete, lease, learnReport, learnRound, playShard, prepareRound, setup, type Ctx, type Lease } from "./training";

const V14 = { client_version: 14 };
const V17 = { client_version: 17, shard_formats: [3, 4] };
const V16 = { client_version: 16 };

async function approvedContributor(ctx: Ctx, adminCookie: string, email: string) {
  const u = await ctx.signupAndLogin(email);
  await ctx.request(`/api/v1/admin/users/${u.user.id}/approve`, { cookie: adminCookie, body: { approval_status: "approved" } });
  const keyRes = await ctx.request("/api/v1/account/keys", { cookie: u.cookie, body: { name: "worker" } });
  return ((await keyRes.json()) as { key: string }).key;
}

const setMode = (ctx: Ctx, cookie: string, verification_mode: VerificationMode) =>
  ctx.request("/api/v1/admin/settings", { cookie, method: "PATCH", body: { verification_mode } });

/** 一个管理员对弈机、一个外部贡献者对弈机，学习节点按 caps 注册。 */
async function trustSetup(learnerCaps: Record<string, unknown> = V17, run: Record<string, unknown> = {}) {
  const s = await setup({ milestone_interval: 100, max_model_lag_rounds: 8, ...run });
  const reg = (name: string, roles: string[], caps: Record<string, unknown>, key?: string) =>
    s.node(name, roles, [], key, undefined, undefined, caps);
  const extKey = await approvedContributor(s.ctx, s.admin.cookie, "ext@tengen.local");
  return {
    ...s, reg,
    learner: await reg("learner17", ["learner"], learnerCaps),
    adminActor: await reg("admin-actor", ["actor"], V17),
    extActor: await reg("ext-actor", ["actor"], V17, extKey),
  };
}

/** 学习租约里每份分片按生产节点给出 verification。 */
const byProducer = (l: Lease, nodes: Record<string, TestNode>) =>
  Object.fromEntries(Object.entries(nodes).map(([name, n]) => [name, l.payload.shards.find((s: any) => s.node_id === n.nodeId)?.verification]));

describe("prefetch shard policy", () => {
  for (const mode of ["external", "off"] as const) {
    it(`gives the same verification and audit as the lease that later takes the shard ('${mode}')`, async () => {
      const { ctx, admin, learner, adminActor, extActor } = await trustSetup();
      expect((await setMode(ctx, admin.cookie, mode)).status).toBe(200);
      await learnRound(ctx, learner);
      await playShard(ctx, adminActor);
      const current = (await lease(ctx, learner, "learner"))!;
      // 这一轮训练期间又交来的分片：学习节点先预取，下一轮领到。
      await playShard(ctx, adminActor);
      await playShard(ctx, extActor);
      const res = await ctx.request(`/api/v1/tasks/${current.lease_id}/prefetch`, { key: learner.key, body: { node_id: learner.nodeId } });
      expect(res.status).toBe(200);
      const prefetched = ((await res.json()) as { shards: any[] }).shards;
      expect(prefetched).toHaveLength(2);
      await prepareRound(ctx, learner, current);
      expect((await complete(ctx, learner, current.lease_id, learnReport(current))).status).toBe(200);
      const next = (await lease(ctx, learner, "learner"))!;
      const policy = (shards: any[]): Record<string, [string, string | null]> =>
        Object.fromEntries(shards.map((s) => [s.shard_id, [s.verification, s.audit ?? null]]));
      expect(policy(next.payload.shards)).toEqual(policy(prefetched));
      expect(Object.values(policy(prefetched)).map(([v]) => v).sort())
        .toEqual(mode === "off" ? ["exempt", "exempt"] : ["exempt", "full"]);
    });
  }
});

describe("learn_round shard verification field", () => {
  for (const [mode, want] of [
    ["all", { admin: "full", ext: "full" }],
    ["external", { admin: "exempt", ext: "full" }],
    ["off", { admin: "exempt", ext: "exempt" }],
  ] as const) {
    it(`marks admin and external producers for mode '${mode}'`, async () => {
      const { ctx, admin, learner, adminActor, extActor } = await trustSetup();
      expect((await setMode(ctx, admin.cookie, mode)).status).toBe(200);
      await learnRound(ctx, learner);
      await playShard(ctx, adminActor);
      await playShard(ctx, extActor);
      const l = (await lease(ctx, learner, "learner"))!;
      expect(l.payload.kind).toBe("learn_round");
      expect(byProducer(l, { admin: adminActor, ext: extActor })).toEqual(want);
      // audit 仍只表示旁路抽检的安排，含义不变：v14+ 学习节点对免检分片照旧收到 deferred。
      for (const s of l.payload.shards) if (s.verification === "exempt") expect(s.audit).toBe("deferred");
      // 租约存档只留摘要，不随 verification 变化。
      const stored = JSON.parse((await ctx.env.DB.prepare("SELECT payload_json FROM task_leases WHERE id = ?").bind(l.lease_id).first<string>("payload_json"))!);
      for (const s of stored.shards) expect(s.verification).toBeUndefined();
    });
  }

  it("keeps v14 learners on audit=deferred for exempt shards", async () => {
    const v14 = await trustSetup(V14);
    await setMode(v14.ctx, v14.admin.cookie, "external");
    await learnRound(v14.ctx, v14.learner);
    await playShard(v14.ctx, v14.adminActor);
    const l14 = (await lease(v14.ctx, v14.learner, "learner"))!;
    expect(l14.payload.shards[0]).toMatchObject({ audit: "deferred", verification: "exempt" });
  });

  it("does not load the producer role for learners below v14", async () => {
    // client_version 3 学习节点：领分片时不查生产者角色，external 下一律 full（旧客户端本来就忽略此字段）；off 不看角色。
    const old = await trustSetup({ client_version: 3 });
    await setMode(old.ctx, old.admin.cookie, "external");
    await learnRound(old.ctx, old.learner);
    await playShard(old.ctx, old.adminActor);
    const lOld = (await lease(old.ctx, old.learner, "learner"))!;
    expect(lOld.payload.shards[0].verification).toBe("full");
    expect(lOld.payload.shards[0].audit).toBeUndefined();
  });
});

describe("self_play_batch shard_format", () => {
  it("is off below min_client_version 17 and follows the exempt rule at 17", async () => {
    const { ctx, admin, learner, adminActor, extActor } = await trustSetup();
    await setMode(ctx, admin.cookie, "external");
    await learnRound(ctx, learner);
    const flag = async (n: TestNode) => {
      const l = (await lease(ctx, n, "actor"))!;
      expect(l.payload.kind).toBe("self_play_batch");
      await ctx.env.DB.prepare("UPDATE task_leases SET status = 'cancelled' WHERE id = ?").bind(l.lease_id).run();
      await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id = NULL WHERE id = ?").bind(n.nodeId).run();
      return l.payload.shard_format;
    };
    expect(await flag(adminActor)).toBeUndefined();
    expect(await flag(extActor)).toBeUndefined();

    expect((await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 17 } })).status).toBe(200);
    expect(await flag(adminActor)).toBe(4);
    expect(await flag(extActor)).toBeUndefined();

    await setMode(ctx, admin.cookie, "all");
    expect(await flag(adminActor)).toBeUndefined();
    expect(await flag(extActor)).toBeUndefined();

    await setMode(ctx, admin.cookie, "off");
    expect(await flag(adminActor)).toBe(4);
    expect(await flag(extActor)).toBe(4);
  });
});

async function lookahead(ctx: Ctx, n: TestNode, l: Lease) {
  const accepted = l.payload.shards.reduce((sum: number, s: any) => sum + s.rows_count, 0);
  const planned = Math.min(l.payload.run.samples_per_round, l.payload.run.sample_credit + accepted * l.payload.run.reuse);
  const res = await ctx.request(`/api/v1/tasks/${l.lease_id}/lookahead`, {
    key: n.key, body: { node_id: n.nodeId, accepted_rows: accepted, planned_samples: planned },
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** 热会话上的第 2 轮学习租约（第 1 轮传完整权重做锚点），供预领第 3 轮。 */
async function lookaheadParent(mode: VerificationMode) {
  const s = await trustSetup();
  await s.ctx.env.DB.prepare("UPDATE service_settings SET min_client_version = 11 WHERE id = 1").run();
  await setMode(s.ctx, s.admin.cookie, mode);
  await learnRound(s.ctx, s.learner);
  await playShard(s.ctx, s.adminActor);
  await playShard(s.ctx, s.extActor);
  const parent = (await lease(s.ctx, s.learner, "learner"))!;
  expect(parent.payload).toMatchObject({ target_round: 2, delta_base: { round: 1 } });
  // 第 2 轮交权重，会话前进到第 2 轮，之后才能预领。
  parent.sessionId = parent.payload.session_id;
  s.learner.sessions = [{ run_id: parent.payload.run.id, session_id: parent.sessionId!, epoch: parent.payload.run.epoch, round: 2 }];
  const content = "actor_model_2";
  const grant = await requestUpload(s.ctx, s.learner, parent.lease_id, "actor_model", content, { delta_base_sha256: parent.payload.delta_base.sha256 });
  expect(grant.status).toBe(201);
  expect((await putBlob(s.ctx, await grant.json(), content)).status).toBe(200);
  return { ...s, parent };
}

describe("lookahead learn_round", () => {
  it("carries the same verification field as the normal lease", async () => {
    const { ctx, admin, learner, adminActor, extActor, parent } = await lookaheadParent("external");
    expect(byProducer(parent, { admin: adminActor, ext: extActor })).toEqual({ admin: "exempt", ext: "full" });
    await playShard(ctx, adminActor);
    await playShard(ctx, extActor);
    const { status, body } = await lookahead(ctx, learner, parent);
    expect(status).toBe(200);
    const child = body.lease as Lease;
    expect(child.payload).toMatchObject({ kind: "learn_round", target_round: 3 });
    expect(byProducer(child, { admin: adminActor, ext: extActor })).toEqual({ admin: "exempt", ext: "full" });

    // 已发出的预领租约随存档冻结：改成 all 后重问拿回的是同一份租约，标记不变。
    await setMode(ctx, admin.cookie, "all");
    const again = (await lookahead(ctx, learner, parent)).body.lease as Lease;
    expect(again.lease_id).toBe(child.lease_id);
    expect(byProducer(again, { admin: adminActor, ext: extActor })).toEqual({ admin: "exempt", ext: "full" });
  });

  it("freezes verification per lease: a switch to 'all' affects only leases granted afterwards", async () => {
    const { ctx, admin, learner, adminActor, parent } = await lookaheadParent("external");
    expect(parent.payload.shards.find((s: any) => s.node_id === adminActor.nodeId).verification).toBe("exempt");
    await setMode(ctx, admin.cookie, "all");
    await playShard(ctx, adminActor);
    const { body } = await lookahead(ctx, learner, parent);
    const child = body.lease as Lease;
    expect(child.payload.shards.map((s: any) => s.verification)).toEqual(["full"]);
    // 新预领租约的存档（客户端重连时拿回的内容）也按新模式记录。
    const reply = JSON.parse((await ctx.env.DB.prepare("SELECT payload_json FROM task_leases WHERE id = ?").bind(child.lease_id).first<string>("payload_json"))!).reply;
    expect(reply.shards.map((s: any) => s.verification)).toEqual(["full"]);
  });
});

/** 对弈机交一份分片并上报格式；format 缺省时按租约的 shard_format 写（缺省 3），null 表示不上报（旧客户端）。 */
async function playFormat(ctx: Ctx, n: TestNode, format?: number | null) {
  const l = (await lease(ctx, n, "actor"))!;
  expect(l.payload.kind).toBe("self_play_batch");
  await upload(ctx, n, l.lease_id, "shard", `shard_${l.lease_id}`);
  const shard_format = format === undefined ? (l.payload.shard_format ?? 3) : format;
  const res = await ctx.request(`/api/v1/tasks/${l.lease_id}/complete`, { key: n.key, body: { node_id: n.nodeId, report: {
    kind: "self_play_done", epoch: l.payload.run.epoch, model_rounds: [l.payload.model_round], evals_spent: l.payload.target_evals,
    rows_count: 1024, ...(shard_format === null ? {} : { shard_format }),
  } } });
  return { lease: l, status: res.status };
}
const shardRow = (ctx: Ctx, id: string) =>
  ctx.env.DB.prepare("SELECT status, shard_format, verdict FROM selfplay_shards WHERE id = ?").bind(id).first<any>();
const setMin = (ctx: Ctx, cookie: string, min_client_version: number) =>
  ctx.request("/api/v1/admin/settings", { cookie, method: "PATCH", body: { min_client_version } });

describe("shard format pairing", () => {
  it("records the reported format, defaults to 3 and rejects invalid values", async () => {
    const { ctx, learner, adminActor } = await trustSetup();
    await learnRound(ctx, learner);
    const legacy = await playFormat(ctx, adminActor, null);
    expect(legacy.status).toBe(200);
    expect((await shardRow(ctx, legacy.lease.lease_id)).shard_format).toBe(3);
    const four = await playFormat(ctx, adminActor, 4);
    expect((await shardRow(ctx, four.lease.lease_id)).shard_format).toBe(4);
    for (const bad of [0, -1, 3.5, "4"]) expect((await playFormat(ctx, adminActor, bad as any)).status).toBe(400);
  });

  it("never gives a v16 learner a format-4 shard, before or after min_client_version changes", async () => {
    const { ctx, admin, learner, adminActor } = await trustSetup(V16);
    await setMode(ctx, admin.cookie, "external");
    await learnRound(ctx, learner);

    // 最低版本没动过：别的对弈机交来的格式 4 分片不派给只能读格式 3 的学习节点。
    const early = (await playFormat(ctx, adminActor, 4)).lease.lease_id;
    expect(await lease(ctx, learner, "learner")).toBeNull();

    // 升到 17：免检对弈机被要求写根输出，v16 领不到任务。
    expect((await setMin(ctx, admin.cookie, 17)).status).toBe(200);
    const raised = await playFormat(ctx, adminActor);
    expect(raised.lease.payload.shard_format).toBe(4);
    expect((await ctx.request("/api/v1/tasks/lease", { key: learner.key, body: { node_id: learner.nodeId, roles: ["learner"], games: [], driver: "pytorch", live_sessions: learner.sessions ?? [] } })).status).toBe(426);

    // 调回 16：v16 能领任务，但只拿到格式 3 的分片；格式 4 的分片留着待吸收，不拒收、不记证据。
    expect((await setMin(ctx, admin.cookie, 16)).status).toBe(200);
    const plain = await playFormat(ctx, adminActor);
    expect(plain.lease.payload.shard_format).toBeUndefined();
    const got = (await lease(ctx, learner, "learner"))!;
    expect(got.payload.shards.map((s: any) => [s.shard_id, s.shard_format])).toEqual([[plain.lease.lease_id, 3]]);

    // 这一轮训练期间预取也走同一条查询。
    await playFormat(ctx, adminActor, 4);
    const extra = (await playFormat(ctx, adminActor, 3)).lease.lease_id;
    const res = await ctx.request(`/api/v1/tasks/${got.lease_id}/prefetch`, { key: learner.key, body: { node_id: learner.nodeId } });
    expect(((await res.json()) as { shards: any[] }).shards.map((s) => s.shard_id)).toEqual([extra]);

    for (const id of [early, raised.lease.lease_id]) expect(await shardRow(ctx, id)).toEqual({ status: "pending", shard_format: 4, verdict: null });
    expect(await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM verification_stop_events").first("n")).toBe(0);
  });

  it("gives a format-4 shard to a learner that declares it", async () => {
    const { ctx, learner, adminActor } = await trustSetup(V17);
    await learnRound(ctx, learner);
    const id = (await playFormat(ctx, adminActor, 4)).lease.lease_id;
    const got = (await lease(ctx, learner, "learner"))!;
    expect(got.payload.shards.map((s: any) => [s.shard_id, s.shard_format])).toEqual([[id, 4]]);
  });

  it("pairs verify_shards audits by format too", async () => {
    const { ctx, learner, adminActor, reg } = await trustSetup();
    const auditor16 = await reg("auditor16", ["evaluator"], { ...V16, python_available: true });
    const auditor17 = await reg("auditor17", ["evaluator"], { ...V17, python_available: true });
    await learnRound(ctx, learner);
    const id = (await playFormat(ctx, adminActor, 4)).lease.lease_id;
    await ctx.env.DB.prepare("UPDATE selfplay_shards SET status = 'consumed', consumed_in_round = 2, audit_status = 'pending' WHERE id = ?").bind(id).run();
    expect(await lease(ctx, auditor16, "evaluator")).toBeNull();
    const audit = (await lease(ctx, auditor17, "evaluator"))!;
    expect(audit.payload.kind).toBe("verify_shards");
    expect(audit.payload.shards.map((s: any) => [s.shard_id, s.shard_format])).toEqual([[id, 4]]);
  });
});

describe("audit deferral follows readability", () => {
  async function scenario(auditorCaps: Record<string, unknown>) {
    const { ctx, admin, learner, adminActor, reg } = await trustSetup(V17);
    await setMode(ctx, admin.cookie, "off");
    await learnRound(ctx, learner);
    const id = (await playFormat(ctx, adminActor, 4)).lease.lease_id;
    await setMode(ctx, admin.cookie, "all");
    await reg("auditor", ["evaluator"], { ...auditorCaps, python_available: true });
    const l = (await lease(ctx, learner, "learner"))!;
    expect(l.payload.shards.map((s: any) => s.shard_id)).toEqual([id]);
    return { ctx, learner, l, id };
  }

  it("does not defer an audit when the only online auditor cannot read the shard's format", async () => {
    const { ctx, learner, l, id } = await scenario(V16);
    expect(l.payload.shards[0]).toMatchObject({ verification: "full", shard_format: 4 });
    expect(l.payload.shards[0].audit).toBeUndefined();
    await prepareRound(ctx, learner, l);
    expect((await complete(ctx, learner, l.lease_id, learnReport(l))).status).toBe(200);
    expect(await ctx.env.DB.prepare("SELECT audit_status FROM selfplay_shards WHERE id = ?").bind(id).first("audit_status")).toBe("passed");
  });

  it("defers it when an online auditor declares the format", async () => {
    const { l } = await scenario(V17);
    expect(l.payload.shards[0]).toMatchObject({ verification: "full", shard_format: 4, audit: "deferred" });
  });
});
