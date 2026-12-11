import type { EvalMatch } from "./strength";

/** Exact K=16 Gumbel Sequential Halving grid matching engine `_GUMBEL_SH_GRID_K16`. */
export const GUMBEL_SH_GRID_K16 = [17, 32, 49, 65, 97, 129, 193, 257] as const;

export const DEFAULT_EVALS_FULL = 32;
export const DEFAULT_EVALS_FAST = 1;
export const DEFAULT_FULL_SEARCH_PROB = 0.25;
export const DEFAULT_PROBE_PAIRS = 64;
export const DEFAULT_CONSECUTIVE_SATURATED_K = 3;
export const DEFAULT_MIN_LONGITUDINAL_GAMES = 16;
export const DEFAULT_MIN_HORIZONTAL_PAIRS = 16;

export const DEFAULT_MAX_EVALS = 257;

/** Games with verified horizontal budget-probe opening libraries in Engine. */
export function supportsBudgetProbe(game: string): boolean {
  return game === "xiangqi" || game === "gomoku15_multirule" || game === "go9";
}

/** Per-game opening library upper bound for `eval_budget_probe` pairs. */
export function maxProbePairs(game: string): number {
  if (game === "go9") return 50;
  if (game === "xiangqi") return 124;
  if (game === "gomoku15_multirule") return 150;
  return 50;
}

/** Per-game default probe pair count capped to each game's real opening library size. */
export function defaultProbePairs(game: string): number {
  if (game === "go9") return 50;
  if (game === "gomoku15_multirule") return 60;
  if (game === "xiangqi") return 64;
  return 50;
}

export const Z95_ONE_SIDED = 1.6448536269514722;

/** Parse effective `n_evals_full` from a run's `config_overrides_json`. */
export function effectiveEvalsFull(
  configOverridesJson: string | null | undefined,
  fallback = DEFAULT_EVALS_FULL,
): number {
  if (!configOverridesJson) return fallback;
  try {
    const parsed = JSON.parse(configOverridesJson) as Record<string, unknown>;
    const v = parsed?.n_evals_full;
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 1) return v;
  } catch {
    // Malformed JSON falls back to default.
  }
  return fallback;
}

/** Parse effective `n_evals_fast` from a run's `config_overrides_json`. */
export function effectiveEvalsFast(
  configOverridesJson: string | null | undefined,
  fallback = DEFAULT_EVALS_FAST,
): number {
  if (!configOverridesJson) return fallback;
  try {
    const parsed = JSON.parse(configOverridesJson) as Record<string, unknown>;
    const v = parsed?.n_evals_fast;
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 1) return v;
  } catch {
    // Malformed JSON falls back to default.
  }
  return fallback;
}

/** Smallest tier on `_GUMBEL_SH_GRID_K16` strictly greater than `curr` and `<= maxEvals`. */
export function nextBudgetOnGrid(
  curr: number,
  maxEvals = 257,
  grid: readonly number[] = GUMBEL_SH_GRID_K16,
): number | null {
  if (!Number.isFinite(curr) || curr <= 0 || maxEvals <= curr) return null;
  for (const tier of grid) {
    if (tier > curr && tier <= maxEvals) return tier;
  }
  return null;
}

/**
 * Expected `rows_per_eval` multiplier `(old_cost / new_cost)` when `n_evals_full`
 * or `n_evals_fast` changes.
 *
 * With playout-cap randomization (`p_full = 0.25`), each full-search root row costs
 * `M_full + ((1 - p) / p) * M_fast = M_full + 3 * M_fast` evals on average.
 * Scaling `node_run_speeds.actor_rows` by this factor updates `evalsPerRow` and
 * `actor_rows_per_sec` instantaneously without waiting ~10 shards for EMA decay.
 */
export function budgetRowsScaleFactor(
  oldEvalsFull: number,
  newEvalsFull: number,
  fullSearchProb = DEFAULT_FULL_SEARCH_PROB,
  oldEvalsFast = DEFAULT_EVALS_FAST,
  newEvalsFast = DEFAULT_EVALS_FAST,
): number {
  if (oldEvalsFull <= 0 || newEvalsFull <= 0) {
    throw new Error(`Invalid budgets: ${oldEvalsFull} -> ${newEvalsFull}`);
  }
  if (!Number.isFinite(oldEvalsFast) || !Number.isFinite(newEvalsFast) || oldEvalsFast < 1 || newEvalsFast < 1) {
    throw new Error(`Invalid fast budgets: ${oldEvalsFast} -> ${newEvalsFast}`);
  }
  if (!(fullSearchProb > 0 && fullSearchProb <= 1)) {
    throw new Error(`Invalid fullSearchProb: ${fullSearchProb}`);
  }
  const fastRatio = (1 - fullSearchProb) / fullSearchProb;
  return (oldEvalsFull + fastRatio * oldEvalsFast) / (newEvalsFull + fastRatio * newEvalsFast);
}

