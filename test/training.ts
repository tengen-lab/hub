import { expect } from "vitest";
import { createTestEnv, type TestNode, upload } from "./helpers";

export type Ctx = ReturnType<typeof createTestEnv>;
export interface Lease {
  lease_id: string;
  sessionId?: string;
  payload: Record<string, any>;
}

/** 一个管理员账号，带一台学习节点和一台对弈 + 评测节点。 */
export async function setup(run: Record<string, unknown> = {}) {
  const ctx = createTestEnv();
  const admin = await ctx.signupAndLogin("admin@tengen.local", { name: "Admin" });
  const keyRes = await ctx.request("/api/v1/account/keys", { cookie: admin.cookie, body: { name: "k" } });
  const key = ((await keyRes.json()) as { key: string }).key;
  const node = async (name: string, roles: string[], external_engines: string[] = [], workerKey = key,
    internal_eval?: boolean, eval_opponent_pairs?: boolean, capabilities: Record<string, unknown> = {}): Promise<TestNode> => {
    const res = await ctx.request("/api/v1/nodes/register", {
      key: workerKey,
      body: { node_name: name, machine_fingerprint: name, roles, capabilities: { client_version: 3, external_engines, internal_eval, eval_opponent_pairs, ...capabilities } },
    });
    return { key: workerKey, nodeId: ((await res.json()) as { node_id: string }).node_id };
  };
  const created = await ctx.request("/api/v1/admin/runs", {
    cookie: admin.cookie,
    body: { title: "t", game: "go9", arm: "b3c128", samples_per_round: 4096, milestone_interval: 2, ...run },
  });
  const runRow = ((await created.json()) as { run: { id: string; target_rounds: number } }).run;
  return { ctx, node, admin, run: runRow, learner: await node("learner", ["learner"]), actor: await node("actor", ["actor", "evaluator"]) };
}

export async function lease(ctx: Ctx, n: TestNode, role: string, driver = "pytorch") {
  const res = await ctx.request("/api/v1/tasks/lease", {
    key: n.key,
    body: { node_id: n.nodeId, roles: [role], games: [], driver, live_sessions: n.sessions ?? [] },
  });
  return ((await res.json()) as { lease: Lease | null }).lease;
}

export const complete = (ctx: Ctx, n: TestNode, leaseId: string, report: Record<string, unknown>) =>
  ctx.request(`/api/v1/tasks/${leaseId}/complete`, { key: n.key, body: { node_id: n.nodeId, report } });

export function verdict(shard_id: string, overrides = {}) {
  return { shard_id, outcome: "ingested", games_skipped: 0, reason: null, outcomes: [], log_e: null, evals_verified: 60, games_verified: 2, ...overrides };
}

export async function prepareRound(ctx: Ctx, n: TestNode, l: Lease) {
  l.sessionId = l.payload.session_id ?? crypto.randomUUID();
  n.sessions = [{ run_id: l.payload.run.id, session_id: l.sessionId!, epoch: l.payload.run.epoch, round: l.payload.target_round }];
  for (const kind of ["actor_model", ...(l.payload.upload_resume ? ["resume"] : [])]) {
    await upload(ctx, n, l.lease_id, kind, `${kind}_${l.payload.target_round}`);
  }
}

export function learnReport(l: Lease, verdicts = l.payload.shards.map((s: any) => verdict(s.shard_id))) {
  const accepted = new Set(verdicts.filter((v: any) => v.outcome === "ingested").map((v: any) => v.shard_id));
  const rows = l.payload.shards.reduce((n:number,s:any) => n + (accepted.has(s.shard_id) ? s.rows_count : 0), 0);
  return {kind:"learn_done", session_id:l.sessionId, shard_verdicts:verdicts, rows_added:rows,
    samples_trained:Math.min(l.payload.run.samples_per_round,l.payload.run.sample_credit + rows*l.payload.run.reuse)};
}

export async function learnRound(ctx: Ctx, n: TestNode) {
  const l = (await lease(ctx, n, "learner"))!;
  await prepareRound(ctx, n, l);
  const res = await complete(ctx, n, l.lease_id, learnReport(l));
  expect(res.status).toBe(200);
  return l;
}

export async function playShard(ctx: Ctx, n: TestNode, rows = 1024) {
  const l = (await lease(ctx, n, "actor"))!;
  await upload(ctx, n, l.lease_id, "shard", `shard_${l.lease_id}`);
  expect((await complete(ctx, n, l.lease_id, { kind: "self_play_done", epoch: l.payload.run.epoch, model_rounds: [l.payload.model_round], evals_spent: l.payload.target_evals, rows_count: rows })).status).toBe(200);
  return l;
}
