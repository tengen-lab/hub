// 把各驱动格式不一的评测报告规整成“对某个对手、某档算力、某条规则的战绩”。
// 只搬运报告里真实存在的对局数，不在这里推算 Elo；误差和可信判定由前端 strength.js 统一计算。

export type AnchorKind = "external" | "internal" | "smoke" | "unknown";

export interface EvalMatch {
  anchor: string;
  kind: AnchorKind;
  our_budget: number | null;
  anchor_budget: number | null;
  rule: string | null;
  opponent_milestone?: number;
  games: number;
  wins: number | null;
  draws: number | null;
  losses: number | null;
  score: number;
}

function anchorKind(name: string): AnchorKind {
  if (/rapfi|pikafish|katago|stockfish/i.test(name)) return "external";
  // rust-rollout 驱动评测时双方都随机落子，只验证流程，不反映网络强弱。
  if (name === "rust_rollout_baseline") return "smoke";
  if (name === "unknown") return "unknown";
  return "internal";
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fromRow(raw: unknown, anchor: string, budgetKey: string): EvalMatch | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const games = num(row.games) ?? 0;
  const wins = num(row.wins);
  const draws = num(row.draws);
  const losses = num(row.losses);
  const score = num(row.score) ?? (games > 0 && wins !== null ? (wins + 0.5 * (draws ?? 0)) / games : null);
  if (games <= 0 || score === null) return null;
  return {
    anchor,
    kind: anchorKind(anchor),
    our_budget: num(row.our_evals),
    anchor_budget: num(row[budgetKey]),
    rule: typeof row.rule_name === "string" ? row.rule_name : null,
    games,
    wins,
    draws,
    losses,
    score,
  };
}

export function normalizeMatches(args: {
  win_rate: number | null;
  games_played: number;
  summary: unknown;
  sample_opponent?: string | null;
  internal_games?: unknown[];
}): EvalMatch[] {
  const summary = (args.summary && typeof args.summary === "object" ? args.summary : {}) as Record<
    string,
    unknown
  >;
  const out: (EvalMatch | null)[] = [];
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  for (const r of list(summary.rapfi_rows)) out.push(fromRow(r, "Rapfi", "rapfi_max_node"));
  for (const r of list(summary.pikafish_rows)) out.push(fromRow(r, "Pikafish", "pikafish_nodes"));
  for (const r of [...list(summary.katago_rows), ...list(summary.rows)]) {
    const row = (r ?? {}) as Record<string, unknown>;
    const name = String(row.opponent_label ?? row.opponent ?? "").trim();
    if (name) out.push(fromRow(r, name, "opponent_visits"));
  }
  const rows = out.filter((m): m is EvalMatch => m !== null);
  // 旧报告只有总战绩时，用实际盘数。0 盘是驱动的占位值。
  if (!rows.length && args.games_played > 0 && args.win_rate !== null) {
    const anchor = String(summary.opponent ?? args.sample_opponent ?? "unknown") || "unknown";
    rows.push({
      anchor,
      kind: anchorKind(anchor),
      our_budget: num(summary.our_evals),
      anchor_budget: num(summary.opponent_budget),
      rule: typeof summary.rule === "string" ? summary.rule : null,
      games: args.games_played,
      wins: num(summary.wins),
      draws: num(summary.draws),
      losses: num(summary.losses),
      score: args.win_rate,
    });
  }
  let offset = 0;
  for (const raw of list(summary.internal_rows)) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const milestone = r.opponent_milestone;
    if (typeof milestone !== "number" || !Number.isSafeInteger(milestone) || milestone < 1) continue;
    const m = fromRow(r, `Checkpoint r${milestone}`, "opponent_evals");
    if (!m) continue;
    m.opponent_milestone = milestone;
    // 五子棋按实际对局的规则归档，每份内战明细可以包含一种或多种规则。
    const games = args.internal_games?.slice(offset, offset + m.games);
    offset += m.games;
    const rules = new Map<string, [number, number, number]>();
    for (const g of games ?? []) {
      const game = g as { rule: string; result: string };
      const counts = rules.get(game.rule) ?? [0, 0, 0];
      counts[game.result === "win" ? 0 : game.result === "draw" ? 1 : 2]++;
      rules.set(game.rule, counts);
    }
    if (!rules.size) rows.push(m);
    else for (const [rule, [wins, draws, losses]] of rules) {
      const games = wins + draws + losses;
      rows.push({ ...m, rule, games, wins, draws, losses, score: (wins + draws / 2) / games });
    }
  }
  return rows;
}

function parse(raw: unknown): unknown {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 优先用完成评测时存下的结果；迁移前的旧行现算。 */
export function matchesForRow(row: Record<string, unknown>): EvalMatch[] {
  return row.status === "completed" ? storedMatches(row).filter((m) => !(m.anchor === "Pikafish" && m.anchor_budget === 1)) : [];
}

/** Pikafish 每步 1 节点时几乎不思考，总走排在最前的着法。早先的评测下过这一档，战绩留在库里，页面上不列。 */
export const IDLE_OPPONENT = "Pikafish (nodes=1)";

export function samplesForRow(raw: unknown): string | null {
  const samples = parse(raw);
  return Array.isArray(samples) ? JSON.stringify(samples.filter((g) => g?.opponent !== IDLE_OPPONENT)) : null;
}

function storedMatches(row: Record<string, unknown>): EvalMatch[] {
  const stored = parse(row.matches_json);
  if (Array.isArray(stored)) return stored as EvalMatch[];
  const samples = parse(row.sample_games_json);
  const first = Array.isArray(samples) ? (samples[0] as { opponent?: string } | undefined) : undefined;
  return normalizeMatches({
    win_rate: num(row.win_rate),
    games_played: num(row.games_played) ?? 0,
    summary: parse(row.summary_json),
    sample_opponent: first?.opponent ?? (row.sample_opponent as string | null) ?? null,
  });
}
