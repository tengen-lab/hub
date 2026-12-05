import type { WorkerRole } from "./domain";

export const HANDOVER_MIN_GAIN = 1.15;
export const EVAL_YIELD_MIN_RATIO = 1.15;
export const CO_RUN_ACTOR_MIN_VRAM_MB = 18 * 1024;
export const MIN_LEARNER_VRAM_MB = 14 * 1024;

const DEFAULT_LEARNER_SEC = 90;
const DEFAULT_ACTOR_RPS = 90;

export interface ClusterNode {
  id: string;
  gpu_name: string | null;
  gpu_vram_mb: number | null;
  roles: WorkerRole[];
  can_learn: boolean;
  can_evaluate: boolean;
  can_play_external: boolean;
  internal_eval: boolean;
  eval_opponent_pairs: boolean;
  /** Whether this node currently holds an active non-expired lease on any run. */
  busy: boolean;
  /** Whether this node already owns a live learning session on a different active run. */
  holds_other_session?: boolean;
  active_role: WorkerRole | null;
  active_run_id: string | null;
  /** Effective actor output (rows/s) measured on this run, or null if unknown. */
  actor_rows_per_sec: number | null;
  /** Measured learner round wall seconds on this run, or null if unknown. */
  learner_seconds: number | null;
}

export interface SpeedSampleRow {
  node_id: string;
  gpu_name: string | null;
  learner_seconds: number | null;
  actor_seconds: number | null;
  actor_rows: number | null;
}

export interface GpuSpeedPriors {
  learnerSecondsByGpu: Map<string, number>;
  actorRpsByGpu: Map<string, number>;
}

export interface LearnerPlan {
  bestNodeId: string | null;
  bestThroughput: number;
  currentThroughput: number;
  shouldHandover: boolean;
  /** True when resume is already synced and bestNodeId can take over with zero rollback. */
  canPreemptNow: boolean;
}

export interface EvalPlan {
  maxConcurrency: number;
  shouldYield: boolean;
}

