import { compareOutcomes, type Counts } from "./cmh";

export async function compareNodes(db: D1Database) {
  const changed = (await db.prepare("SELECT id,current_round,epoch FROM training_runs WHERE compared_round IS NOT current_round OR compared_epoch IS NOT epoch")
    .all<{id:string;current_round:number;epoch:number}>()).results;
  if (!changed.length) return;
  const ids = JSON.stringify(changed.map((r)=>r.id));
  const { results } = await db.prepare(
    `SELECT o.* FROM training_runs r CROSS JOIN node_outcomes o ON r.id=o.run_id
     WHERE r.id IN (SELECT value FROM json_each(?)) AND o.model_round BETWEEN r.current_round - 31 AND r.current_round`,
  ).bind(ids).all<{ run_id: string; node_id: string; model_round: number; rule: string;
    first_wins: number; draws: number; second_wins: number }>();
  const runs = new Map<string, Map<string, Map<string, Counts>>>();
  for (const row of results) {
    const nodes = runs.get(row.run_id) ?? new Map<string, Map<string, Counts>>();
    runs.set(row.run_id, nodes);
    const layers = nodes.get(row.node_id) ?? new Map<string, Counts>();
    nodes.set(row.node_id, layers);
    layers.set(JSON.stringify([row.model_round, row.rule]), [row.first_wins, row.draws, row.second_wins]);
  }

  const flags = [];
  for (const [run, nodes] of runs) {
    const pooled = new Map<string, Counts>();
    for (const layers of nodes.values()) {
      for (const [key, counts] of layers) {
        const sum = pooled.get(key) ?? [0, 0, 0];
        counts.forEach((n, i) => { sum[i] += n; });
        pooled.set(key, sum);
      }
    }
    const tests = [];
    for (const [node, layers] of nodes) {
      const test = compareOutcomes([...layers].map(([key, a]) => {
        const total = pooled.get(key)!;
        const b: Counts = [total[0] - a[0], total[1] - a[1], total[2] - a[2]];
        return { a, b };
      }));
      if (test) tests.push({ node, ...test });
    }
    for (const test of tests) {
      const threshold = 0.001 / tests.length;
      if (test.p < threshold) flags.push({ run, ...test, threshold });
    }
  }
  await db.batch([db.prepare("DELETE FROM node_comparison_flags WHERE run_id IN (SELECT value FROM json_each(?))").bind(ids),
    ...changed.map((r)=>db.prepare("UPDATE training_runs SET compared_round=?, compared_epoch=? WHERE id=?").bind(r.current_round,r.epoch,r.id)), ...flags.map((f) =>
    db.prepare("INSERT INTO node_comparison_flags (run_id, node_id, games, p, threshold) VALUES (?, ?, ?, ?, ?)")
      .bind(f.run, f.node, f.games, f.p, f.threshold))]);
}
