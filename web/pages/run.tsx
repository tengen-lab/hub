// 训练线档案，分四个标签：棋力、训练、棋谱、资源。
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearch } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { api, ApiError, runQuery } from "../api";
import { gameSpec } from "../boards";
import { Chart, type ChartPoint, type ChartSeries, type ChartSpec, ema, tickCn } from "../components/chart";
import { GameSummary } from "../components/game-summary";
import { collectKifu, type Kifu, KifuCard } from "../components/kifu";
import { NoticeList } from "../components/notices";
import { RunUsage } from "../components/run-usage";
import { demoData, isDemoId } from "../demo";
import { cnText, fmtP, int, parseJson, pct, roundText, STATUS } from "../format";
import { useMe, useOverview, usePoll, useTitle } from "../hooks";
import { CheckpointStrength } from "../components/checkpoint-strength";
import { checkpointHistory, ladderPools } from "../ladder";
import { demoMode, replay } from "../store";
import {
  anchorText,
  eloText,
  type RatedPoint,
  splitLossIsSynthetic,
  type StrengthSummary,
  summarize,
} from "../strength";
import type { RoundMetric, RunDetail, SampleGame } from "../types";
import { ActionButton, DataTable, DemoChip, Measure, Seg, Stamp, Status } from "../ui";

// ---------------------------------------------------------------- 曲线设置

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

const wdl = (m: RatedPoint["match"], sep = " / ") =>
  m.wins === null ? "—" : [m.wins, m.draws, m.losses].join(sep);

// ---------------------------------------------------------------- 棋力

type Metric = "win" | "elo";
const CHECKPOINTS = "checkpoints";
/** 正常推进的评测画进度条；要人处理的写明状态 */
const ROUTINE = new Set(["pending", "running", "awaiting_verification", "verifying"]);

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
    ? pending.map((e) => {
        const job = d.active_leases.find((l) => l.task_kind === "eval_milestone" && l.milestone === e.milestone);
        // 五子棋每组开局按三种规则各下一遍，总盘数另算，这里只报已下的
        const total = gameSpec(d.run.game)?.kind === "gomoku" ? null : job?.opening_games;
        const done = e.status === "pending" ? 0 : e.status === "running" ? (total && job ? Math.min(1, job.last_games_done / total) : 0) : 1;
        const text = `${STATUS[e.status]?.[0] ?? e.status}${job && job.last_games_done > 0 ? `，已下 ${int(job.last_games_done)}${total ? ` / ${int(total)}` : ""} 盘` : ""}`;
        return (
          <p key={e.milestone} className={`ev-wait is-${e.status}`} title={text}>
            <span className="num">第{e.milestone}轮</span>
            {ROUTINE.has(e.status)
              ? <span className="ev-bar" role="img" aria-label={text}><i style={{ width: `${done * 100}%` }} /></span>
              : <Status s={e.status} />}
          </p>
        );
      })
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
  } satisfies Record<string, ChartSpec>;
  return { ms, specs };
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
  const { ms, specs } = useMemo(() => telemetrySpecs(d, prefs), [d, prefs]);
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
  const rounds = useMemo(() => {
    const by = new Map<number, Kifu[]>();
    for (const it of collectKifu([d])) by.set(it.milestone, [...(by.get(it.milestone) ?? []), it]);
    return by;
  }, [d]);
  if (!rounds.size) return <p className="quiet">还没有棋谱。</p>;
  return [...rounds].map(([milestone, items]) => (
    <section className="round-games" key={milestone}>
      <h3><span className="num">第{int(milestone)}轮</span><Stamp t={items[0].at} /></h3>
      <ul className="kifus">
        {items.map((it) => <KifuCard key={it.record.game_id} it={it} demo={demo} />)}
      </ul>
    </section>
  ));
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
          <RunUsage d={d} />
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