export function normalizeGpuKey(gpuName: string | null | undefined): string | null {
  if (!gpuName) return null;
  const cleaned = gpuName.trim().toLowerCase().replace(/\s+/g, " ");
  return cleaned.length > 0 ? cleaned : null;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Aggregate historical per-GPU-model medians for a run so newly provisioned containers
 * (e.g. fresh Colab A100 with a new node_id) immediately inherit accurate speed priors.
 */
export function computeGpuSpeedPriors(rows: SpeedSampleRow[]): GpuSpeedPriors {
  const learnBuckets = new Map<string, number[]>();
  const actorBuckets = new Map<string, number[]>();
  for (const r of rows) {
    const key = normalizeGpuKey(r.gpu_name);
    if (!key) continue;
    if (typeof r.learner_seconds === "number" && Number.isFinite(r.learner_seconds) && r.learner_seconds > 0) {
      let arr = learnBuckets.get(key);
      if (!arr) {
        arr = [];
        learnBuckets.set(key, arr);
      }
      arr.push(r.learner_seconds);
    }
    if (
      typeof r.actor_seconds === "number" &&
      typeof r.actor_rows === "number" &&
      Number.isFinite(r.actor_seconds) &&
      Number.isFinite(r.actor_rows) &&
      r.actor_seconds > 0 &&
      r.actor_rows > 0
    ) {
      let arr = actorBuckets.get(key);
      if (!arr) {
        arr = [];
        actorBuckets.set(key, arr);
      }
      arr.push(r.actor_rows / r.actor_seconds);
    }
  }
  const learnerSecondsByGpu = new Map<string, number>();
  for (const [k, vals] of learnBuckets) {
    const med = median(vals);
    if (med !== null) learnerSecondsByGpu.set(k, med);
  }
  const actorRpsByGpu = new Map<string, number>();
  for (const [k, vals] of actorBuckets) {
    const med = median(vals);
    if (med !== null) actorRpsByGpu.set(k, med);
  }
  return { learnerSecondsByGpu, actorRpsByGpu };
}

/**
 * Coarse hardware-tier fallback used only when neither node-level nor GPU-class history
 * exists for the run. Returns estimated (learner_seconds, actor_rows_per_sec).
 */
export function estimateGpuHardwarePrior(
  gpuName: string | null,
  gpuVramMb: number | null,
): { learnerSec: number; actorRps: number } | null {
  const key = normalizeGpuKey(gpuName);
  if (key) {
    if (/\b(b200|b100|h200|h100)\b/.test(key)) return { learnerSec: 20, actorRps: 420 };
    if (/\ba100\b/.test(key)) return { learnerSec: 33, actorRps: 300 };
    if (/\b(rtx\s*5090|rtx\s*4090|l40s?)\b/.test(key)) return { learnerSec: 36, actorRps: 280 };
    if (/\b(rtx\s*5080|rtx\s*4080|rtx\s*4070\s*ti\s*super|a6000|a40)\b/.test(key)) {
      return { learnerSec: 52, actorRps: 160 };
    }
    if (/\b(rtx\s*4070|rtx\s*3090|rtx\s*3080|a10g?)\b/.test(key)) {
      return { learnerSec: 68, actorRps: 135 };
    }
    if (/\bl4\b/.test(key)) return { learnerSec: 90, actorRps: 105 };
    if (/\b(rtx\s*2080\s*ti|v100|t4)\b/.test(key)) return { learnerSec: 120, actorRps: 85 };
    if (/\bgtx\s*1080\s*ti\b/.test(key)) return { learnerSec: 190, actorRps: 50 };
  }
  if (typeof gpuVramMb === "number" && Number.isFinite(gpuVramMb) && gpuVramMb > 0) {
    if (gpuVramMb >= 38 * 1024) return { learnerSec: 35, actorRps: 260 };
    if (gpuVramMb >= 20 * 1024) return { learnerSec: 85, actorRps: 105 };
    if (gpuVramMb >= 15 * 1024) return { learnerSec: 65, actorRps: 140 };
    return { learnerSec: 180, actorRps: 55 };
  }
  return null;
}

export function estimateLearnerSeconds(
  node: Pick<ClusterNode, "learner_seconds" | "gpu_name" | "gpu_vram_mb">,
  priors: GpuSpeedPriors,
): number | null {
  if (
    typeof node.learner_seconds === "number" &&
    Number.isFinite(node.learner_seconds) &&
    node.learner_seconds > 0
  ) {
    return node.learner_seconds;
  }
  const key = normalizeGpuKey(node.gpu_name);
  if (key) {
    const fromClass = priors.learnerSecondsByGpu.get(key);
    if (fromClass !== undefined) return fromClass;
  }
  const hw = estimateGpuHardwarePrior(node.gpu_name, node.gpu_vram_mb);
  return hw ? hw.learnerSec : null;
}

export function estimateActorRowsPerSec(
  node: Pick<ClusterNode, "actor_rows_per_sec" | "gpu_name" | "gpu_vram_mb">,
  priors: GpuSpeedPriors,
): number {
  if (
    typeof node.actor_rows_per_sec === "number" &&
    Number.isFinite(node.actor_rows_per_sec) &&
    node.actor_rows_per_sec > 0
  ) {
    return node.actor_rows_per_sec;
  }
  const key = normalizeGpuKey(node.gpu_name);
  if (key) {
    const fromClass = priors.actorRpsByGpu.get(key);
    if (fromClass !== undefined) return fromClass;
  }
  const hw = estimateGpuHardwarePrior(node.gpu_name, node.gpu_vram_mb);
  return hw ? hw.actorRps : DEFAULT_ACTOR_RPS;
}

/**
 * 16 GiB cards (e.g. RTX 4070 Ti SUPER) keep ~12.5 GiB inside the resident CUDAGraph pool
 * while holding a live learning session. Avoid co-running native self-play on that same GPU
 * whenever external actors are supplying positions; allow solo fallback if it is the only actor.
 */
export function canCoRunActorWithSession(
  gpuVramMb: number | null | undefined,
  hasOtherActors: boolean,
): boolean {
  if (!hasOtherActors) return true;
  if (typeof gpuVramMb !== "number" || !Number.isFinite(gpuVramMb) || gpuVramMb <= 0) {
    return true;
  }
  return gpuVramMb >= CO_RUN_ACTOR_MIN_VRAM_MB;
}

function isLearnerEligible(node: ClusterNode): boolean {
  if (!node.can_learn || !node.roles.includes("learner")) return false;
  // Exclude small VRAM GPUs (e.g. 11 GiB 1080 Ti) when larger learner candidates exist;
  // handled via soft penalty in throughput so small-arm / solo runs still work.
  return true;
}

function learnerVramPenalty(node: ClusterNode, hasSufficientVramPeer: boolean): number {
  if (
    hasSufficientVramPeer &&
    typeof node.gpu_vram_mb === "number" &&
    node.gpu_vram_mb > 0 &&
    node.gpu_vram_mb < MIN_LEARNER_VRAM_MB
  ) {
    return 0.25;
  }
  return 1.0;
}

/**
 * Compute steady-state cluster throughput (rounds/sec) if `candidate` is assigned as Learner.
 * Models the two-stage bottleneck:
 *   R_base(L) = min(1 / T_learn(L), S_other(L) / rows_per_round)
 * plus optional gap-filling self-play on L when L has actor capability and sufficient VRAM.
 */
export function clusterThroughputForLearner(
  candidate: ClusterNode,
  allNodes: ClusterNode[],
  rowsPerRound: number,
  priors: GpuSpeedPriors,
  hasPendingEval: boolean,
  hasSufficientVramPeer: boolean,
): number {
  const estLearn = estimateLearnerSeconds(candidate, priors);
  // If no timing is known anywhere on this candidate, fall back conservatively so measured
  // fast peers win cold starts, matching legacy behavior while still letting GPU-class priors work.
  const learnSec = estLearn ?? DEFAULT_LEARNER_SEC * 1.5;
  const learnRate = 1 / Math.max(1, learnSec);

  const otherActors = allNodes.filter(
    (n) => n.id !== candidate.id && n.roles.includes("actor"),
  );
  let otherActorRps = 0;
  for (const a of otherActors) {
    otherActorRps += estimateActorRowsPerSec(a, priors);
  }

  // If there is active/pending evaluation work and a non-learner node can evaluate,
  // reserve the cheapest evaluator's actor throughput from steady-state supply.
  if (hasPendingEval) {
    const evalPeers = allNodes.filter(
      (n) =>
        n.id !== candidate.id &&
        n.can_evaluate &&
        n.roles.includes("evaluator") &&
        (n.can_play_external || n.internal_eval),
    );
    if (evalPeers.length > 0 && otherActors.length > 1) {
      const cheapestActorLoss = Math.min(
        ...evalPeers.map((n) =>
          n.roles.includes("actor") ? estimateActorRowsPerSec(n, priors) : 0,
        ),
      );
      otherActorRps = Math.max(0, otherActorRps - cheapestActorLoss);
    }
  }

  const targetRows = Math.max(1, rowsPerRound);
  const baseSupplyRate = otherActorRps / targetRows;
  let rate: number;

  if (otherActors.length === 0) {
    // Pure learner-only cluster (e.g. cold tests with no online actors): rank directly by learner speed.
    if (candidate.roles.includes("actor")) {
      const ownActorRps = estimateActorRowsPerSec(candidate, priors);
      rate = ownActorRps / (targetRows + learnSec * ownActorRps);
    } else {
      rate = learnRate;
    }
  } else if (baseSupplyRate >= learnRate) {
    // Actors already saturate this learner; cluster speed is bounded by the learner itself.
    rate = learnRate;
  } else if (
    candidate.roles.includes("actor") &&
    canCoRunActorWithSession(candidate.gpu_vram_mb, otherActors.length > 0)
  ) {
    // Learner can help self-play during idle gaps:
    // S_other * (T_learn + x) + r_L * x = N  =>  T_round = (N + T_learn * r_L) / (S_other + r_L)
    const ownActorRps = estimateActorRowsPerSec(candidate, priors);
    const coRunRate = (otherActorRps + ownActorRps) / (targetRows + learnSec * ownActorRps);
    rate = Math.min(learnRate, coRunRate);
  } else {
    rate = baseSupplyRate;
  }

  // Tie-breaker: when two learners both saturate actors identically (or both are actor-starved
  // with zero co-run), prefer the one with faster intrinsic learning speed so bursts drain faster
  // and actor surplus is preserved.
  const intrinsicBonus = 1 + Math.min(0.02, learnRate * 0.1);
  return rate * intrinsicBonus * learnerVramPenalty(candidate, hasSufficientVramPeer);
}

export function planLearner(input: {
  nodes: ClusterNode[];
  sessionNodeId: string | null;
  requestingNodeId?: string | null;
  resumeSynced: boolean;
  rowsPerRound: number;
  priors: GpuSpeedPriors;
  hasPendingEval: boolean;
}): LearnerPlan {
  const candidates = input.nodes.filter(isLearnerEligible);
  if (candidates.length === 0) {
    return {
      bestNodeId: null,
      bestThroughput: 0,
      currentThroughput: 0,
      shouldHandover: false,
      canPreemptNow: false,
    };
  }

  const hasSufficientVramPeer = candidates.some(
    (n) => n.gpu_vram_mb === null || n.gpu_vram_mb >= MIN_LEARNER_VRAM_MB,
  );

  // Exclude nodes already dedicated to another run's active learning session unless no free
  // candidate exists, and on cold starts prefer idle nodes so a busy evaluator doesn't stall.
  const freeSessionCandidates = candidates.filter(
    (n) => !n.holds_other_session || n.id === input.sessionNodeId,
  );
  const effectiveCandidates =
    freeSessionCandidates.length > 0 ? freeSessionCandidates : candidates;
  const coldPool =
    input.sessionNodeId === null
      ? effectiveCandidates.filter((n) => !n.busy)
      : effectiveCandidates;
  const pool = coldPool.length > 0 ? coldPool : effectiveCandidates;

  let best: ClusterNode | null = null;
  let bestScore = -1;
  const scores = new Map<string, number>();

  for (const c of candidates) {
    const score = clusterThroughputForLearner(
      c,
      input.nodes,
      input.rowsPerRound,
      input.priors,
      input.hasPendingEval,
      hasSufficientVramPeer,
    );
    scores.set(c.id, score);
  }

  for (const c of pool) {
    const score = scores.get(c.id) ?? 0;
    const tied = best !== null && Math.abs(score - bestScore) <= 1e-12;
    const preferOnTie =
      tied &&
      (c.id === input.sessionNodeId ||
        (best!.id !== input.sessionNodeId && c.id === input.requestingNodeId));
    if (best === null || score > bestScore + 1e-12 || preferOnTie) {
      best = c;
      bestScore = score;
    }
  }

  if (!best) {
    return {
      bestNodeId: null,
      bestThroughput: 0,
      currentThroughput: 0,
      shouldHandover: false,
      canPreemptNow: false,
    };
  }

  const currentNode = input.sessionNodeId
    ? candidates.find((c) => c.id === input.sessionNodeId) ?? null
    : null;
  const currentThroughput = currentNode ? (scores.get(currentNode.id) ?? 0) : 0;

  if (!currentNode) {
    return {
      bestNodeId: best.id,
      bestThroughput: bestScore,
      currentThroughput: 0,
      shouldHandover: false,
      canPreemptNow: false,
    };
  }

  // Only hand over when a strictly better candidate has real speed evidence (measured speed,
  // GPU-class history, or known GPU hardware tier) and clears the hysteresis threshold (15% gain).
  const bestHasEvidence = estimateLearnerSeconds(best, input.priors) !== null;
  const shouldHandover =
    best.id !== currentNode.id &&
    bestHasEvidence &&
    bestScore >= currentThroughput * HANDOVER_MIN_GAIN;

  const canPreemptNow = shouldHandover && input.resumeSynced && !best.busy;

  return {
    bestNodeId: shouldHandover ? best.id : currentNode.id,
    bestThroughput: shouldHandover ? bestScore : currentThroughput,
    currentThroughput,
    shouldHandover,
    canPreemptNow,
  };
}

export function planEvaluation(input: {
  requestingNode: ClusterNode;
  allNodes: ClusterNode[];
  runStatus: string;
  activeEvalCount: number;
  pendingEvalCount: number;
  rowsPerRound: number;
  roundSeconds: number | null;
  priors: GpuSpeedPriors;
  reservedLearnerId: string | null;
}): EvalPlan {
  if (input.runStatus === "completed") {
    return { maxConcurrency: Number.MAX_SAFE_INTEGER, shouldYield: false };
  }

  const totalOnline = input.allNodes.length;
  const learnerRate = 1 / Math.max(1, input.roundSeconds ?? DEFAULT_LEARNER_SEC);
  const nonLearnerActorRps = input.allNodes
    .filter(
      (n) =>
        n.id !== input.reservedLearnerId &&
        n.roles.includes("actor") &&
        n.active_role !== "evaluator",
    )
    .reduce((sum, n) => sum + estimateActorRowsPerSec(n, priorsOrEmpty(input.priors)), 0);
  const supplyRatio = nonLearnerActorRps / Math.max(1, input.rowsPerRound * learnerRate);

  // Default to 1 concurrent milestone eval on an active run so actors are never starved.
  // Expand to 2 only when the cluster is large, actor supply has >= 25% surplus, and queue >= 3.
  const maxConcurrency =
    totalOnline >= 4 && supplyRatio >= 1.25 && input.pendingEvalCount >= 3 ? 2 : 1;

  if (input.activeEvalCount >= maxConcurrency) {
    return { maxConcurrency, shouldYield: true };
  }

  // Never tie up the chosen optimal learner with a long milestone evaluation if another eligible
  // evaluator is online.
  const ownActorRps = input.requestingNode.roles.includes("actor")
    ? estimateActorRowsPerSec(input.requestingNode, input.priors)
    : 0;

  const eligibleIdlePeers = input.allNodes.filter(
    (n) =>
      n.id !== input.requestingNode.id &&
      n.id !== input.reservedLearnerId &&
      !n.busy &&
      n.can_evaluate &&
      n.roles.includes("evaluator") &&
      (n.can_play_external || n.internal_eval),
  );

  // Opportunity-cost routing: yield evaluation to an idle peer whose actor throughput is
  // meaningfully lower (or 0 for evaluator-only nodes) so faster cards stay on self-play.
  const hasCheaperPeer = eligibleIdlePeers.some((peer) => {
    const peerActorRps = peer.roles.includes("actor")
      ? estimateActorRowsPerSec(peer, input.priors)
      : 0;
    if (peerActorRps === 0 && ownActorRps > 0) return true;
    return ownActorRps > 0 && ownActorRps >= peerActorRps * EVAL_YIELD_MIN_RATIO;
  });

  // If this node is the reserved optimal learner and any other eligible evaluator (even busy)
  // is online, keep the learner free for training.
  const hasAnyOtherEvaluator = input.allNodes.some(
    (n) =>
      n.id !== input.requestingNode.id &&
      n.can_evaluate &&
      n.roles.includes("evaluator") &&
      (n.can_play_external || n.internal_eval),
  );
  const yieldAsLearner =
    input.requestingNode.id === input.reservedLearnerId && hasAnyOtherEvaluator;

  return {
    maxConcurrency,
    shouldYield: yieldAsLearner || hasCheaperPeer,
  };
}

function priorsOrEmpty(p: GpuSpeedPriors): GpuSpeedPriors {
  return p;
}
