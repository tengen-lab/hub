import { expect, it } from "vitest";
import { learnRound, lease, setup } from "./training";

it("lets an admin limit which roles a machine is dispatched, and lift the limit", async () => {
  const { ctx, admin, actor, learner } = await setup();
  await learnRound(ctx, learner);
  const patch = (body: unknown, auth: { cookie?: string; key?: string } = { cookie: admin.cookie }) =>
    ctx.request(`/api/v1/admin/nodes/${actor.nodeId}/roles`, { ...auth, method: "PATCH", body });
  expect((await patch({ roles: ["referee"] })).status).toBe(400);
  expect((await patch({ roles: ["actor", "actor"] })).status).toBe(400);
  expect((await ctx.request("/api/v1/admin/nodes/nope/roles", { cookie: admin.cookie, method: "PATCH", body: { roles: null } })).status).toBe(404);
  expect((await patch({ roles: ["evaluator"] }, { key: actor.key })).status).toBe(403);

  // Limited to evaluating, the machine gets no self-play even though it asks for it.
  expect((await (await patch({ roles: ["evaluator"] })).json<any>()).roles).toEqual(["evaluator"]);
  expect(await lease(ctx, actor, "actor")).toBeNull();
  const audit = await ctx.env.DB.prepare("SELECT detail_json FROM audit_log WHERE action='admin.node.roles' ORDER BY id DESC").first<{ detail_json: string }>();
  expect(JSON.parse(audit!.detail_json).roles).toEqual(["evaluator"]);
  const state = async () => (await (await ctx.request("/api/v1/admin/state", { cookie: admin.cookie })).json<any>()).nodes.find((n: any) => n.id === actor.nodeId);
  expect(JSON.parse((await state()).admin_roles_json)).toEqual(["evaluator"]);

  // Lifting the limit restores what the machine asks for.
  await patch({ roles: null });
  expect((await state()).admin_roles_json).toBeNull();
  expect((await lease(ctx, actor, "actor"))?.payload.kind).toBe("self_play_batch");
});
