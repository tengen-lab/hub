import type { ClusterNode, RunDetail, WorkerRole } from "./types";

export function recentMachines(d: RunDetail, nodes: ClusterNode[]) {
  const after = d.run.current_round - 10;
  const observations = [
    ...d.metrics.filter(m => m.round > after).flatMap(m => (m.telemetry?.machines ?? []).map(n => ({ ...n, round: m.round }))),
    ...(d.evaluation_machines ?? []).filter(m => m.round > after),
  ].sort((a, b) => a.round - b.round);
  const byNode = new Map<string, typeof observations>();
  for (const n of observations) {
    const history = byNode.get(n.node_id) ?? [];
    history.push(n);
    byNode.set(n.node_id, history);
  }
  const publicNodes = new Map(nodes.map(n => [n.id, n]));
  const active = new Map<string, RunDetail["active_leases"][number]>();
  for (const lease of d.active_leases) if (!active.has(lease.node_id)) active.set(lease.node_id, lease);
  return [...new Set([...active.keys(), ...byNode.keys()])].map(id => {
    const history = byNode.get(id) ?? [];
    const lease = active.get(id);
    const node = publicNodes.get(id);
    const current = node?.status === "online" ? node.current_role : null;
    const role: WorkerRole | undefined = lease?.role ?? current ?? history.at(-1)?.role;
    const samples = lease?.task_kind === "verify_eval" || lease?.task_kind === "import" ? [] : history.filter(n => n.role === role);
    const rounds = new Map<number, { total: number; count: number }>();
    const reasons = new Map<string, number>();
    let waitSec: number | null = null;
    for (const n of samples) {
      if (n.busy_pct !== null) {
        const busy = rounds.get(n.round) ?? { total: 0, count: 0 };
        busy.total += n.busy_pct;
        busy.count++;
        rounds.set(n.round, busy);
      }
      if (n.wait_sec == null) continue;
      waitSec = (waitSec ?? 0) + n.wait_sec;
      if (n.wait_reason && n.wait_sec > 0) reasons.set(n.wait_reason, (reasons.get(n.wait_reason) ?? 0) + n.wait_sec);
    }
    return {
      id,
      name: lease?.node_name || node?.node_name || id,
      role,
      task: lease?.task_kind === "verify_eval" ? "复核评测" : lease?.task_kind === "import" ? "导入存档" : null,
      active: Boolean(lease || current),
      rate: role === "actor" && lease?.last_sps ? lease.last_sps : samples.findLast(n => n.rate !== null)?.rate ?? null,
      busy: rounds.size ? [...rounds.values()].reduce((sum, n) => sum + n.total / n.count, 0) / rounds.size : null,
      waitSec,
      reason: [...reasons].sort((a, b) => b[1] - a[1])[0]?.[0],
    };
  });
}