/** One-sided 95% Wilson lower confidence bound (matches engine `wilson_one_sided_lcb`). */
export function wilsonOneSidedLcb95(points: number, games: number): number {
  if (games <= 0) return 0;
  const p = Math.max(0, Math.min(1, points / games));
  const z2 = Z95_ONE_SIDED * Z95_ONE_SIDED;
  const denom = 1 + z2 / games;
  const center = p + z2 / (2 * games);
  const margin = Z95_ONE_SIDED * Math.sqrt((p * (1 - p) + z2 / (4 * games)) / games);
  return Math.max(0, Math.min(1, (center - margin) / denom));
}

export interface LongitudinalMilestoneInput {
  milestone: number;
  games: number;
  score: number;
  lcb95?: number | null;
}

export interface LongitudinalSaturationResult {
  saturated: boolean;
  consecutiveSaturated: number;
  evaluatedMilestones: number[];
  recentLcb95: number[];
  pooledLcb95: number;
  reason: string;
}

/** Aggregate internal H2H matches against explicit predecessor milestones for a single milestone. */
export function summarizeInternalMilestone(
  milestone: number,
  matches: readonly EvalMatch[],
): LongitudinalMilestoneInput | null {
  let games = 0;
  let points = 0;
  for (const m of matches) {
    if (m.kind !== "internal") continue;
    if (typeof m.opponent_milestone !== "number" || !Number.isFinite(m.opponent_milestone) || m.opponent_milestone >= milestone) {
      continue;
    }
    const g = Number(m.games ?? 0);
    const s = Number(m.score ?? NaN);
    if (!Number.isFinite(g) || g <= 0 || !Number.isFinite(s)) continue;
    games += g;
    points += s * g;
  }
  if (games <= 0) return null;
  return { milestone, games, score: points / games };
}

/**
 * Gate 1 (Longitudinal saturation): true iff the latest `consecutiveK` completed
 * milestones in the current budget era ALL have enough internal predecessor games
 * (`>= minGames`), EACH fails to beat predecessors at 95% confidence (`LCB95 <= 0.50`),
 * AND their pooled sufficient-statistic one-sided 95% Wilson LCB across those `K`
 * milestones ALSO satisfies `pooledLcb95 <= 0.50`.
 * Milestones without internal matches (passed with `games: 0`) break the streak
 * instead of being skipped across gaps.
 */
export function checkLongitudinalSaturation(
  milestones: readonly LongitudinalMilestoneInput[],
  consecutiveK = DEFAULT_CONSECUTIVE_SATURATED_K,
  minGames = DEFAULT_MIN_LONGITUDINAL_GAMES,
): LongitudinalSaturationResult {
  const ordered = milestones.slice().sort((a, b) => a.milestone - b.milestone);

  if (ordered.length < consecutiveK) {
    return {
      saturated: false,
      consecutiveSaturated: 0,
      evaluatedMilestones: ordered.map((m) => m.milestone),
      recentLcb95: ordered.map((m) =>
        m.games >= minGames && Number.isFinite(m.score)
          ? (m.lcb95 != null ? m.lcb95 : wilsonOneSidedLcb95(m.score * m.games, m.games))
          : 1,
      ),
      pooledLcb95: 1,
      reason: `insufficient_milestones(${ordered.length}<${consecutiveK})`,
    };
  }

  const tail = ordered.slice(-consecutiveK);
  if (tail.some((m) => m.games < minGames || !Number.isFinite(m.score))) {
    return {
      saturated: false,
      consecutiveSaturated: 0,
      evaluatedMilestones: tail.map((m) => m.milestone),
      recentLcb95: tail.map((m) =>
        m.games >= minGames && Number.isFinite(m.score)
          ? (m.lcb95 != null ? m.lcb95 : wilsonOneSidedLcb95(m.score * m.games, m.games))
          : 1,
      ),
      pooledLcb95: 1,
      reason: "incomplete_internal_streak",
    };
  }

  const lcbs = tail.map((m) =>
    m.lcb95 != null ? m.lcb95 : wilsonOneSidedLcb95(m.score * m.games, m.games),
  );
  let consec = 0;
  for (let i = lcbs.length - 1; i >= 0; i--) {
    if (lcbs[i] <= 0.5) consec++;
    else break;
  }
  let totalPoints = 0;
  let totalGames = 0;
  for (const m of tail) {
    totalPoints += m.score * m.games;
    totalGames += m.games;
  }
  const pooledLcb95 = wilsonOneSidedLcb95(totalPoints, totalGames);
  const saturated = consec >= consecutiveK && pooledLcb95 <= 0.5;
  return {
    saturated,
    consecutiveSaturated: consec,
    evaluatedMilestones: tail.map((m) => m.milestone),
    recentLcb95: lcbs,
    pooledLcb95,
    reason: saturated ? "saturated" : consec >= consecutiveK ? "pooled_still_improving" : "still_improving",
  };
}

/** Gate 2 (Horizontal search elasticity): promote iff paired 95% LCB strictly exceeds 0.50. */
export function shouldPromoteHorizontal(
  pairs: number,
  pairedLcb95: number | null | undefined,
  minPairs = DEFAULT_MIN_HORIZONTAL_PAIRS,
): boolean {
  return (
    Number.isSafeInteger(pairs) &&
    pairs >= minPairs &&
    typeof pairedLcb95 === "number" &&
    Number.isFinite(pairedLcb95) &&
    pairedLcb95 > 0.5
  );
}
