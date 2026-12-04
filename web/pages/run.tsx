// 训练线档案，分四个标签：棋力、训练、棋谱、资源。
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearch } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { api, ApiError, runQuery } from "../api";
import { gameSpec } from "../boards";
import { Chart, type ChartPoint, type ChartSeries, type ChartSpec, ema, tickCn } from "../components/chart";
import { GameSummary } from "../components/game-summary";
import { collectKifu, KifuCard } from "../components/kifu";
import { NoticeList } from "../components/notices";
import { demoData, isDemoId } from "../demo";
import { cnText, hours, int, money, parseJson, pct, ROLE, roundText } from "../format";
import { useMe, useOverview, usePoll, useTitle } from "../hooks";
import { checkpointHistory, ladderPools, type CheckpointHistory } from "../ladder";
import { recentMachines } from "../machine-timing";
import { demoMode, replay } from "../store";
import {
  anchorText,
  eloText,
  type RatedPoint,
  ruleShort,
  splitLossIsSynthetic,
  type StrengthSummary,
  summarize,
} from "../strength";
import type { RoundMetric, RunDetail, SampleGame } from "../types";
import { ActionButton, Ago, DemoChip, Facts, Measure, numeric, Seg, Stamp, Status, Table } from "../ui";

// ---------------------------------------------------------------- 曲线设置

const fmtP = (v: number) =>
  v >= 1e5 ? cnText(v) : v >= 100 ? int(v) : v === 0 ? "0" : Number(v.toPrecision(3)).toString();

interface Axis {
  name: string;
  value(m: RoundMetric): number;
  tick(v: number): string;
  read(v: number): ReactNode;
}
const AXES = {
  round: { name: "轮次", value: (m) => m.round, tick: int, read: (v) => `第${int(v)}轮` },
  evals: { name: "累计评估", value: (m) => m.total_evals, tick: tickCn, read: (v) => <Measure value={v} unit="次评估" /> },
  pflops: {
    name: "PetaFLOPs",
    value: (m) => m.total_flops / 1e15,
    tick: fmtP,
    read: (v) => <Measure value={fmtP(v)} unit="PFLOPs" />,
  },
} satisfies Record<string, Axis>;

interface Prefs {
  x: keyof typeof AXES;
  y: "linear" | "log";
  ema: "0" | "0.6" | "0.9";
}

function usePrefs() {
  const [prefs, setPrefs] = useState<Prefs>(() => ({
    x: "round",
    y: "linear",
    ema: "0",
    ...parseJson<Partial<Prefs>>(localStorage.getItem("tengen-chart"), {}),
  }));
  const update = (patch: Partial<Prefs>) => {
    const next = { ...prefs, ...patch };
    localStorage.setItem("tengen-chart", JSON.stringify(next));
    setPrefs(next);
  };
  return [prefs, update] as const;
}

const NO_FLOPS = "当前驱动未上报计算量，请改用轮次或累计评估作为横轴";
const missingFlops = (d: RunDetail, p: Prefs) =>
  p.x === "pflops" && d.metrics.length > 0 && !d.metrics.at(-1)!.total_flops;

const duration = (sec: number, minutes = false) =>
  minutes
    ? <Measure value={(sec / 60).toFixed(1)} unit="分钟" />
    : <Measure value={sec >= 10 ? int(sec) : String(Number(sec.toPrecision(2)))} unit="秒" />;
const f3 = (v: number) => v.toFixed(3);
const num3 = (v: number) => Number(v.toPrecision(3)).toString();

function Panel({
  id,
  title,
  now,
  legend,
  spec,
}: {
  id: string;
  title: string;
  now?: ReactNode;
  legend?: ReactNode;
  spec: ChartSpec;
}) {
  return (
    <figure className="panel">
      <figcaption>
        <h4>{title}</h4>
        <span className="panel-now num">{now}</span>
      </figcaption>
      <Chart id={id} spec={spec} />
      {legend && <div className="panel-legend">{legend}</div>}
    </figure>
  );
}

const DataTable = ({ head, rows }: { head: string[]; rows: (string | number)[][] }) =>
  rows.length ? (
    <details className="twin">
      <summary>查看数据表</summary>
      <Table head={head.map(numeric)}>
        {rows.map((r) => (
          <tr key={r[0]}>
            {r.map((c, i) => (
              <td key={i} className={i === 0 ? "num r" : "num r unit-text"}>
                {c}
              </td>
            ))}
          </tr>
        ))}
      </Table>
    </details>
  ) : null;

const wdl = (m: RatedPoint["match"], sep = " / ") =>
  m.wins === null ? "—" : [m.wins, m.draws, m.losses].join(sep);

// ---------------------------------------------------------------- 棋力

type Metric = "win" | "elo";
const CHECKPOINTS = "checkpoints";

const ladderScore = (elo: number, pm: number) => `${int(Math.round(elo))}${pm ? ` ± ${int(Math.round(pm))}` : ""}`;

