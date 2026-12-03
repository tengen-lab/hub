// One tick is one simulated second. Task times, arrivals and departures are deterministic.
import { learnerCanPlay, nextBatchEta, supplyLimit, retryDelay } from "../src/dispatch.ts";

export function simulate(n, adaptive, churn = false) {
  const horizon = 7200, batch = 2, lag = 2;
  const nodes = Array.from({ length: n }, (_, i) => ({ id: i, job: null, until: 0, poll: 0, model: 0, epoch: 0,
    actorSec: [16, 19, 24, 10, 31, 14][i % 6], learnSec: 59 + i % 4 * 6, measured: null }));
  let holder = 0, round = 1, checkpoint = 1, lastLearn = 0, learnedSec = null, done = 0, age = 0, stale = 0, busy = 0, rollbacks = 0;
  let pending = [], learning = [], sinceCheckpoint = [], epoch = 0, rewound = 0;
  let seed=20261203;
  const jitter=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return 0.8+0.4*seed/2**32;};
  const present = (i, t) => !churn || (i === 0 ? t < 3610 : !(i % 3 === 0 && (t < 1700 || t >= 5400)));
  for (let t = 1; t <= horizon; t++) {
    if (holder !== null && !present(holder, t) && t === 4210) {
      rollbacks++; nodes[holder].job=null; holder=null; epoch++; round=checkpoint;
      const replay=[...pending,...learning,...sinceCheckpoint];
      pending=replay.filter(r=>r<=round);
      rewound+=replay.length-pending.length;
      sinceCheckpoint=[];
      learning = [];
    }
    for (const node of nodes) {
      if (!present(node.id, t)) continue;
      if (node.job === "learn") busy++;
      if (!node.job || node.until !== t) continue;
      if (node.job === "learn") {
        for (const r of learning) { age += round - r; done++; }
        sinceCheckpoint.push(...learning); round++; if (round % 16 === 0) {checkpoint = round;sinceCheckpoint=[];}
        learning = []; lastLearn = t; learnedSec = node.learnSec;
      } else {
        node.measured = node.actorSec;
        if (node.epoch !== epoch) rewound++; else if (round - node.model > lag) stale++; else pending.push(node.model);
      }
      node.job = null; node.poll = t;
    }
    const live = nodes.filter((x) => present(x.id,t));
    const expired = pending.filter((r) => round - r > lag);
    stale += expired.length; pending = pending.filter((r) => round - r <= lag).sort((a,b)=>a-b);
    if (holder === null) holder = live.filter((x)=>!x.job).sort((a,b)=>a.learnSec-b.learnSec)[0]?.id ?? null;
    for (const node of live) {
      if (node.job || node.poll > t) continue;
      if (node.id === holder && pending.length >= batch) {
        node.job = "learn"; node.until = t + node.learnSec; learning = pending.splice(0,batch); continue;
      }
      const actors = live.filter((x)=>x.job==="play");
      const known = live.filter((x)=>x.measured !== null);
      const avg = known.length ? known.reduce((s,x)=>s+x.measured,0)/known.length : null;
      const service = actors.length && avg ? actors.reduce((s,x)=>s+(x.measured??avg),0)/actors.length : avg;
      const eta = nextBatchEta(batch-pending.length, actors.map((x)=>Math.max(1,t < x.until ? (x.measured??avg??60)-(t-(x.until-x.actorSec)) : 1)));
      const cap = adaptive ? supplyLimit(batch,lag,learnedSec,batch,service,pending.length<batch ? t-lastLearn : 0,learning.length>0) : 12;
      if (actors.length + pending.length < cap && (node.id !== holder || learnerCanPlay(eta,node.measured??avg))) {
        node.job="play"; node.until=t+node.actorSec; node.model=round;node.epoch=epoch;
      } else {
        const learnJob=nodes.find((x)=>x.job==="learn" && present(x.id,t));
        const next=learnJob ? Math.max(1,learnJob.until-t) : (Number.isFinite(eta)?eta:0)+(learnedSec??60);
        node.poll=t+Math.round(jitter()*retryDelay(node.id===holder && eta>0 ? Math.min(eta,next) : next));
      }
    }
  }
  return { busy: +(100*busy/horizon).toFixed(1), age: +(age/done).toFixed(3), stale, done, rollbacks, rewound };
}
{
  for (const n of [1,2,3,6,24,200]) {
    for (const churn of n===6 ? [false,true] : [false]) console.log(JSON.stringify({ n, churn, adaptive:simulate(n,true,churn), fixed12:simulate(n,false,churn) }));
  }
}
