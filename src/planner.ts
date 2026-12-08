import type { WorkerRole } from "./domain";

export const HANDOVER_MIN_GAIN = 1.15;
export const EVAL_YIELD_MIN_RATIO = 1.15;
export const CO_RUN_ACTOR_MIN_VRAM_MB = 18 * 1024;
export const CO_RUN_NATIVE_ACTOR_MIN_VRAM_MB = 15.5 * 1024;
export const MIN_LEARNER_VRAM_MB = 14 * 1024;

const DEFAULT_LEARNER_SEC = 90;
const DEFAULT_ACTOR_RPS = 90;

export type SpeedEvidence = "measured" | "gpu_class" | "model_relative" | "cold_prior" | "none";

export interface ClusterNode {
  id: string;
  gpu_name: string | null;
  gpu_vram_mb: number | null;
  roles: WorkerRole[];
  can_learn: boolean;
  can_evaluate: boolean;
  /** Exact eligibility for the specific evaluation currently being scheduled, if known. */
  can_evaluate_current?: boolean;
  can_play_external: boolean;
  internal_eval: boolean;
  eval_opponent_pairs: boolean;
  budget_probe?: boolean;
  /** Whether this node supports v12+ handover/release_session/discard_sessions. */
  can_handover?: boolean;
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
  /** Measured network evaluations per second during milestone evaluations of this game, or null if unknown. */
  eval_rate?: number | null;
  /** Whether this node is currently playing public-ladder games. */
  ladder?: boolean;
  /** Whether this node runs the current run's self-play in the low-VRAM native-cuda private context. */
  native_actor?: boolean;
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
  /** Best actionable learner right now (respects handover hysteresis & busy state). */
  bestNodeId: string | null;
  /** Best steady-state learner overall ignoring transient busy state (for reservation). */
  preferredNodeId: string | null;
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
 * Recognized GPU model relative speed table (baseline = XQ_b6c512 seconds & rows/s).
 * Only matches explicit GPU model families; never guesses from VRAM alone.
 */
export function estimateGpuModelPrior(
  gpuName: string | null,
): { learnerSec: number; actorRps: number } | null {
  const key = normalizeGpuKey(gpuName);
  if (!key) return null;
  if (/\b(b200|b100|h200|h100)\b/.test(key)) return { learnerSec: 20, actorRps: 420 };
  if (/\brtx\s*pro\s*6000\b/.test(key)) return { learnerSec: 24, actorRps: 360 };
  if (/\ba100\b/.test(key)) return { learnerSec: 33, actorRps: 300 };
  if (/\b(rtx\s*5090|rtx\s*4090|rtx\s*6000\s*ada|l40s?)\b/.test(key)) return { learnerSec: 36, actorRps: 280 };
  if (/\b(rtx\s*5080|rtx\s*4080|rtx\s*4070\s*ti\s*super|a6000|a40)\b/.test(key)) {
    return { learnerSec: 52, actorRps: 160 };
  }
  if (/\b(rtx\s*4070|rtx\s*3090|rtx\s*3080|a10g?)\b/.test(key)) {
    return { learnerSec: 68, actorRps: 135 };
  }
  if (/\bl4\b/.test(key)) return { learnerSec: 90, actorRps: 105 };
  if (/\b(rtx\s*2080\s*ti|v100|t4)\b/.test(key)) return { learnerSec: 120, actorRps: 85 };
  if (/\bgtx\s*1080\s*ti\b/.test(key)) return { learnerSec: 190, actorRps: 50 };
  return null;
}

/**
 * Monotonic VRAM-only fallback used ONLY for cold-start ranking when GPU model is unrecognized.
 */
export function estimateVramColdPrior(
  gpuVramMb: number | null,
): { learnerSec: number; actorRps: number } | null {
  if (typeof gpuVramMb !== "number" || !Number.isFinite(gpuVramMb) || gpuVramMb <= 0) {
    return null;
  }
  if (gpuVramMb >= 38 * 1024) return { learnerSec: 35, actorRps: 260 };
  if (gpuVramMb >= 20 * 1024) return { learnerSec: 75, actorRps: 115 };
  if (gpuVramMb >= 15 * 1024) return { learnerSec: 80, actorRps: 110 };
  return { learnerSec: 180, actorRps: 55 };
}

/**
 * Estimate a node's learner round seconds along with the quality of evidence.
 * When `referenceNode` has a measured speed on this run and both GPUs are recognized models,
 * scale the recognized model ratio against `referenceNode`'s measured speed so estimates remain
 * arm-calibrated (e.g., on a large arm where 4070TiS takes 110s, L4 estimates ~190s, never 90s).
 */
export function estimateLearnerSpeed(
  node: Pick<ClusterNode, "learner_seconds" | "gpu_name" | "gpu_vram_mb">,
  priors: GpuSpeedPriors,
  referenceNode?: Pick<ClusterNode, "learner_seconds" | "gpu_name"> | null,
): { seconds: number | null; evidence: SpeedEvidence } {
  if (
    typeof node.learner_seconds === "number" &&
    Number.isFinite(node.learner_seconds) &&
    node.learner_seconds > 0
  ) {
    return { seconds: node.learner_seconds, evidence: "measured" };
  }
  const key = normalizeGpuKey(node.gpu_name);
  if (key) {
    const fromClass = priors.learnerSecondsByGpu.get(key);
    if (fromClass !== undefined) {
      return { seconds: fromClass, evidence: "gpu_class" };
    }
  }
  const modelPrior = estimateGpuModelPrior(node.gpu_name);
  if (modelPrior) {
    if (
      referenceNode &&
      typeof referenceNode.learner_seconds === "number" &&
      Number.isFinite(referenceNode.learner_seconds) &&
      referenceNode.learner_seconds > 0
    ) {
      const refModel = estimateGpuModelPrior(referenceNode.gpu_name);
      if (refModel) {
        return {
          seconds: referenceNode.learner_seconds * (modelPrior.learnerSec / refModel.learnerSec),
          evidence: "model_relative",
        };
      }
    }
    return { seconds: modelPrior.learnerSec, evidence: "cold_prior" };
  }
  const vramPrior = estimateVramColdPrior(node.gpu_vram_mb);
  if (vramPrior) {
    return { seconds: vramPrior.learnerSec, evidence: "cold_prior" };
  }
  return { seconds: null, evidence: "none" };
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
  const hw = estimateGpuModelPrior(node.gpu_name) ?? estimateVramColdPrior(node.gpu_vram_mb);
  return hw ? hw.actorRps : DEFAULT_ACTOR_RPS;
}

/**
 * True when a worker executes `self_play_batch` for `game` in the isolated Rust `native-cuda`
 * private context (~0.65 GiB, destroyed via `cuCtxDestroy` before `learn_round`) rather than
 * falling back to the resident Python `pytorch` process.
 */
export function supportsNativeCudaSelfPlay(
  actorBackend: string | null | undefined,
  game: string,
  workerVersion?: string | null,
): boolean {
  if (actorBackend !== "native-cuda") return false;
  if (game === "xiangqi") return true;
  if (game === "gomoku15_multirule") {
    if (typeof workerVersion !== "string") return false;
    const raw = workerVersion.trim().replace(/^v/, "");
    const m = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(raw);
    if (!m) return false;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    return major > 0 || minor >= 32;
  }
  return false;
}

/**
 * 16 GiB cards (e.g. RTX 4070 Ti SUPER) keep ~13 GiB inside the resident CUDAGraph pool
 * while holding a live learning session. Avoid co-running Python self-play on < 18 GiB GPUs
 * whenever any other online actor can supply positions; allow >= 15.5 GiB when self-play runs
 * in the isolated `native-cuda` context (~0.65 GiB, destroyed before the next `learn_round`).
 */
export function canCoRunActorWithSession(
  gpuVramMb: number | null | undefined,
  hasOtherActors: boolean,
  nativeCudaActor = false,
): boolean {
  if (!hasOtherActors) return true;
  if (typeof gpuVramMb !== "number" || !Number.isFinite(gpuVramMb) || gpuVramMb <= 0) {
    return true;
  }
  const minVramMb = nativeCudaActor ? CO_RUN_NATIVE_ACTOR_MIN_VRAM_MB : CO_RUN_ACTOR_MIN_VRAM_MB;
  return gpuVramMb >= minVramMb;
}

function isLearnerEligible(node: ClusterNode): boolean {
  return node.can_learn && node.roles.includes("learner");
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

function isHandoverEvidence(evidence: SpeedEvidence): boolean {
  return evidence === "measured" || evidence === "gpu_class" || evidence === "model_relative";
}

function isAvailableActorForRun(node: ClusterNode, candidateId: string, currentRunId: string | null): boolean {
  if (node.id === candidateId) return false;
  if (!node.roles.includes("actor")) return false;
  // Do not count nodes dedicated to another active run's learning session as free actor supply here.
  if (node.holds_other_session) return false;
  if (node.active_role === "learner" && currentRunId && node.active_run_id && node.active_run_id !== currentRunId) {
    return false;
  }
  return true;
}

/**
 * Compute steady-state cluster throughput (rounds/sec) if `candidate` is assigned as Learner.
 */
export function clusterThroughputForLearner(
  candidate: ClusterNode,
  allNodes: ClusterNode[],
  rowsPerRound: number,
  priors: GpuSpeedPriors,
  hasPendingEval: boolean,
  hasSufficientVramPeer: boolean,
  referenceNode?: Pick<ClusterNode, "learner_seconds" | "gpu_name"> | null,
  currentRunId: string | null = null,
): number {
  const est = estimateLearnerSpeed(candidate, priors, referenceNode);
  const learnSec = est.seconds ?? DEFAULT_LEARNER_SEC * 1.5;
  const learnRate = 1 / Math.max(1, learnSec);

  const otherActors = allNodes.filter((n) => isAvailableActorForRun(n, candidate.id, currentRunId));
  let otherActorRps = 0;
  for (const a of otherActors) {
    otherActorRps += estimateActorRowsPerSec(a, priors);
  }

  if (hasPendingEval) {
    const evalPeers = allNodes.filter(
      (n) =>
        n.id !== candidate.id &&
        !n.holds_other_session &&
        n.can_evaluate &&
        n.roles.includes("evaluator") &&
        (n.can_evaluate_current ?? (n.can_play_external || n.internal_eval)),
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
    if (candidate.roles.includes("actor")) {
      const ownActorRps = estimateActorRowsPerSec(candidate, priors);
      rate = ownActorRps / (targetRows + learnSec * ownActorRps);
    } else {
      rate = learnRate;
    }
  } else if (baseSupplyRate >= learnRate) {
    rate = learnRate;
  } else if (
    candidate.roles.includes("actor") &&
    canCoRunActorWithSession(
      candidate.gpu_vram_mb,
      otherActors.length > 0,
      candidate.native_actor === true && !candidate.holds_other_session,
    )
  ) {
    const ownActorRps = estimateActorRowsPerSec(candidate, priors);
    const coRunRate = (otherActorRps + ownActorRps) / (targetRows + learnSec * ownActorRps);
    rate = Math.min(learnRate, coRunRate);
  } else {
    rate = baseSupplyRate;
  }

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
  currentRunId?: string | null;
}): LearnerPlan {
  const candidates = input.nodes.filter(isLearnerEligible);
  if (candidates.length === 0) {
    return {
      bestNodeId: null,
      preferredNodeId: null,
      bestThroughput: 0,
      currentThroughput: 0,
      shouldHandover: false,
      canPreemptNow: false,
    };
  }

  const hasSufficientVramPeer = candidates.some(
    (n) => n.gpu_vram_mb === null || n.gpu_vram_mb >= MIN_LEARNER_VRAM_MB,
  );
  const currentNode = input.sessionNodeId
    ? candidates.find((c) => c.id === input.sessionNodeId) ?? null
    : null;
  const referenceNode =
    currentNode && typeof currentNode.learner_seconds === "number" && currentNode.learner_seconds > 0
      ? currentNode
      : candidates.find((c) => typeof c.learner_seconds === "number" && c.learner_seconds > 0) ?? null;

  const freeSessionCandidates = candidates.filter(
    (n) => !n.holds_other_session || n.id === input.sessionNodeId,
  );
  const effectiveCandidates =
    freeSessionCandidates.length > 0 ? freeSessionCandidates : candidates;

  const scores = new Map<string, number>();
  const evidences = new Map<string, SpeedEvidence>();
  for (const c of candidates) {
    const est = estimateLearnerSpeed(c, input.priors, referenceNode);
    evidences.set(c.id, est.evidence);
    scores.set(
      c.id,
      clusterThroughputForLearner(
        c,
        input.nodes,
        input.rowsPerRound,
        input.priors,
        input.hasPendingEval,
        hasSufficientVramPeer,
        referenceNode,
        input.currentRunId ?? null,
      ),
    );
  }

  const pickBestFrom = (pool: ClusterNode[]): ClusterNode | null => {
    let best: ClusterNode | null = null;
    let bestScore = -1;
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
    return best;
  };

  // Overall preferred node ignoring transient busy status (used to keep an incoming faster learner
  // from grabbing a long self-play batch while waiting to take over).
  const preferredOverall = pickBestFrom(effectiveCandidates);
  const preferredNodeId = preferredOverall?.id ?? null;

  // Cold start (no live session owner): prefer idle candidates.
  if (!currentNode) {
    const idlePool = effectiveCandidates.filter((n) => !n.busy);
    const pool = idlePool.length > 0 ? idlePool : effectiveCandidates;
    const best = pickBestFrom(pool);
    if (!best) {
      return {
        bestNodeId: null,
        preferredNodeId,
        bestThroughput: 0,
        currentThroughput: 0,
        shouldHandover: false,
        canPreemptNow: false,
      };
    }
    return {
      bestNodeId: best.id,
      preferredNodeId,
      bestThroughput: scores.get(best.id) ?? 0,
      currentThroughput: 0,
      shouldHandover: false,
      canPreemptNow: false,
    };
  }

  const currentThroughput = scores.get(currentNode.id) ?? 0;

  // Active handover requires:
  // 1) Current holder supports v12 handover/VRAM release (can_handover !== false);
  // 2) Challenger is NOT busy (prevents self-handover loops where current releases and re-claims);
  // 3) Challenger has real/arm-calibrated speed evidence (measured, GPU-class median, or model-relative);
  // 4) Cluster steady-state throughput improves by at least HANDOVER_MIN_GAIN (15%).
  const holderCanHandover = currentNode.can_handover !== false;
  const idleChallengers = effectiveCandidates.filter(
    (c) =>
      c.id !== currentNode.id &&
      !c.busy &&
      !c.holds_other_session &&
      isHandoverEvidence(evidences.get(c.id) ?? "none"),
  );
  const bestChallenger = holderCanHandover ? pickBestFrom(idleChallengers) : null;
  const challengerScore = bestChallenger ? (scores.get(bestChallenger.id) ?? 0) : 0;

  const shouldHandover = Boolean(
    bestChallenger && challengerScore >= currentThroughput * HANDOVER_MIN_GAIN,
  );
  const canPreemptNow = shouldHandover && input.resumeSynced;

  return {
    bestNodeId: shouldHandover ? bestChallenger!.id : currentNode.id,
    preferredNodeId,
    bestThroughput: shouldHandover ? challengerScore : currentThroughput,
    currentThroughput,
    shouldHandover,
    canPreemptNow,
  };
}

/** 评测已经排了这么久还没人接时，不再让给同样要抢占自对弈算力的机器，谁来谁做。 */
export const EVAL_YIELD_MAX_WAIT_SEC = 900;
/** 超时等待后，场上若有不占自对弈/天梯产能且速度至少快这么多的空闲评测机，慢卡仍让给它。 */
export const EVAL_FAST_IDLE_RATIO = 2;

/**
 * 一台机器接这次评测的代价：做完要多久 × 这段时间它让出的其他工作占集群的份额。
 * 自对弈按它占全体在练自对弈产出的比例，公开天梯按它占在下天梯机器的比例，两者同等看待；只做评测的机器代价为 0。
 * 评测快慢用实测的每秒评估次数；没测过的按同型号显卡的实测，再没有按已知机器的中位数，都不知道时各机器一样快。
 */
export function evalCosts(nodes: ClusterNode[], priors: GpuSpeedPriors, reservedLearnerId: string | null, ladderNodeCount?: number) {
  const known = nodes.filter((n) => (n.eval_rate ?? 0) > 0);
  const byGpu = new Map<string, number[]>();
  for (const n of known) {
    const key = normalizeGpuKey(n.gpu_name);
    if (key) byGpu.set(key, [...(byGpu.get(key) ?? []), n.eval_rate!]);
  }
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const fallback = known.length ? median(known.map((n) => n.eval_rate!)) : 1;
  const rate = (n: ClusterNode) => {
    if ((n.eval_rate ?? 0) > 0) return n.eval_rate!;
    const sameGpu = byGpu.get(normalizeGpuKey(n.gpu_name) ?? "");
    return sameGpu?.length ? median(sameGpu) : fallback;
  };
  const actorRps = (n: ClusterNode) =>
    n.id !== reservedLearnerId && n.roles.includes("actor") ? estimateActorRowsPerSec(n, priors) : 0;
  const totalActor = nodes.reduce((s, n) => s + actorRps(n), 0);
  const ladderNodes = Math.max(ladderNodeCount ?? 0, nodes.filter((n) => n.ladder).length);
  return new Map(nodes.map((n) => {
    const share = (totalActor > 0 ? actorRps(n) / totalActor : 0) + (n.ladder && ladderNodes > 0 ? 1 / ladderNodes : 0);
    return [n.id, { seconds: 1 / rate(n), cost: share / rate(n) }];
  }));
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
  currentRunId?: string | null;
  /** How long the evaluation being scheduled has waited for a taker. */
  pendingSec?: number;
  /** Machines playing the public ladder, including ones that never evaluate. */
  ladderNodeCount?: number;
  /** True when dispatching fine-grained per-opponent evaluation slices (~1-2 min each). */
  sliced?: boolean;
  /** True when dispatching an urgent Gate 1 horizontal search-budget probe. */
  probe?: boolean;
}): EvalPlan {
  if (input.runStatus === "completed") {
    return { maxConcurrency: Number.MAX_SAFE_INTEGER, shouldYield: false };
  }

  const totalOnline = input.allNodes.length;
  const reservedLearner = input.reservedLearnerId
    ? input.allNodes.find((n) => n.id === input.reservedLearnerId) ?? null
    : null;
  const reservedLearnerSec = reservedLearner
    ? estimateLearnerSpeed(reservedLearner, input.priors).seconds
    : null;
  const effectiveRoundSec = reservedLearnerSec ?? input.roundSeconds ?? DEFAULT_LEARNER_SEC;
  const learnerRate = 1 / Math.max(1, effectiveRoundSec);
  const nonLearnerActorRps = input.allNodes
    .filter(
      (n) =>
        n.id !== input.reservedLearnerId &&
        !n.holds_other_session &&
        n.roles.includes("actor") &&
        n.active_role !== "evaluator" &&
        !(n.active_role === "learner" && input.currentRunId && n.active_run_id && n.active_run_id !== input.currentRunId),
    )
    .reduce((sum, n) => sum + estimateActorRowsPerSec(n, input.priors), 0);
  const supplyRatio = nonLearnerActorRps / Math.max(1, input.rowsPerRound * learnerRate);

  const canRunThisEval = (n: ClusterNode) =>
    n.can_evaluate &&
    n.roles.includes("evaluator") &&
    (n.can_evaluate_current ?? (n.can_play_external || n.internal_eval));

  const isPureEvaluator = (n: ClusterNode) =>
    canRunThisEval(n) &&
    !n.roles.includes("actor") &&
    n.id !== input.reservedLearnerId &&
    !n.holds_other_session &&
    !n.ladder;

  const pureEvaluatorCount = input.allNodes.filter(isPureEvaluator).length;
  const anyEvaluators = input.allNodes.filter(
    (n) => n.id !== input.reservedLearnerId && !n.holds_other_session && n.can_evaluate && n.roles.includes("evaluator"),
  ).length;
  const eligibleEvaluators = input.allNodes.filter(
    (n) => n.id !== input.reservedLearnerId && !n.holds_other_session && canRunThisEval(n),
  ).length;
  const totalEvalWork = input.activeEvalCount + input.pendingEvalCount;
  // When dispatching short per-opponent slices, allow up to 3-4 concurrent evaluators as long as
  // remaining actor supply stays healthy (>= 0.80x learner demand), avoiding single-node bottlenecks.
  const slicedActorConcurrency =
    input.sliced && totalEvalWork >= 2 && eligibleEvaluators >= 2 && supplyRatio >= 0.8
      ? Math.min(totalEvalWork, eligibleEvaluators, supplyRatio >= 1.25 ? 4 : 3)
      : 1;
  // Allow a second evaluator to run a pending control probe alongside one active milestone when supply is healthy.
  const probeActorConcurrency =
    input.probe && totalEvalWork >= 2 && anyEvaluators >= 2 && eligibleEvaluators >= 1 && supplyRatio >= 0.8 ? 2 : 1;
  const actorConcurrency = Math.max(
    slicedActorConcurrency,
    probeActorConcurrency,
    totalOnline >= 4 && supplyRatio >= 1.25 && input.pendingEvalCount >= 3
      ? Math.min(input.pendingEvalCount, 4, 1 + Math.floor((supplyRatio - 1) / 0.25))
      : 1,
  );
  const pureWorkCount = input.sliced || input.probe ? totalEvalWork : input.pendingEvalCount;
  const maxConcurrency =
    isPureEvaluator(input.requestingNode) && pureWorkCount >= 2
      ? Math.min(pureWorkCount, Math.max(2, pureEvaluatorCount, actorConcurrency))
      : actorConcurrency;

  if (input.activeEvalCount >= maxConcurrency) {
    return { maxConcurrency, shouldYield: true };
  }

  // 能接手的机器：空闲的，或只在做自对弈的（做完这一批就能来领）。
  const takers = input.allNodes.filter(
    (n) =>
      n.id !== input.requestingNode.id &&
      n.id !== input.reservedLearnerId &&
      (!n.busy || n.active_role === "actor") &&
      !n.holds_other_session &&
      canRunThisEval(n),
  );
  const costs = evalCosts(input.allNodes, input.priors, input.reservedLearnerId, input.ladderNodeCount);
  const own = costs.get(input.requestingNode.id)!;
  const waitedTooLong = (input.pendingSec ?? 0) >= EVAL_YIELD_MAX_WAIT_SEC;
  // 有不占自对弈/天梯产能且明显更快的空闲评测机时始终让给它；其余情况只在未超时前让给代价更低的节点。
  // 当还有多个并发槽位和待领切片时，仅当更便宜的可用节点数量足以占满剩余槽位才让位。
  const cheaperTakers = takers.filter((peer) => {
    const theirs = costs.get(peer.id)!;
    if (theirs.cost === 0 && !peer.busy && theirs.seconds * EVAL_FAST_IDLE_RATIO <= own.seconds) {
      return true;
    }
    if (waitedTooLong) return false;
    if (own.cost > 0) return theirs.cost * EVAL_YIELD_MIN_RATIO <= own.cost;
    return theirs.cost === 0 && !peer.busy && theirs.seconds * EVAL_YIELD_MIN_RATIO <= own.seconds;
  }).length;
  const remainingSlots = Math.max(1, Math.min(maxConcurrency - input.activeEvalCount, Math.max(1, input.pendingEvalCount)));
  const hasCheaperPeer = cheaperTakers >= remainingSlots;

  const hasAnyOtherEvaluator = input.allNodes.some(
    (n) => n.id !== input.requestingNode.id && !n.holds_other_session && canRunThisEval(n),
  );
  const yieldAsLearner =
    input.requestingNode.id === input.reservedLearnerId && hasAnyOtherEvaluator;

  return {
    maxConcurrency,
    shouldYield: yieldAsLearner || hasCheaperPeer,
  };
}
