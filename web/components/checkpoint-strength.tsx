// 一条训练线的棋力：先说比以前强了多少，再画走势，最后列出对每一代的战绩。
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { ladderQuery } from "../api";
import { int } from "../format";
import type { CheckpointHistory, LadderRecord, NetEntry } from "../ladder";
import { buildPublicBoard, expected, rankText, type Tally } from "../public-ladder";
import { ruleShort } from "../strength";
import type { RunDetail } from "../types";
import { DataTable, Measure, Seg, Stamp } from "../ui";
import { Chart, type ChartSpec } from "./chart";
import { Kpi } from "./kpi";
import { CrossTable, VersusList } from "./versus";

/** 一次混战覆盖的代数 */
const RECENT = 10;
const score = (elo: number) => (elo < -0.5 ? "−" : "") + int(Math.abs(elo));
const signed = (v: number) => (v < 0 ? "−" : "+") + int(Math.abs(v));
const tallyOf = (r: LadderRecord): Tally => ({ games: r.games, wins: r.wins ?? 0, draws: r.draws ?? 0, losses: r.losses ?? 0 });

interface Gap {
  from: NetEntry;
  diff: number;
  pm: number;
}

/** 分差和误差画在同一把尺上，竖线是 0；误差线碰到竖线，就还不能确定变强或变弱，点画成空心。 */
function Gain({ g, lo, hi }: { g: Gap; lo: number; hi: number }) {
  const at = (v: number) => `${((v - lo) / (hi - lo)) * 100}%`;
  const label = `${signed(g.diff)} ± ${int(g.pm)} 分`;
  return (
    <Kpi title={<>比第{int(g.from.milestone)}轮</>} value={signed(g.diff)} unit="分">
      <span className="kpi-gap" role="img" aria-label={label} title={label}>
        <i className="zero" style={{ left: at(0) }} />
        <i className="ci" style={{ left: at(g.diff - g.pm), right: `calc(100% - ${at(g.diff + g.pm)})` }} />
        <i className={Math.abs(g.diff) > g.pm ? "dot" : "dot few"} style={{ left: at(g.diff) }} />
      </span>
    </Kpi>
  );
}

/** 每一代涨了多少分，最近几代是深色。 */
function Pace({ gains }: { gains: number[] }) {
  const half = gains.length / 2;
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const top = Math.max(0, ...gains);
  const span = top - Math.min(0, ...gains) || 1;
  const label = `逐代涨分：${gains.map(signed).join("、")}`;
  return (
    <Kpi title={`近 ${half} 代`} value={signed(mean(gains.slice(half)))} unit="分 / 代">
      <span className="kpi-pace" role="img" aria-label={label} title={label}>
        {gains.map((g, i) => (
          <i key={i} className={i < half ? "old" : undefined}
            style={{ top: `${((top - Math.max(0, g)) / span) * 100}%`, height: `max(1px, ${(Math.abs(g) / span) * 100}%)` }} />
        ))}
      </span>
    </Kpi>
  );
}

function PublicRank({ d }: { d: RunDetail }) {
  const { data } = useQuery({ ...ladderQuery(d.run.game), staleTime: 60_000 });
  const board = useMemo(() => (data ? buildPublicBoard(data) : null), [data]);
  const us = board?.families.find((f) => f.best.run_id === d.run.id);
  if (!board || !us) return null;
  return (
    <Kpi title={<Link to="/ladder">公开天梯</Link>} value={rankText(us.rank)} unit={`/ ${board.families.length}`}>
      <span className="kpi-rank" role="img" aria-label={`第${us.best.milestone}轮，${score(us.best.elo)} 分`} title={`第${us.best.milestone}轮，${score(us.best.elo)} 分`}>
        {board.families.map((f) => <i key={f.best.id} className={f === us ? "us" : undefined} />)}
      </span>
    </Kpi>
  );
}

