// Supply includes work in flight and shards waiting for the learner.
export function supplyLimit(batch: number, lag: number, roundSec: number | null, absorbed: number | null,
  shardSec: number | null, waitingSec: number, learning = false) {
  const measured = roundSec !== null && absorbed !== null && absorbed > 0 && shardSec !== null;
  const target = measured ? batch + Math.ceil(1.25 * (absorbed / roundSec) * shardSec) : 2 * batch;
  const extra = Math.min(batch, Math.floor(waitingSec / (shardSec ?? roundSec ?? 60)));
  const usable = (learning ? 0 : batch) + Math.floor(lag * (absorbed || batch));
  return Math.min(usable, Math.max(batch, target + extra));
}

export function nextBatchEta(missing: number, arrivals: number[]) {
  if (missing <= 0) return 0;
  return arrivals.length >= missing ? [...arrivals].sort((a, b) => a - b)[missing - 1] : Infinity;
}

export function learnerCanPlay(eta: number, ownSeconds: number | null) {
  return eta === Infinity || (ownSeconds !== null && eta > ownSeconds * 1.25);
}

export interface Supply {
  round_seconds: number | null; shard_seconds: number | null; absorbed_per_round: number | null;
  pending: number; in_flight: number; limit: number;
}

// The client jitters waits by up to 20%. Aim for the early edge of the predicted arrival.
export function retryDelay(seconds: number) {
  return Math.max(15,Math.min(120,Number.isFinite(seconds) ? Math.floor(seconds / 1.2) : 120));
}
