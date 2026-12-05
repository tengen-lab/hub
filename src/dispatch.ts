export function neededRows(samples: number, reuse: number, credit: number) {
  return Math.max(0, Math.ceil((samples - credit) / reuse));
}

// A round can absorb extra positions while retaining at most one round's training credit.
export function supplyLimit(
  samples: number,
  reuse: number,
  lag: number,
  absorbed: number | null,
  learning: boolean,
) {
  const perRound = Math.max(
    Math.ceil(samples / reuse),
    Math.ceil(absorbed ?? 0),
  );
  return Math.min(samples, perRound * (lag + (learning ? 0 : 1)));
}

export const TARGET_SHARD_SEC = 90;

/** evalsPerSec 只算下棋的时间。传输越慢，一次下得越多，免得机器大部分时间在等网络。 */
export function actorBudget(
  samples: number,
  reuse: number,
  evalsPerRow: number,
  evalsPerSec: number | null,
  transferSec = 0,
) {
  if (evalsPerSec === null) return 64000;
  const halfRound = Math.floor(((samples / reuse) * evalsPerRow) / 2);
  return Math.max(32000, Math.min(halfRound, Math.round(Math.max(TARGET_SHARD_SEC, transferSec) * evalsPerSec)));
}

// An actor using the current model must finish before the learner passes its last usable round.
export function shardFitsLag(
  lag: number,
  roundSeconds: number,
  remaining: number | null,
  actorSeconds: number,
) {
  return (
    remaining === null ||
    (lag > 0 && actorSeconds <= remaining + (lag - 1) * roundSeconds)
  );
}

export function nextBatchEta(
  missingRows: number,
  arrivals: { seconds: number; rows: number }[],
  sustainedRowsPerSec = 0,
) {
  if (missingRows <= 0) return 0;
  let lastSec = 0;
  for (const a of [...arrivals].sort((a, b) => a.seconds - b.seconds)) {
    lastSec = a.seconds;
    missingRows -= a.rows;
    if (missingRows <= 0) return a.seconds;
  }
  return sustainedRowsPerSec > 0
    ? lastSec + missingRows / sustainedRowsPerSec
    : Infinity;
}

export const MIN_LEARNER_GAP_SEC = 12;
export const LEARNER_GAP_FILL_FRACTION = 0.65;

/**
 * Size a self-play gap shard for a resident learner waiting on external actors:
 * - When unassigned deficit rows remain, match the deficit (floored at >=12s useful play when speed is known).
 * - When external in-flight shards already cover needed_rows (deficit=0) but won't land for `ownerEta`,
 *   fill `LEARNER_GAP_FILL_FRACTION` of `ownerEta` instead of collapsing to a 32k-eval micro-shard.
 */
export function learnerGapEvals(
  targetEvals: number,
  ownSeconds: number | null,
  ownerEta: number,
  missingUnassignedRows: number,
  evalsPerRow: number,
): number {
  const hasKnownSpeed = ownSeconds !== null && ownSeconds > 0 && targetEvals > 0;
  const ownEvalsPerSec = hasKnownSpeed ? targetEvals / ownSeconds : null;
  const minUsefulEvals = ownEvalsPerSec !== null
    ? Math.max(32000, Math.round(MIN_LEARNER_GAP_SEC * ownEvalsPerSec))
    : 32000;
  if (missingUnassignedRows > 0) {
    const deficitEvals = Math.ceil(missingUnassignedRows * evalsPerRow);
    return Math.max(minUsefulEvals, Math.min(targetEvals, deficitEvals));
  }
  if (ownEvalsPerSec !== null && Number.isFinite(ownerEta) && ownerEta > 0) {
    const etaEvals = Math.round(ownerEta * LEARNER_GAP_FILL_FRACTION * ownEvalsPerSec);
    return Math.max(minUsefulEvals, Math.min(targetEvals, etaEvals));
  }
  return Math.max(minUsefulEvals, Math.min(targetEvals, 32000));
}

export function learnerCanPlay(eta: number, ownSeconds: number | null) {
  return eta === Infinity || (ownSeconds !== null && eta > ownSeconds * 1.25);
}

export interface Supply {
  round_seconds: number | null;
  shard_seconds: number | null;
  pending_rows: number;
  in_flight_rows: number;
  limit_rows: number;
  needed_rows: number;
}

export function retryDelay(seconds: number) {
  return Math.max(
    15,
    Math.min(120, Number.isFinite(seconds) ? Math.floor(seconds / 1.2) : 120),
  );
}

export function learnerRetryDelay(seconds: number) {
  return Math.max(
    2,
    Math.min(8, Number.isFinite(seconds) ? Math.ceil(seconds / 3) : 5),
  );
}