export function CheckpointStrength({ d, history, picked, onPick }: {
  d: RunDetail;
  history: CheckpointHistory;
  picked: number | undefined;
  onPick(round: number): void;
}) {
  const { points, rule, gap } = history;
  const [range, setRange] = useState<"all" | "recent">("all");
  const latest = points.at(-1)!;
  const p = points.find((n) => n.milestone === picked) ?? latest;
  const i = points.indexOf(p);
  const before = points[Math.max(0, i - RECENT)];
  const gaps: Gap[] = [...new Set([points[Math.max(0, i - 1)], before])].map((from) => ({ from, diff: p.elo - from.elo, pm: gap(p.id, from.id) }));
  const lo = Math.min(0, ...gaps.map((g) => g.diff - g.pm));
  const hi = Math.max(0, ...gaps.map((g) => g.diff + g.pm));
  const e = d.evals.find((x) => x.milestone === p.milestone);
  const byId = new Map(points.map((n) => [n.id, n]));
  const rivals = p.records.flatMap((r) => {
    const n = byId.get(r.opponent);
    return n ? [{ n, r }] : [];
  }).sort((a, b) => b.n.milestone - a.n.milestone);
  const shown = range === "recent" ? points.slice(-RECENT - 1) : points;
  const recent = points.slice(Math.max(0, i - RECENT), i + 1).toReversed();
  const spec: ChartSpec = {
    label: "历代权重天梯分",
    empty: "还没有评测结果",
    xFmt: int,
    xInt: true,
    yFmt: score,
    series: [{ cls: "ink", dots: true, band: true, points: shown.map((n) => ({ x: n.milestone, y: n.elo, lo: n.elo - n.pm, hi: n.elo + n.pm, open: !n.confident })) }],
    marks: [{ x: latest.milestone, kind: "ring", text: "最新" }],
    tipTitle: (x) => `第${int(x)}轮`,
    tip: (x) => {
      const at = points.findIndex((q) => q.milestone === x);
      const n = points[at];
      const prev = points[at - 1];
      return [
        { cls: "ink", name: "天梯分", value: `${score(n.elo)} ± ${int(n.pm)}` },
        ...(prev ? [{ name: `比第${int(prev.milestone)}轮，± ${int(gap(n.id, prev.id))}`, value: signed(n.elo - prev.elo) }] : []),
        { name: "对局", value: <Measure value={int(n.games)} unit="盘" /> },
      ];
    },
  };
  return (
    <div className="gens">
      <div className="gens-head">
        <h2><span className="num">第{int(p.milestone)}轮</span>{p === latest && <span className="tag">最新</span>}</h2>
        <p>
          {rule && <>{ruleShort(rule)} · </>}天梯分 <b className="num">{score(p.elo)}</b> ± {int(p.pm)} · <Measure value={int(p.games)} unit="盘" />
          {e?.completed_at && <> · <Stamp t={e.completed_at} /></>}
        </p>
        <span className="ev-step">
          <button type="button" className="btn small" aria-label="上一次评测" disabled={i === 0} onClick={() => onPick(points[i - 1].milestone)}>←</button>
          <button type="button" className="btn small" aria-label="下一次评测" disabled={p === latest} onClick={() => onPick(points[i + 1].milestone)}>→</button>
        </span>
      </div>
      {i > 0 && (
        <dl className="kpis">
          {gaps.map((g) => <Gain key={g.from.id} g={g} lo={lo} hi={hi} />)}
          {i >= RECENT && <Pace gains={points.slice(i - RECENT + 1, i + 1).map((n, k) => n.elo - points[i - RECENT + k].elo)} />}
          <PublicRank d={d} />
        </dl>
      )}
      <figure className="gens-chart">
        <figcaption>
          <h3>天梯分</h3>
          {points.length > RECENT + 1 && (
            <Seg<"all" | "recent"> label="范围" value={range} options={[["all", "全部"], ["recent", `最近 ${RECENT} 代`]]} onChange={setRange} />
          )}
        </figcaption>
        <Chart id="c-checkpoints" spec={spec} height={340} selected={p.milestone} onSelect={onPick} />
      </figure>
      <div className="gens-vs">
        <section>
          <h3>对各代</h3>
          <VersusList
            action="选中"
            rows={rivals.map(({ n, r }) => ({
              id: n.id, name: <>第{int(n.milestone)}轮</>, label: `第${n.milestone}轮`, t: tallyOf(r), expected: expected(p.elo - n.elo), onPick: () => onPick(n.milestone),
            }))}
          />
        </section>
        {recent.length > 2 && (
          <section>
            <h3>各代对阵</h3>
            <CrossTable
              compact
              items={recent.map((n) => ({ id: n.id, name: `第${n.milestone}轮`, short: String(n.milestone) }))}
              tally={(a, b) => {
                const r = byId.get(a.id)!.records.find((x) => x.opponent === b.id);
                return r && tallyOf(r);
              }}
            />
          </section>
        )}
      </div>
      <DataTable
        head={["轮次", "天梯分", "比上一代", "盘数"]}
        rows={points.map((n, k) => [
          `第${int(n.milestone)}轮`,
          `${score(n.elo)} ± ${int(n.pm)}`,
          k ? `${signed(n.elo - points[k - 1].elo)} ± ${int(gap(n.id, points[k - 1].id))}` : "—",
          int(n.games),
        ]).toReversed()}
      />
    </div>
  );
}
