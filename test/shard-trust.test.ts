import { describe, expect, it } from "vitest";
import type { VerificationMode } from "../src/types";
import { putBlob, requestUpload, type TestNode } from "./helpers";
import { complete, lease, learnReport, learnRound, playShard, prepareRound, setup, type Ctx, type Lease } from "./training";

const V14 = { client_version: 14 };
const V17 = { client_version: 17 };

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

describe("self_play_batch root_outputs flag", () => {
  it("is off below min_client_version 17 and follows the exempt rule at 17", async () => {
    const { ctx, admin, learner, adminActor, extActor } = await trustSetup();
    await setMode(ctx, admin.cookie, "external");
    await learnRound(ctx, learner);
    const flag = async (n: TestNode) => {
      const l = (await lease(ctx, n, "actor"))!;
      expect(l.payload.kind).toBe("self_play_batch");
      await ctx.env.DB.prepare("UPDATE task_leases SET status = 'cancelled' WHERE id = ?").bind(l.lease_id).run();
      await ctx.env.DB.prepare("UPDATE worker_nodes SET current_lease_id = NULL WHERE id = ?").bind(n.nodeId).run();
      return l.payload.root_outputs;
    };
    expect(await flag(adminActor)).toBeUndefined();
    expect(await flag(extActor)).toBeUndefined();

    expect((await ctx.request("/api/v1/admin/settings", { cookie: admin.cookie, method: "PATCH", body: { min_client_version: 17 } })).status).toBe(200);
    expect(await flag(adminActor)).toBe(true);
    expect(await flag(extActor)).toBeUndefined();

    await setMode(ctx, admin.cookie, "all");
    expect(await flag(adminActor)).toBeUndefined();
    expect(await flag(extActor)).toBeUndefined();

    await setMode(ctx, admin.cookie, "off");
    expect(await flag(adminActor)).toBe(true);
    expect(await flag(extActor)).toBe(true);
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
