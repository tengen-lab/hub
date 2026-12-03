// One tick is one second. Actor speed is evaluations/second; a completed shard contains whole games.
import {
  actorBudget,
  learnerCanPlay,
  neededRows,
  nextBatchEta,
  shardFitsLag,
  retryDelay,
  supplyLimit,
} from "../src/dispatch.ts";

function simulate(count, horizon, churn = false) {
  const samples = 65536,
    reuse = 4,
    lag = 2,
    perRow = 32,
    step = 512;
  const nodes = Array.from({ length: count }, (_, id) => ({
    id,
    speed: [2000, 1900, 2500, 1500, 3000, 1700][id % 6],
    learnSec: 59 + 6 * (id % 4),
    measured: null,
    job: null,
    end: 0,
    poll: 0,
    epoch: 0,
    model: 0,
    estimate: 0,
    target: 0,
  }));
  let seed = 20261203;
  const jitter = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return 0.8 + (0.4 * seed) / 2 ** 32;
  };
  const present = (n, t) =>
    !churn ||
    (n.id === 0 ? t < 3610 : !(n.id % 3 === 0 && (t < 1700 || t >= 5400)));
  let owner = 0,
    epoch = 0,
    round = 1,
    credit = 0,
    trained = 0,
    newRows = 0,
    busy = 0,
    stale = 0,
    rollbacks = 0,
    rewound = 0;
  let checkpoint = { round, credit, trained, newRows },
    since = [],
    pending = [],
    learning = [],
    avgRows = null,
    roundTime = null;
  let learnRounds = 0,
    played = 0;
  for (let t = 1; t <= horizon; t++) {
    const live = nodes.filter((n) => present(n, t));
    if (churn && t === 4210) {
      const replay = [...pending, ...learning, ...since];
      pending = replay.filter((s) => s.model <= checkpoint.round);
      rewound += replay.length - pending.length;
      ({ round, credit, trained, newRows } = checkpoint);
      epoch++;
      rollbacks++;
      learning = [];
      since = [];
      nodes[owner].job = null;
      owner = null;
    }
    if (owner === null)
      owner =
        live.filter((n) => !n.job).sort((a, b) => a.learnSec - b.learnSec)[0]
          ?.id ?? null;
    for (const n of live) {
      if (n.job === "learn") busy++;
      if (!n.job || n.end !== t) continue;
      if (n.job === "play") {
        const actualRows = Math.ceil(n.target / perRow / 32) * 32;
        const measured = (actualRows * perRow) / (n.end - n.start);
        n.measured =
          n.measured === null ? measured : 0.75 * n.measured + 0.25 * measured;
        played++;
        if (n.epoch !== epoch) rewound++;
        else pending.push({ model: n.model, rows: actualRows });
      } else {
        const accepted = learning.reduce((sum, s) => sum + s.rows, 0);
        const balance = credit + accepted * reuse,
          spent = Math.floor(Math.min(samples, balance) / step) * step;
        trained += spent;
        newRows += accepted;
        credit = Math.min(samples, balance - spent);
        avgRows =
          avgRows === null ? accepted : 0.75 * avgRows + 0.25 * accepted;
        roundTime = n.learnSec;
        round++;
        learnRounds++;
        since.push(...learning);
        learning = [];
        if (round % 16 === 0) {
          checkpoint = { round, credit, trained, newRows };
          since = [];
        }
      }
      n.job = null;
      n.poll = t;
    }
    const valid = pending.filter((s) => round - s.model <= lag);
    stale += pending.length - valid.length;
    pending = valid;
    for (const n of live) {
      if (n.job || n.poll > t) continue;
      const rows = pending.reduce((s, q) => s + q.rows, 0);
      const need = neededRows(samples, reuse, credit);
      if (n.id === owner && rows >= need) {
        n.job = "learn";
        n.end = t + n.learnSec;
        learning = pending;
        pending = [];
        continue;
      }
      const actors = live.filter((a) => a.job === "play");
      const arrivals = actors.map((a) => ({
        rows: a.estimate,
        seconds: Math.max(
          1,
          (a.measured ? a.target / a.measured : 90) - (t - a.start),
        ),
      }));
      const eta = nextBatchEta(need - rows, arrivals);
      const target = actorBudget(samples, reuse, perRow, n.measured);
      const learner = live.find((a) => a.job === "learn");
      const cap = supplyLimit(samples, reuse, lag, avgRows, Boolean(learner));
      const fits = shardFitsLag(
        lag,
        roundTime ?? 60,
        learner ? learner.end - t : null,
        n.measured ? target / n.measured : 90,
      );
      if (
        fits &&
        rows + actors.reduce((s, a) => s + a.estimate, 0) < cap &&
        (n.id !== owner ||
          learnerCanPlay(eta, n.measured ? target / n.measured : null))
      ) {
        n.job = "play";
        n.start = t;
        n.end =
          t +
          Math.ceil((Math.ceil(target / perRow / 32) * 32 * perRow) / n.speed);
        n.target = target;
        n.estimate = Math.max(1, Math.round(target / perRow));
        n.model = round;
        n.epoch = epoch;
      } else {
        const slot = learner
          ? Math.max(1, learner.end - t)
          : (Number.isFinite(eta) ? eta : 0) + (roundTime ?? 60);
        n.poll =
          t +
          Math.round(
            jitter() *
              retryDelay(
                n.id === owner && eta > 0 ? Math.min(slot, eta) : slot,
              ),
          );
      }
    }
  }
  return {
    nodes: count,
    hours: horizon / 3600,
    churn,
    seconds_per_round: +(horizon / learnRounds).toFixed(2),
    learner_busy_pct: +((100 * busy) / horizon).toFixed(2),
    actual_reuse: +(trained / newRows).toFixed(3),
    rounds: learnRounds,
    shards: played,
    stale,
    rollbacks,
    rewound,
  };
}
for (const n of [1, 2, 3, 6, 24, 200])
  console.log(JSON.stringify(simulate(n, 7200)));
console.log(JSON.stringify(simulate(6, 7200, true)));
console.log(JSON.stringify(simulate(1, 7 * 86400)));
