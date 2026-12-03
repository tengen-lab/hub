export interface ImportTotals {
  round: number;
  total_evals: number;
  total_games: number;
  total_rows: number;
  total_flops: number;
  samples_trained: number;
}
interface ImportPoint {
  round: number;
  loss_total: number;
  loss_policy: number;
  loss_value: number;
  total_evals: number;
  created_at: string;
  wall_sec?: number;
}
export interface ImportHistory extends ImportTotals {
  metrics: ImportPoint[];
}
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

export function importHistory(input: unknown): ImportHistory | string {
  if (!object(input)) return "import";
  if (!count(input.round) || input.round < 1) return "import.round";
  for (const k of [
    "total_evals",
    "total_games",
    "total_rows",
    "samples_trained",
  ])
    if (!count(input[k])) return "import." + k;
  if (!finite(input.total_flops) || input.total_flops < 0)
    return "import.total_flops";
  const metrics: ImportPoint[] = [];
  if (input.metrics !== undefined) {
    if (!Array.isArray(input.metrics) || input.metrics.length > 2000)
      return "import.metrics";
    for (const [i, m] of input.metrics.entries()) {
      const prefix = `import.metrics[${i}].`;
      if (!object(m)) return prefix.slice(0, -1);
      if (
        !count(m.round) ||
        m.round < 1 ||
        m.round <= (metrics.at(-1)?.round ?? 0) ||
        m.round > input.round
      )
        return prefix + "round";
      if (
        !count(m.total_evals) ||
        m.total_evals < (metrics.at(-1)?.total_evals ?? 0) ||
        m.total_evals > Number(input.total_evals)
      )
        return prefix + "total_evals";
      for (const k of ["loss_total", "loss_policy", "loss_value"])
        if (!finite(m[k])) return prefix + k;
      if (
        typeof m.created_at !== "string" ||
        !Number.isFinite(Date.parse(m.created_at))
      )
        return prefix + "created_at";
      if (m.wall_sec !== undefined && (!finite(m.wall_sec) || m.wall_sec < 0))
        return prefix + "wall_sec";
      metrics.push({
        round: m.round,
        total_evals: m.total_evals,
        loss_total: Number(m.loss_total),
        loss_value: Number(m.loss_value),
        loss_policy: Number(m.loss_policy),
        created_at: new Date(m.created_at).toISOString(),
        wall_sec: m.wall_sec,
      });
    }
  }
  return {
    round: input.round,
    total_evals: Number(input.total_evals),
    total_games: Number(input.total_games),
    total_rows: Number(input.total_rows),
    samples_trained: Number(input.samples_trained),
    total_flops: input.total_flops,
    metrics,
  };
}