function CheckpointStrength({
  d,
  history,
  picked,
  onPick,
}: {
  d: RunDetail;
  history: CheckpointHistory;
  picked: number | undefined;
  onPick(round: number): void;
}) {
  const { points, rule } = history;
  const latest = points.at(-1)!;
  const p = points.find((n) => n.milestone === picked) ?? latest;
  const i = points.indexOf(p);
  const e = d.evals.find((x) => x.milestone === p.milestone);
  const rivals = p.records
    .flatMap((r) => points.filter((n) => n.id === r.opponent).map((n) => ({ round: n.milestone, r })))
    .sort((a, b) => b.round - a.round);
  const spec: ChartSpec = {
    label: "历代权重天梯分",
    empty: "还没有评测结果",
    xFmt: int,
    xInt: true,
    yFmt: int,
    series: [
      {
        cls: "ink",
        dots: true,
        points: points.map((n) => ({
          x: n.milestone,
          y: n.elo,
          lo: n.elo - n.pm,
          hi: n.elo + n.pm,
        })),
      },
    ],
    marks: [{ x: latest.milestone, kind: "ring", text: "最新" }],
    tipTitle: (x) => `第${int(x)}轮`,
    tip: (x) => {
      const n = points.find((q) => q.milestone === x)!;
      return [
        { cls: "ink", name: "天梯分", value: ladderScore(n.elo, n.pm) },
        { name: "对局", value: <Measure value={int(n.games)} unit="盘" /> },
      ];
    },
  };
  return (
    <>
      <div className="strength">
        <Chart
          id="c-checkpoints"
          spec={spec}
          height={460}
          selected={p.milestone}
          onSelect={onPick}
        />
        <aside className="ev" aria-label="评测详情">
          <div className="ev-head">
            <h3 className="num">第{int(p.milestone)}轮</h3>
            {p === latest && <span className="tag">最新</span>}
            <span className="ev-step">
              <button
                className="btn small"
                aria-label="上一次评测"
                disabled={i === 0}
                onClick={() => onPick(points[i - 1].milestone)}
              >
                ←
              </button>
              <button
                className="btn small"
                aria-label="下一次评测"
                disabled={p === latest}
                onClick={() => onPick(points[i + 1].milestone)}
              >
                →
              </button>
            </span>
          </div>
          <p className="ev-win num">
            <b>{int(Math.round(p.elo))}</b>
            <span>± {int(Math.round(p.pm))} · {p.elo === 0 ? "起点" : "天梯分"}</span>
          </p>
          <dl className="ev-facts">
            {rule && (
              <div>
                <dt>规则</dt>
                <dd>{ruleShort(rule)}</dd>
              </div>
            )}
            <div>
              <dt>天梯对局</dt>
              <dd className="num"><Measure value={int(p.games)} unit="盘" /></dd>
            </div>
            {e?.completed_at && (
              <div>
                <dt>完成于</dt>
                <dd>
                  <Stamp t={e.completed_at} />
                </dd>
              </div>
            )}
          </dl>
          <h4 className="ev-rivals-head">对历代权重</h4>
          <ul className="ev-rivals">
            {rivals.map(({ round, r }) => (
              <li key={round} title={`${r.wins}胜 ${r.draws}和 ${r.losses}负`}>
                <button type="button" onClick={() => onPick(round)}>
                  <span className="num">第{int(round)}轮</span>
                  <span className="lad-bar" aria-hidden="true"><i style={{ width: pct(r.score) }} /></span>
                  <b className="num">{pct(r.score, 0)}</b>
                  <Measure value={int(r.games)} unit="盘" />
                </button>
              </li>
            ))}
          </ul>
        </aside>
      </div>
      <DataTable
        head={["轮次", "天梯分", "盘数"]}
        rows={points
          .toReversed()
          .map((n) => [
            `第${int(n.milestone)}轮`,
            ladderScore(n.elo, n.pm),
            int(n.games),
          ])}
      />
    </>
  );
}

