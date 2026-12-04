// 一条训练线的棋力：先说比以前强了多少，再画走势，最后列出对每一代的战绩。
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import { ladderQuery } from "../api";
import { int, pct } from "../format";
import type { CheckpointHistory, LadderRecord, NetEntry } from "../ladder";
import { buildPublicBoard, expected, rankText, type Tally } from "../public-ladder";
import { normal, ruleShort } from "../strength";
import type { RunDetail } from "../types";
import { DataTable, Measure, Seg, Stamp } from "../ui";
import { Chart, type ChartSpec } from "./chart";
import { CrossTable, VersusKey, VersusList } from "./versus";

/** 一次混战覆盖的代数 */
const RECENT = 10;
const score = (elo: number) => (elo < -0.5 ? "−" : "") + int(Math.abs(elo));
const signed = (v: number) => (v < 0 ? "−" : "+") + int(Math.abs(v));
const tallyOf = (r: LadderRecord): Tally => ({ games: r.games, wins: r.wins ?? 0, draws: r.draws ?? 0, losses: r.losses ?? 0 });

const surely = (p: number) => (p > 0.995 ? "99% 以上" : `${pct(p, 0)} `);

function Kpi({ title, value, unit, children }: { title: ReactNode; value: ReactNode; unit: string; children: ReactNode }) {
  return (
    <div>
      <dt>{title}</dt>
      <dd><b className="num">{value}<small>{unit}</small></b><span>{children}</span></dd>
    </div>
  );
}

function Gain({ from, to, gap }: { from: NetEntry; to: NetEntry; gap: CheckpointHistory["gap"] }) {
  const diff = to.elo - from.elo;
  const pm = gap(to.id, from.id);
  return (
    <Kpi title={<>比第{int(from.milestone)}轮</>} value={signed(diff)} unit="分">
      误差 ± {int(pm)}，{surely(normal(Math.abs(diff) / (pm / 2)))}的把握{diff < 0 ? "变弱" : "变强"}了<br />对它预计得分率 {pct(expected(diff), 0)}
    </Kpi>
  );
}

function PublicRank({ d }: { d: RunDetail }) {
  const { data } = useQuery({ ...ladderQuery(d.run.game), staleTime: 60_000 });
  const board = useMemo(() => (data ? buildPublicBoard(data) : null), [data]);
  const us = board?.families.find((f) => f.best.run_id === d.run.id);
  if (!board || !us) return null;
  return (
    <Kpi title={<Link to="/ladder">公开天梯</Link>} value={rankText(us.rank)} unit={`名，共 ${board.families.length} 家`}>
      参赛的是第{int(us.best.milestone)}轮，{score(us.best.elo)} 分<br />两张天梯起点不同，分数不能直接比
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
  const half = points[Math.max(0, i - RECENT / 2)];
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
          <Gain from={points[i - 1]} to={p} gap={gap} />
          {before !== points[i - 1] && <Gain from={before} to={p} gap={gap} />}
          {i >= RECENT && (
            <Kpi title="最近 5 代的进步速度" value={signed((p.elo - half.elo) / (RECENT / 2))} unit="分 / 代">
              再往前 5 代是 {signed((half.elo - before.elo) / (RECENT / 2))} 分 / 代
            </Kpi>
          )}
          <PublicRank d={d} />
        </dl>
      )}
      <figure className="gens-chart">
        <figcaption>
          <h3>天梯分走势</h3>
          <p>浅色带是约 95% 的误差范围；点一个点，看那一轮的战绩</p>
          {points.length > RECENT + 1 && (
            <Seg<"all" | "recent"> label="范围" value={range} options={[["all", "全部"], ["recent", `最近 ${RECENT} 代`]]} onChange={setRange} />
          )}
        </figcaption>
        <Chart id="c-checkpoints" spec={spec} height={340} selected={p.milestone} onSelect={onPick} />
      </figure>
      <div className="gens-vs">
        <section>
          <h3>第{int(p.milestone)}轮对各代</h3>
          <VersusList
            action="选中"
            rows={rivals.map(({ n, r }) => ({
              id: n.id, name: <>第{int(n.milestone)}轮</>, label: `第${n.milestone}轮`, t: tallyOf(r), expected: expected(p.elo - n.elo), onPick: () => onPick(n.milestone),
            }))}
          />
          <VersusKey />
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
            <p className="vs-key">横行对竖列的得分率（%）。<span><i className="tone win" />横行占优</span><span><i className="tone lose" />竖列占优</span>盘数越少颜色越浅</p>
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
