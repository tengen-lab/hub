import {
  DEFAULT_CONSECUTIVE_SATURATED_K,
  DEFAULT_MAX_EVALS,
  DEFAULT_MIN_LONGITUDINAL_GAMES,
  checkLongitudinalSaturation,
  defaultProbePairs,
  effectiveEvalsFull,
  maxProbePairs,
  nextBudgetOnGrid,
  summarizeInternalMilestone,
  supportsBudgetProbe,
} from "./auto-budget";
import type { EvalMatch } from "./strength";
import type { TrainingRunRow } from "./types";

export interface EvalSliceRow {
  id: string;
  evaluation_id: number;
  slice_index: number;
  opponent_milestone: number;
  opponent_sha256: string;
  opponent_key: string;
  pairs: number;
  status: "pending" | "running" | "awaiting_verification" | "verifying" | "completed";
  node_id: string | null;
  user_id: string | null;
  report_key: string | null;
  wall_sec: number;
  result_json: string | null;
  eval_telemetry: string | null;
  verify_telemetry: string | null;
  rejections: number;
  last_rejected_node: string | null;
  rejection_reason: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface SliceResultCache {
  internal_row: Record<string, unknown>;
  match: EvalMatch;
  samples: Record<string, unknown>[];
  total_games: number;
}

export function evalSliceId(evaluationId: number, sliceIndex: number): string {
  return `es_${evaluationId}_${sliceIndex}`;
}

/**
 * Shared idea-0044 Gate 1 (longitudinal saturation) probe enqueue helper used by both
 * single-lease evaluation completion and sliced evaluation finalization.
 */
export async function maybeBudgetProbeStatement(
  db: D1Database,
  run: TrainingRunRow,
  milestone: number,
  checkpointKey: string | null,
  checkpointSha256: string | null,
  checkpointSize: number | null,
  matches: EvalMatch[],
  nowIso: string,
): Promise<D1PreparedStatement | null> {
  if (
    run.status !== "active" ||
    Number(run.auto_scale_budget ?? 0) !== 1 ||
    !supportsBudgetProbe(run.game) ||
    !checkpointKey ||
    !checkpointSha256
  ) {
    return null;
  }
  const currM = effectiveEvalsFull(run.config_overrides_json);
  const maxEvals = run.auto_budget_max_evals ?? DEFAULT_MAX_EVALS;
  const nextM = nextBudgetOnGrid(currM, maxEvals);
  const eraStart = Number(run.budget_changed_round ?? 0);
  const curSample = milestone > eraStart ? summarizeInternalMilestone(milestone, matches) : null;
  if (nextM === null || curSample === null || curSample.games < DEFAULT_MIN_LONGITUDINAL_GAMES) {
    return null;
  }
  const eraRows = (
    await db
      .prepare(
        `SELECT milestone, matches_json, checkpoint_key, checkpoint_sha256, checkpoint_size
         FROM eval_results
         WHERE run_id = ?1 AND attempt = 1 AND status = 'completed'
           AND milestone > ?2
         ORDER BY milestone ASC`,
      )
      .bind(run.id, eraStart)
      .all<{
        milestone: number;
        matches_json: string | null;
        checkpoint_key: string | null;
        checkpoint_sha256: string | null;
        checkpoint_size: number | null;
      }>()
  ).results;

  // Support out-of-order milestone completion (common under parallel eval):
  // merge `milestone` into the era sequence, evaluate saturation on the sorted sequence,
  // and anchor any triggered Gate 1 probe on the latest completed milestone in the era.
  const priorRows = eraRows.filter((r) => r.milestone !== milestone);
  const samples = priorRows.map(
    (r) =>
      (r.matches_json ? summarizeInternalMilestone(r.milestone, JSON.parse(r.matches_json) as EvalMatch[]) : null) ?? {
        milestone: r.milestone,
        games: 0,
        score: 0,
      },
  );
  samples.push(curSample);
  samples.sort((a, b) => a.milestone - b.milestone);

  const latestCandidateMilestone = samples.at(-1)!.milestone;
  let gateSamples = samples;
  if (eraStart > 0) {
    // Causal replay-window turnover guard: after a budget change, wait until cumulative
    // new rows added since `budget_changed_round` cover at least one full replay window
    // before a milestone can count toward Gate 1 saturation.
    const [rwRow, roundRows] = await Promise.all([
      db
        .prepare(
          `SELECT CAST(json_extract(telemetry_json, '$.learning.replay_window') AS REAL) AS replay_window
           FROM round_metrics
           WHERE run_id = ?1 AND round <= ?2
             AND json_extract(telemetry_json, '$.learning.replay_window') IS NOT NULL
           ORDER BY round DESC LIMIT 1`,
        )
        .bind(run.id, latestCandidateMilestone)
        .first<{ replay_window: number | null }>(),
      db
        .prepare(
          `SELECT round, rows_added
           FROM round_metrics
           WHERE run_id = ?1 AND round > ?2 AND round <= ?3
           ORDER BY round ASC`,
        )
        .bind(run.id, eraStart, latestCandidateMilestone)
        .all<{ round: number; rows_added: number | null }>(),
    ]);
    const replayWindow = Number(rwRow?.replay_window ?? 0);
    if (Number.isFinite(replayWindow) && replayWindow > 0) {
      let rIdx = 0;
      let cumRows = 0;
      const metrics = roundRows.results;
      gateSamples = [];
      for (const s of samples) {
        while (rIdx < metrics.length && metrics[rIdx].round <= s.milestone) {
          cumRows += Math.max(0, Number(metrics[rIdx].rows_added ?? 0));
          rIdx++;
        }
        if (cumRows >= replayWindow) {
          gateSamples.push(s);
        }
      }
    }
  }

  const consecutiveK = run.auto_budget_consecutive_k ?? DEFAULT_CONSECUTIVE_SATURATED_K;
  const sat = checkLongitudinalSaturation(gateSamples, consecutiveK);
  if (!sat.saturated) return null;

  const latestMilestone = gateSamples.at(-1)!.milestone;
  const latestRow = latestMilestone === milestone ? null : priorRows.find((r) => r.milestone === latestMilestone) ?? null;
  const targetKey = latestRow ? latestRow.checkpoint_key : checkpointKey;
  const targetSha256 = latestRow ? latestRow.checkpoint_sha256 : checkpointSha256;
  const targetSize = latestRow ? latestRow.checkpoint_size : checkpointSize;
  if (!targetKey || !targetSha256) return null;

  const cooldownFloor = latestMilestone - Math.max(1, run.milestone_interval) * 2;
  const probePairs = Math.min(
    maxProbePairs(run.game),
    run.auto_budget_probe_pairs ?? defaultProbePairs(run.game),
  );
  const expectedCompletedCount = priorRows.length + 1;
  return db
    .prepare(
      `INSERT OR IGNORE INTO budget_probes
         (run_id, epoch, milestone, checkpoint_key, checkpoint_sha256, checkpoint_size, from_evals, to_evals, pairs, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
       WHERE EXISTS (
         SELECT 1 FROM training_runs r
         WHERE r.id = ?1 AND r.status = 'active' AND r.auto_scale_budget = 1 AND r.epoch = ?2
           AND COALESCE(json_extract(r.config_overrides_json, '$.n_evals_full'), 32) = ?7
           AND COALESCE(r.auto_budget_max_evals, 257) >= ?8
           AND r.budget_changed_round = ?12 AND r.budget_changed_round < ?3
       )
         AND (SELECT COUNT(*) FROM eval_results er
              WHERE er.run_id = ?1 AND er.attempt = 1 AND er.status = 'completed' AND er.milestone > ?12) = ?13
         AND NOT EXISTS (
           SELECT 1 FROM eval_results er
           WHERE er.run_id = ?1 AND er.attempt = 1 AND er.status = 'completed' AND er.milestone > ?3
         )
         AND NOT EXISTS (
           SELECT 1 FROM budget_probes
           WHERE run_id = ?1 AND epoch = ?2 AND from_evals = ?7
             AND (status IN ('pending', 'running') OR (status = 'completed' AND milestone >= ?11))
         )`,
    )
    .bind(
      run.id,
      run.epoch,
      latestMilestone,
      targetKey,
      targetSha256,
      targetSize ?? 0,
      currM,
      nextM,
      probePairs,
      nowIso,
      cooldownFloor,
      eraStart,
      expectedCompletedCount,
    );
}

const MAX_AGGREGATED_SAMPLES = 6;

function pickSampleGames(
  runId: string,
  milestone: number,
  slices: Array<{ slice: EvalSliceRow; parsed: SliceResultCache }>,
): Record<string, unknown>[] {
  const picked: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  // Round-robin across slices so sample games cover distinct opponents (matching sample_internal_games).
  for (let round = 0; picked.length < MAX_AGGREGATED_SAMPLES; round++) {
    let addedInRound = false;
    for (const { slice, parsed } of slices) {
      const sample = parsed.samples[round];
      if (!sample) continue;
      addedInRound = true;
      const rewrittenId = `${runId}_m${milestone}_t${slice.slice_index}_g${round}`;
      if (seen.has(rewrittenId)) continue;
      seen.add(rewrittenId);
      picked.push({
        ...sample,
        game_id: rewrittenId,
      });
      if (picked.length >= MAX_AGGREGATED_SAMPLES) break;
    }
    if (!addedInRound) break;
  }
  return picked;
}

/**
 * Idempotently aggregates all completed `eval_slices` into the parent `eval_results` row
 * once every slice reaches `status = 'completed'`, and enqueues a Gate 1 budget probe if due.
 * Safe to invoke concurrently from multiple workers completing the last slices.
 */
export async function tryFinalizeSlicedEvaluation(
  db: D1Database,
  evaluationId: number,
  run: TrainingRunRow,
  nowIso: string,
): Promise<boolean> {
  const parent = await db
    .prepare(
      `SELECT id, run_id, milestone, attempt, status, slice_count, checkpoint_key, checkpoint_sha256, checkpoint_size
       FROM eval_results WHERE id = ?1`,
    )
    .bind(evaluationId)
    .first<{
      id: number;
      run_id: string;
      milestone: number;
      attempt: number;
      status: string;
      slice_count: number;
      checkpoint_key: string | null;
      checkpoint_sha256: string | null;
      checkpoint_size: number | null;
    }>();
  if (!parent || parent.status !== "running" || parent.slice_count <= 0) return false;

  const { results: slices } = await db
    .prepare("SELECT * FROM eval_slices WHERE evaluation_id = ?1 ORDER BY slice_index ASC")
    .bind(evaluationId)
    .all<EvalSliceRow>();
  if (slices.length !== parent.slice_count || slices.some((s) => s.status !== "completed" || !s.result_json)) {
    return false;
  }

  const parsedSlices = slices.map((slice) => ({
    slice,
    parsed: JSON.parse(slice.result_json!) as SliceResultCache,
  }));
  const internalRows = parsedSlices.map(({ parsed }) => parsed.internal_row);
  const matches = parsedSlices.map(({ parsed }) => parsed.match);
  const samples = pickSampleGames(run.id, parent.milestone, parsedSlices);

  const totalWallSec = slices.reduce((sum, s) => sum + (Number.isFinite(s.wall_sec) ? s.wall_sec : 0), 0);
  const startedMs = slices.reduce(
    (min, s) => Math.min(min, Date.parse(s.created_at)),
    Number.POSITIVE_INFINITY,
  );
  const wallClockSec = Number.isFinite(startedMs) ? Math.max(0, (Date.parse(nowIso) - startedMs) / 1000) : totalWallSec;

  // Attribute parent node_id/user_id to the contributor that completed the most games.
  const byNode = new Map<string, { games: number; userId: string | null; telemetry: string | null }>();
  for (const { slice, parsed } of parsedSlices) {
    if (!slice.node_id) continue;
    const prev = byNode.get(slice.node_id);
    if (prev) {
      prev.games += parsed.total_games;
      if (slice.eval_telemetry) prev.telemetry = slice.eval_telemetry;
    } else {
      byNode.set(slice.node_id, {
        games: parsed.total_games,
        userId: slice.user_id,
        telemetry: slice.eval_telemetry,
      });
    }
  }
  let topNodeId: string | null = null;
  let topUserId: string | null = null;
  let topGames = -1;
  for (const [nid, info] of byNode) {
    if (info.games > topGames) {
      topGames = info.games;
      topNodeId = nid;
      topUserId = info.userId;
    }
  }

  const summary = {
    milestone: parent.milestone,
    game: run.game,
    engine: null,
    ladder_version: 3,
    games_played: 0,
    wins: 0,
    draws: 0,
    losses: 0,
    win_rate: null,
    elo_estimate: null,
    pikafish_rows: [],
    internal_rows: internalRows,
    parallel_slices: slices.length,
    wall_clock_sec: wallClockSec,
  };

  const summaryJson = JSON.stringify(summary);
  const matchesJson = JSON.stringify(matches);
  // Keep the aggregated parent row safely below D1's 2 MB row limit even if slices carried unusually long sample games.
  const encoder = new TextEncoder();
  const baseBytes = encoder.encode(summaryJson).length + encoder.encode(matchesJson).length;
  const trimmedSamples = [...samples];
  let samplesJson = JSON.stringify(trimmedSamples);
  while (trimmedSamples.length > 0 && baseBytes + encoder.encode(samplesJson).length > 1_900_000) {
    trimmedSamples.pop();
    samplesJson = JSON.stringify(trimmedSamples);
  }

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE eval_results
         SET rejections = 0, rejection_reason = NULL, last_rejected_node = NULL,
             status = 'completed', fixed_score = NULL, elo_estimate = NULL, win_rate = NULL,
             games_played = 0, wall_sec = ?1, node_id = ?2, user_id = ?3,
             summary_json = ?4, sample_games_json = ?5, matches_json = ?6, completed_at = ?7
         WHERE id = ?8 AND status = 'running' AND slice_count > 0
           AND (SELECT COUNT(*) FROM eval_slices WHERE evaluation_id = ?8 AND status = 'completed') = slice_count`,
      )
      .bind(
        totalWallSec,
        topNodeId,
        topUserId,
        summaryJson,
        samplesJson,
        matchesJson,
        nowIso,
        evaluationId,
      ),
  ];

  if (parent.attempt === 1) {
    const probeStmt = await maybeBudgetProbeStatement(
      db,
      run,
      parent.milestone,
      parent.checkpoint_key,
      parent.checkpoint_sha256,
      parent.checkpoint_size,
      matches,
      nowIso,
    );
    if (probeStmt) stmts.push(probeStmt);
  }

  const [updateRes] = await db.batch(stmts);
  return (updateRes.meta.changes ?? 0) > 0;
}

/**
 * Safety sweep called from `sweepExpiredLeases` to finalize any sliced evaluation whose
 * slices all completed just before the completing worker crashed.
 */
export async function finalizeReadySlicedEvaluations(db: D1Database, nowIso: string): Promise<void> {
  const { results } = await db
    .prepare(
      `SELECT e.id AS eval_id, r.*
       FROM eval_results e
       JOIN training_runs r ON r.id = e.run_id
       WHERE e.status = 'running' AND e.slice_count > 0
         AND (SELECT COUNT(*) FROM eval_slices s WHERE s.evaluation_id = e.id AND s.status = 'completed') = e.slice_count
       LIMIT 10`,
    )
    .all<TrainingRunRow & { eval_id: number }>();
  for (const row of results) {
    await tryFinalizeSlicedEvaluation(db, row.eval_id, row, nowIso);
  }
}