function strengthSpec({ group, latest, strongest }: StrengthSummary, metric: Metric): ChartSpec {
  const points = group?.points ?? [];
  const find = (x: number) => points.find((p) => p.milestone === x)!; // 只会用画过的点回调
  const finite = (v: number) => (Number.isFinite(v) ? v : null);
  const same = latest && latest === strongest;
  const base = {
    xFmt: int,
    xInt: true,
    empty: "还没有评测结果",
    marks: [
      ...(strongest
        ? [{ x: strongest.milestone, kind: "seal" as const, text: same ? "最强，也是最新" : "最强" }]
        : []),
      ...(latest && !same ? [{ x: latest.milestone, kind: "ring" as const, text: "最新" }] : []),
    ],
    tipTitle: (x: number) => `第${x}轮`,
  };
  const tip = (x: number) => {
    const { rate: r, match: m } = find(x);
    const win = { value: pct(r.score), name: `胜率 ${pct(r.lo, 0)}–${pct(r.hi, 0)}` };
    const elo = { value: eloText(r), name: "Elo 分差" };
    return [
      { cls: "ink", ...(metric === "win" ? win : elo) },
      metric === "win" ? elo : win,
      { value: <Measure value={int(m.games)} unit="盘" />,
        name: m.wins === null ? "" : `${m.wins}胜 ${m.draws}和 ${m.losses}负` },
    ];
  };
  return metric === "win"
    ? {
        ...base,
        tip,
        label: "每次评测的胜率",
        yMin: 0,
        yMax: 1,
        yFmt: (v) => `${Math.round(v * 100)}%`,
        refLine: { y: 0.5, text: "五五开" },
        series: [
          {
            cls: "ink",
            dots: true,
            points: points.map((p) => ({
              x: p.milestone,
              y: p.rate.score,
              lo: p.rate.lo,
              hi: p.rate.hi,
              open: !p.confident,
            })),
          },
        ],
      }
    : {
        ...base,
        tip,
        label: "每次评测的 Elo 分差",
        yFmt: (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)),
        refLine: { y: 0, text: "与对手持平" },
        series: [
          {
            cls: "ink",
            dots: true,
            points: points.map(({ rate: r, confident, milestone }) => {
              // 全胜或全负没有点估计，画在能确定的那一侧
              const y = finite(r.bounded ? r.elo : r.score >= 1 ? r.eloLo : r.eloHi);
              return {
                x: milestone,
                y,
                lo: r.bounded ? r.eloLo : y,
                hi: r.bounded ? r.eloHi : y,
                open: !confident,
              };
            }),
          },
        ],
      };
}

/** 图旁边的评测详情：选中哪个点，就显示哪一轮。 */
function Evaluation({
  d,
  demo,
  p,
  summary,
  onPick,
  onAnchor,
}: {
  d: RunDetail;
  demo: boolean;
  p: RatedPoint;
  summary: StrengthSummary;
  onPick(milestone: number): void;
  onAnchor(key: string): void;
}) {
  const points = summary.group!.points;
  const i = points.indexOf(p);
  const e = d.evals.find((x) => x.milestone === p.milestone)!;
  const m = p.match;
  const samples = parseJson<SampleGame[]>(e.sample_games_json, []);
  const others = summary.groups.flatMap((g) => {
    const q = g !== summary.group && g.points.find((x) => x.milestone === p.milestone);
    return q ? [{ key: g.key, q }] : [];
  });
  const step = (to: number, text: string) => (
    <button
      type="button"
      className="btn small"
      aria-label={text}
      title={text}
      disabled={!points[to]}
      onClick={() => onPick(points[to].milestone)}
    >
      {to < i ? "←" : "→"}
    </button>
  );
  return (
    <aside className="ev" aria-label="评测详情">
      <div className="ev-head">
        <h3 className="num">第{p.milestone}轮</h3>
        {p === summary.strongest && <span className="tag best">最强</span>}
        {p === summary.latest && <span className="tag">最新</span>}
        {!p.confident && (
          <span className="tag" title="盘数太少或误差太大，不参与评最强">
            暂定
          </span>
        )}
        <span className="ev-step">
          {step(i - 1, "上一次评测")}
          {step(i + 1, "下一次评测")}
        </span>
      </div>
      <p className="ev-win num">
        <b>{pct(m.score)}</b>
        <span title="约 95% 的误差范围">
          {pct(p.rate.lo, 0)}–{pct(p.rate.hi, 0)}
        </span>
      </p>
      <dl className="ev-facts">
        {(
          [
            ["Elo 分差", eloText(p.rate)],
            ["战绩", m.wins === null ? <Measure value={int(m.games)} unit="盘" /> :
              <span className="unit-text">{m.wins}胜 {m.draws}和 {m.losses}负</span>],
            ["我方每步", m.our_budget && <Measure value={int(m.our_budget)} unit="次评估" />],
            ["对方每步", m.anchor_budget && <Measure value={int(m.anchor_budget)} unit="节点" />],
            ["评测", e.evaluator_owner],
            ["权重", e.checkpoint_key === null && "已清理"],
            ["完成于", e.completed_at && <Stamp t={e.completed_at} />],
          ] as [string, ReactNode][]
        ).map(
          ([k, v]) =>
            v && (
              <div key={k}>
                <dt>{k}</dt>
                <dd className="num">{v}</dd>
              </div>
            ),
        )}
      </dl>
      {samples.length > 0 && (
        <ul className="ev-games">
          {samples.map((record, n) => {
            const item = { game: d.run.game, record, arm: d.run.arm, milestone: e.milestone, at: e.completed_at, demo };
            return (
              <li key={record.game_id}>
                <GameSummary item={item} moves={record.moves?.length || record.moves_uci?.length || 0} />
                <button type="button" className="link" data-action="replay" onClick={() => replay.set(item)}>
                  回放第{n + 1}局
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {others.length > 0 && (
        <ul className="ev-others" aria-label="同一轮对其他对手">
          {others.map(({ key, q }) => (
            <li key={key}>
              <button type="button" onClick={() => onAnchor(key)}>
                <span className="unit-text">{anchorText(q.match)}</span>
                <b className="num">{pct(q.match.score)}</b>
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function Strength({ d, demo }: { d: RunDetail; demo: boolean }) {
  const { overview } = useOverview();
  const [anchor, setAnchor] = useState<string>();
  const [metric, setMetric] = useState<Metric>("win");
  const [picked, setPicked] = useState<number>();
  const summary = useMemo(() => summarize(d.evals, anchor), [d.evals, anchor]);
  const spec = useMemo(() => strengthSpec(summary, metric), [summary, metric]);
  const { groups, group, latest, strongest } = summary;
  const cluster = import.meta.env.DEV && demo ? demoData().overview : overview;
  const history = useMemo(() => {
    const run = {
      ...d.run,
      status:
        d.run.status === "archived" ? ("completed" as const) : d.run.status,
      ratings: d.evals,
    };
    const runs = [...(cluster?.runs ?? []).filter((r) => r.id !== run.id), run];
    return checkpointHistory(run, ladderPools(runs));
  }, [d.run, d.evals, cluster?.runs]);
  const checkpoints =
    history &&
    (!anchor || anchor === CHECKPOINTS || !group);
  const pending = d.evals.filter((e) => e.status !== "completed");
  const wait = pending.length
    ? pending.map((e) => (
        <p key={e.milestone} className="ev-wait">
          <span className="num">第{e.milestone}轮</span><Status s={e.status} />
        </p>
      ))
    : null;
  if (!checkpoints && (!group || !latest))
    return wait || <p className="quiet">还没有评测结果。</p>;
  const p =
    group?.points.find((x) => x.milestone === picked) ?? strongest ?? latest;
  return (
    <>
      <div className="controls">
        {groups.length + Number(Boolean(history)) > 1 ? (
          <label className="field inline">
            对手
            <select
              className="unit-text"
              value={checkpoints ? CHECKPOINTS : group?.key}
              onChange={(ev) => setAnchor(ev.target.value)}
            >
              {history && <option value={CHECKPOINTS}>历代权重</option>}
              {groups.toSorted((a, b) => a.match.anchor.localeCompare(b.match.anchor) || (a.match.anchor_budget ?? 0) - (b.match.anchor_budget ?? 0)).map((g) => (
                <option key={g.key} value={g.key}>
                  {anchorText(g.match)}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p className="run-vs unit-text">
            {checkpoints
              ? "历代权重"
              : group && `对 ${anchorText(group.match)}`}
          </p>
        )}
        {!checkpoints && (
          <Seg<Metric>
            label="纵轴"
            value={metric}
            options={[
              ["win", "胜率"],
              ["elo", "Elo 分差"],
            ]}
            onChange={setMetric}
          />
        )}
        {wait}
      </div>
      {checkpoints ? (
        <CheckpointStrength
          d={d}
          history={history}
          picked={picked}
          onPick={setPicked}
        />
      ) : (
        group &&
        p && (
          <>
            <div className="strength">
              <Chart
                id="c-strength"
                spec={spec}
                height={460}
                selected={p.milestone}
                onSelect={setPicked}
              />
              <Evaluation
                d={d}
                demo={demo}
                p={p}
                summary={summary}
                onPick={setPicked}
                onAnchor={setAnchor}
              />
            </div>
            <DataTable
              head={[
                "轮次",
                "盘数",
                "胜 / 和 / 负",
                "胜率",
                "误差范围",
                "Elo 分差",
              ]}
              rows={group.points
                .toReversed()
                .map((q) => [
                  `第${q.milestone}轮`,
                  int(q.match.games),
                  wdl(q.match),
                  pct(q.match.score),
                  `${pct(q.rate.lo)} – ${pct(q.rate.hi)}`,
                  eloText(q.rate),
                ])}
            />
          </>
        )
      )}
    </>
  );
}

// ---------------------------------------------------------------- 训练遥测

function telemetrySpecs(d: RunDetail, prefs: Prefs) {
  const ax: Axis = AXES[prefs.x];
  const ms = missingFlops(d, prefs) ? [] : d.metrics;
  const alpha = Number(prefs.ema);
  const xs = ms.map(ax.value);
  const at = (x: number) => ms[xs.indexOf(x)];
  const base = {
    xFmt: ax.tick,
    xInt: prefs.x !== "pflops",
    empty: missingFlops(d, prefs) ? NO_FLOPS : "学习节点完成第1轮后，这里会出现曲线",
    notes: d.notices.flatMap((n) => {
      const i = ms.findIndex((m) => m.round === n.round);
      return i < 0 ? [] : [{ x: xs[i], text: n.body.length > 48 ? `${n.body.slice(0, 48)}…` : n.body }];
    }),
    tipTitle: (x: number) => <>第{at(x).round}轮{prefs.x !== "round" && <> · {ax.read(x)}</>}</>,
  };
  const series = (values: number[], cls: string): ChartSeries => {
    const raw: ChartPoint[] = xs.map((x, i) => ({ x, y: values[i] }));
    if (!alpha) return { cls, points: raw };
    const smooth = ema(values, alpha);
    return { cls, points: xs.map((x, i) => ({ x, y: smooth[i] })), faint: raw };
  };
  const read = (s: ChartSeries, x: number) => f3(s.points.find((p) => p.x === x)?.y ?? NaN);
  const log = prefs.y === "log";

  const total = series(
    ms.map((m) => m.loss_total),
    "s1",
  );
  const policy = series(
    ms.map((m) => m.loss_policy),
    "s1",
  );
  const value = series(
    ms.map((m) => m.loss_value),
    "s2",
  );
  // 统一换算成同一个单位再取刻度，避免出现“33 分”这种不整的刻度
  const minutes = ms.some((m) => m.wall_sec >= 600);
  const wall = series(
    ms.map((m) => m.wall_sec / (minutes ? 60 : 1)),
    "s1",
  );
  const smoothed = alpha ? "（平滑后）" : "";

  const specs = {
    total: {
      ...base,
      label: "总损失",
      yLog: log,
      yFmt: num3,
      series: [total],
      tip: (x) => [
        ...(alpha ? [{ cls: "s1", value: read(total, x), name: "总损失（平滑后）" }] : []),
        { cls: "s1", value: f3(at(x).loss_total), name: "总损失" },
      ],
    },
    split: {
      ...base,
      label: "策略损失与价值损失",
      yLog: log,
      yMin: log ? undefined : 0,
      yFmt: num3,
      series: [policy, value],
      tip: (x) => [
        { cls: "s1", value: read(policy, x), name: `策略${smoothed}` },
        { cls: "s2", value: read(value, x), name: `价值${smoothed}` },
      ],
    },
    wall: {
      ...base,
      label: "每轮耗时",
      yMin: 0,
      yFmt: num3,
      series: [wall],
      tip: (x) => [{ cls: "s1", value: duration(at(x).wall_sec, minutes), name: "学习用时" }],
    },
    shards: {
      ...base,
      label: "每轮通过检查的棋谱批次",
      yMin: 0,
      yFmt: (v) => Number(v.toFixed(1)).toString(),
      series: [
        { cls: "s1", bars: ms.length <= 64, points: ms.map((m, i) => ({ x: xs[i], y: m.shards_ingested })) },
      ],
      tip: (x) => [
        { cls: "s1", value: <Measure value={at(x).shards_ingested} unit="批" />, name: "棋谱通过检查" },
        { value: <Measure value={at(x).rows_added} unit="个" />, name: "训练局面" },
      ],
    },
  } satisfies Record<string, ChartSpec>;
  return { ms, minutes, specs };
}

function Telemetry({
  d,
  prefs,
  setPrefs,
}: {
  d: RunDetail;
  prefs: Prefs;
  setPrefs(p: Partial<Prefs>): void;
}) {
  const { ms, minutes, specs } = useMemo(() => telemetrySpecs(d, prefs), [d, prefs]);
  const last = ms.at(-1);
  return (
    <>
      <div className="controls" id="r-controls">
        <Seg
          label="横轴"
          value={prefs.x}
          options={(["round", "evals", "pflops"] as const).map((k) => [k, AXES[k].name] as const)}
          onChange={(x) => setPrefs({ x })}
        />
        <Seg
          label="损失纵轴"
          value={prefs.y}
          options={[
            ["linear", "线性"],
            ["log", "对数"],
          ]}
          onChange={(y) => setPrefs({ y })}
        />
        <Seg
          label="平滑"
          value={prefs.ema}
          options={[
            ["0", "关"],
            ["0.6", "轻"],
            ["0.9", "重"],
          ]}
          onChange={(v) => setPrefs({ ema: v })}
        />
      </div>
      <div className="panels two-up">
        <Panel id="c-total" title="总损失" now={last && f3(last.loss_total)} spec={specs.total} />
        {/* 有的驱动只把总损失按固定比例拆开上报，这时两条曲线不含新信息，不画 */}
        {!splitLossIsSynthetic(ms) && (
          <Panel
            id="c-split"
            title="策略与价值损失"
            now={last && `${f3(last.loss_policy)} / ${f3(last.loss_value)}`}
            legend={
              last && (
                <>
                  <span>
                    <i className="key s1" />
                    策略
                  </span>
                  <span>
                    <i className="key s2" />
                    价值
                  </span>
                </>
              )
            }
            spec={specs.split}
          />
        )}
        <Panel
          id="c-wall"
          title={`每轮耗时（${minutes ? "分钟" : "秒"}）`}
          now={last && duration(last.wall_sec, minutes)}
          spec={specs.wall}
        />
        <Panel id="c-shards" title="每轮通过检查的棋谱" now={last && <Measure value={last.shards_ingested} unit="批" />} spec={specs.shards} />
      </div>
      <DataTable
        head={["轮次", "累计评估", "PFLOPs", "总损失", "策略", "价值", "耗时（秒）", "棋谱批次"]}
        rows={ms
          .slice(-60)
          .reverse()
          .map((m) => [
            m.round,
            cnText(m.total_evals),
            fmtP(m.total_flops / 1e15),
            f3(m.loss_total),
            f3(m.loss_policy),
            f3(m.loss_value),
            m.wall_sec.toFixed(1),
            m.shards_ingested,
          ])}
      />
    </>
  );
}

// ---------------------------------------------------------------- 用量与分片

const LEASE_END: Record<string, string> = {
  completed: "完成",
  failed: "失败",
  expired: "超时",
  cancelled: "取消",
  leased: "进行中",
};

const roundStages = [
  ["wait","等棋谱","s1"],["verify","校验","s2"],["train","学习","train"],["transfer","压缩传输","transfer"],["other","其他","other"],
] as const;
function RoundTiming({ d, demo }: { d: RunDetail; demo: boolean }) {
  const { overview } = useOverview();
  const points = d.metrics.filter(m => m.telemetry?.phases);
  const machines = recentMachines(d, (import.meta.env.DEV && demo ? demoData().overview : overview)?.nodes ?? []);
  const waits: Record<string, string> = {waiting_for_work:"暂时没有任务",enough_workers:"已有足够机器",no_active_runs:"没有训练线运行",too_many_active_leases:"同时执行的任务已满"};
  const units = { actor: "评估", learner: "步", evaluator: "盘" };
  if (!points.length && !machines.length) return null;
  const bases=points.map(()=>0);
  return <>
    {points.length>0 && <Panel id="round-timings" title="每轮用时（秒）" legend={
      roundStages.map(([,name,cls]) => <span key={cls}><i className={`key ${cls}`} />{name}</span>)
    } spec={{
      label:"每轮用时（秒）",empty:"暂无用时记录",xFmt:int,yFmt:num3,xInt:true,yMin:0,
      series:roundStages.map(([k,,cls])=>({cls,bars:true,points:points.map((m,i)=>{
        const value=m.telemetry!.phases![k],base=bases[i];bases[i]+=value??0;
        return {x:m.round,base,y:value===null?null:bases[i]};
      })})),tipTitle:x=>`第${x}轮`,tip:x=>roundStages.map(([k,name,cls])=>{
        const v=points.find(m=>m.round===x)!.telemetry!.phases![k];return {cls,name,value:v===null?"—":duration(v)};
      }),
    }}/>}
    {machines.length > 0 && <Table head={["机器", "当前任务", numeric("最近速度"), numeric("近十轮平均忙碌时间占比"), "近十轮等待"]}>
      {machines.map(n => <tr key={n.id}>
        <td>{n.name}</td>
        <td>{n.task ?? (n.role ? `${n.active ? "" : "最近："}${ROLE[n.role]}` : "—")}</td>
        <td className="num r">{n.rate === null || !n.role ? "—" :
          <Measure value={String(Number(n.rate.toPrecision(3)))} unit={`${units[n.role]}/秒`} />}</td>
        <td className="num r">{n.busy === null ? "—" : `${n.busy.toFixed(1)}%`}</td>
        <td>{n.waitSec === null ? "暂无记录" : n.waitSec === 0 ? "没有等待" :
          <>{duration(n.waitSec)}{n.busy === null ? "" : `（${(100 - n.busy).toFixed(1)}%）`} · {waits[n.reason ?? ""] ?? "原因未记录"}</>}</td>
      </tr>)}
    </Table>}
  </>;
}

function Usage({ d, demo }: { d: RunDetail; demo: boolean }) {
  const { run: r, usage: u } = d;
  const newRows = r.total_rows - (r.import_rows ?? 0);
  const newSamples = r.total_samples_trained - (r.import_samples ?? 0);
  const wasted = u.breakdown.filter((b) => b.status === "failed" || b.status === "expired");
  const supply = d.supply;
  return (
    <div className="usage">
      <div className="usage-facts">
        <h3>任务用时与花费</h3>
        <Facts items={[
          ["累计任务用时", <Measure value={hours(u.lease_seconds)} unit="小时" />],
          ["估算花费", u.cost.estimated === null
            ? "未设单价"
            : <>{money(u.cost.estimated, u.cost.currency)}{u.cost.unpriced_seconds ? <span className="quiet">（另有 {hours(u.cost.unpriced_seconds)} 小时未定价）</span> : null}</>],
          ["失败与超时", <><Measure value={int(wasted.reduce((a, b) => a + b.leases, 0))} unit="次" /> · <Measure value={hours(wasted.reduce((a, b) => a + b.seconds, 0))} unit="小时" /></>],
          ["累计计算量", <Measure value={fmtP(r.total_flops / 1e15)} unit="PFLOPs" />],
        ]} />
        {supply && <>
          <h3>待用棋谱</h3>
          <Facts items={[
            ["待学习", <Measure value={int(supply.pending_rows)} unit="个局面" />],
            ["正在生成", <>约<Measure value={int(supply.in_flight_rows)} unit="个局面" /></>],
            ["预备上限", <Measure value={int(supply.limit_rows)} unit="个局面" />],
            ["每批棋谱用时", supply.shard_seconds ? <>约{duration(supply.shard_seconds)}</> : "待实测"],
          ]} />
        </>}
        <h3>自对弈与学习</h3>
        <Facts items={[
          ["累计评估", <Measure value={r.total_evals} unit="次" />],
          ["自对弈棋局", <Measure value={r.total_games} unit="盘" />],
          ["训练局面", <Measure value={r.total_rows} unit="个" />],
          ["每轮学习", <Measure value={int(r.samples_per_round)} unit="个局面" />],
          ["新局面计划学习", <Measure value={r.reuse} unit="遍" />],
          ["新局面平均学了", newRows ? <><Measure value={(newSamples / newRows).toFixed(2)} unit="遍" />{r.import_round ? `（第${r.import_round + 1}轮起）` : ""}</> : "—"],
          ["每轮学习用时", supply?.round_seconds ? <>约{duration(supply.round_seconds)}</> : "待实测"],
          ["旧模型可用范围", <>最多落后<Measure value={r.max_model_lag_rounds} unit="轮" /></>],
        ]} />
      </div>
      <RoundTiming d={d} demo={demo} />
      {!!u.by_gpu?.length && (
        <div>
          <h4>按显卡用时与花费{u.cost.basis ? <span className="quiet"> · {u.cost.basis}</span> : null}</h4>
          <Table head={["显卡", numeric("任务数"), numeric("时长（小时）"), numeric("单价 / 时"), numeric("估算花费")]}>
            {u.by_gpu.map((g) => (
              <tr key={g.gpu_name || "__unknown__"}>
                <td>{g.gpu_name || "历史未分卡"}</td>
                <td className="num r">{int(g.leases)}</td>
                <td className="num r">{hours(g.seconds)}</td>
                <td className="num r">{g.rate === null ? "未设" : money(g.rate, u.cost.currency)}</td>
                <td className="num r">{g.estimated === null ? "—" : money(g.estimated, u.cost.currency)}</td>
              </tr>
            ))}
          </Table>
        </div>
      )}
      <div className="two">
        <div>
          <h4>按任务类型</h4>
          <Table head={["类型", "结果", numeric("次数"), numeric("时长（小时）")]}>
            {u.breakdown.map((b) => (
              <tr key={b.role + b.status}>
                <td>{ROLE[b.role]}</td>
                <td>{LEASE_END[b.status] ?? b.status}</td>
                <td className="num r">{int(b.leases)}</td>
                <td className="num r">{hours(b.seconds)}</td>
              </tr>
            ))}
            {!u.breakdown.length && (
              <tr>
                <td colSpan={4} className="quiet">
                  还没有任务
                </td>
              </tr>
            )}
          </Table>
        </div>
        <div>
          <h4>正在进行</h4>
          {d.active_leases.length ? (
            <ul className="plain-list">
              {d.active_leases.map((l) => (
                <li key={l.id}>
                  <b>{ROLE[l.role]}</b>
                  <span>{l.node_name}</span>
                  <span className="num">
                    {l.role === "evaluator" ? `评测第${l.milestone}轮` : `第${l.model_round}轮`}
                    {l.last_sps > 0 && ` · ${int(l.last_sps)}/秒`}
                  </span>
                  <Ago t={l.leased_at} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="quiet">当前没有节点在执行这条线的任务。</p>
          )}
        </div>
      </div>
    </div>
  );
}

const Q_REASON: Record<string, string> = {
  stale_model_lag: "所用模型太旧",
  stale_on_arrival: "送达时模型已过期",
  rejected_by_learner: "学习节点校验未通过",
};

const Shards = ({ d }: { d: RunDetail }) =>
  d.recent_shards.length ? (
    <Table head={["机器", numeric("模型轮次"), numeric("评估"), numeric("对局"), numeric("局面"), "状态", numeric("送达")]}>
      {d.recent_shards.slice(0, 15).map((s) => (
        <tr key={s.id} title={s.id}>
          <td>{s.node_name || "—"}</td>
          <td className="num r">{s.model_round}</td>
          <td className="num r"><Measure value={s.evals_spent} /></td>
          <td className="num r">{int(s.games_count)}</td>
          <td className="num r">{int(s.rows_count)}</td>
          <td>
            <Status s={s.status} label={s.status === "pending" ? "待学习" : undefined} />{" "}
            <span className="quiet num">
              {s.quarantine_reason
                ? (Q_REASON[s.quarantine_reason] ?? s.quarantine_reason)
                : s.consumed_in_round && `用于第${s.consumed_in_round}轮`}
            </span>
          </td>
          <td className="r">
            <Ago t={s.created_at} />
          </td>
        </tr>
      ))}
    </Table>
  ) : (
    <p className="quiet">还没有收到棋谱。</p>
  );

// ---------------------------------------------------------------- 页面

export const setRunStatus = (id: string, status: string) =>
  api(`/api/v1/admin/runs/${encodeURIComponent(id)}`, { method: "PATCH", body: { status } });

const TABS = [
  [undefined, "棋力"],
  ["train", "训练"],
  ["games", "棋谱"],
  ["usage", "资源"],
] as const;
export type RunTab = (typeof TABS)[number][0];

function Train({ d }: { d: RunDetail }) {
  const [prefs, setPrefs] = usePrefs();
  return (
    <>
      <Telemetry d={d} prefs={prefs} setPrefs={setPrefs} />
      {d.notices.length > 0 && (
        <>
          <h2 className="tab-h">公告</h2>
          <NoticeList notices={d.notices} withRun={false} />
        </>
      )}
    </>
  );
}

function Games({ d, demo }: { d: RunDetail; demo: boolean }) {
  const items = useMemo(() => collectKifu([d]), [d]);
  return items.length ? (
    <ul className="kifus">
      {items.map((it) => (
        <KifuCard key={it.record.game_id} it={it} demo={demo} />
      ))}
    </ul>
  ) : (
    <p className="quiet">还没有棋谱。</p>
  );
}

function Archive({ d, demo }: { d: RunDetail; demo: boolean }) {
  const { isAdmin } = useMe();
  const { tab } = useSearch({ from: "/runs/$id" });
  const r = d.run;
  const game = gameSpec(r.game)?.name ?? r.game;
  useTitle(r.title);
  return (
    <>
      <div className="run-head" id="r-head">
        <p className="crumb">
          <Link to="/">实况</Link>{!r.title.includes(game.replace(/^中国/, "")) && ` / ${game}`}
        </p>
        <div className="run-head-row">
          <h1>
            {r.title}
            {demo && <DemoChip />}
          </h1>
          <div className="run-head-act">
            <Status s={r.status} />
            <b className="num">{roundText(r)}</b>
            <span>
              始于 <Stamp t={r.created_at} />
            </span>
            {isAdmin && !demo && !(r.import_round && !r.latest_actor_model_sha256) && (r.status === "active" || r.status === "paused") && (
              <ActionButton run={() => setRunStatus(r.id, r.status === "active" ? "paused" : "active")}>
                {r.status === "active" ? "暂停训练" : "恢复训练"}
              </ActionButton>
            )}
          </div>
        </div>
        <nav className="tabs" aria-label="训练线档案">
          {TABS.map(([key, text]) => (
            <Link
              key={text}
              to="/runs/$id"
              params={{ id: r.id }}
              search={key ? { tab: key } : {}}
              replace
              resetScroll={false}
              activeOptions={{ exact: true, includeSearch: true }}
            >
              {text}
            </Link>
          ))}
        </nav>
      </div>
      <div className="tab-body">
        {tab === "train" ? (
          <Train d={d} />
        ) : tab === "games" ? (
          <Games d={d} demo={demo} />
        ) : tab === "usage" ? (
          <>
            <Usage d={d} demo={demo} />
            <h2 className="tab-h">最近收到的棋谱</h2>
            <Shards d={d} />
            <details className="twin">
              <summary>技术信息</summary>
              <Facts items={[["模型名称", r.arm], ["模型校验值", r.latest_actor_model_sha256 || "—"], ["档案编号", r.id]]} />
            </details>
          </>
        ) : (
          <Strength d={d} demo={demo} />
        )}
      </div>
    </>
  );
}

export function RunPage() {
  const { id } = useParams({ from: "/runs/$id" });
  const demo = import.meta.env.DEV && isDemoId(id);
  // 打开示例档案的链接等于进入示例模式，打开真实档案则退出
  useEffect(() => demoMode.set(demo), [demo]);
  const poll = usePoll();
  const q = useQuery({ ...runQuery(id), enabled: !demo, refetchInterval: poll });
  const d = import.meta.env.DEV && demo ? demoData().details[id] : q.data;
  if (d) return <Archive key={id} d={d} demo={demo} />;
  if (!demo && q.isPending) return <p className="quiet loading">正在加载档案…</p>;
  const missing = demo || (q.error instanceof ApiError && q.error.status === 404);
  return (
    <div className="empty missing">
      <h3>{missing ? "找不到这条训练线" : "加载训练线失败"}</h3>
      <p>{missing ? "这条训练线不存在，可能链接有误。" : q.error?.message}</p>
      <p className="btn-row">
        <Link className="btn" to="/">
          返回首页
        </Link>
      </p>
    </div>
  );
}
