// 训练线档案：棋力、曲线工作台、公告、里程碑与棋谱、用量。
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { api, ApiError, runQuery } from "../api";
import { gameSpec } from "../boards";
import { Chart, type ChartPoint, type ChartSeries, type ChartSpec, ema, tickCn } from "../components/chart";
import { NoticeList } from "../components/notices";
import { DualStatus, Spine, SpineLegend } from "../components/rating";
import { resultText } from "../components/theater";
import { demoData, isDemoId } from "../demo";
import { cnText, hours, int, money, parseJson, pct, ROLE } from "../format";
import { useMe, usePoll, useTitle } from "../hooks";
import { demoMode, replay } from "../store";
import {
  anchorText,
  caveats,
  eloText,
  rate,
  type RatedPoint,
  splitLossIsSynthetic,
  type StrengthSummary,
  summarize,
} from "../strength";
import type { RatedRun, RoundMetric, RunDetail, SampleGame } from "../types";
import { ActionButton, Ago, DemoChip, Facts, Section, Seg, Stamp, Status, Table } from "../ui";

// ---------------------------------------------------------------- 曲线设置

const fmtP = (v: number) =>
  v >= 1e5 ? cnText(v) : v >= 100 ? int(v) : v === 0 ? "0" : Number(v.toPrecision(3)).toString();

interface Axis {
  name: string;
  value(m: RoundMetric): number;
  tick(v: number): string;
  read(v: number): string;
}
const AXES = {
  round: { name: "轮次", value: (m) => m.round, tick: int, read: (v) => `第 ${int(v)} 轮` },
  evals: { name: "累计评估", value: (m) => m.total_evals, tick: tickCn, read: (v) => `${cnText(v)} 次评估` },
  pflops: {
    name: "PetaFLOPs",
    value: (m) => m.total_flops / 1e15,
    tick: fmtP,
    read: (v) => `${fmtP(v)} PFLOPs`,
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

const duration = (sec: number) =>
  sec >= 600
    ? `${(sec / 60).toFixed(1)} 分钟`
    : sec >= 10
      ? `${int(sec)} 秒`
      : `${Number(sec.toPrecision(2))} 秒`;
const f3 = (v: number) => v.toFixed(3);
const num3 = (v: number) => Number(v.toPrecision(3)).toString();

function Panel({
  id,
  title,
  now,
  legend,
  height,
  spec,
  children,
}: {
  id: string;
  title: string;
  now?: string;
  legend?: ReactNode;
  height?: number;
  spec: ChartSpec;
  children: ReactNode;
}) {
  return (
    <figure className="panel">
      <figcaption>
        <h4>{title}</h4>
        <span className="panel-now num">{now}</span>
      </figcaption>
      <div className="panel-legend">{legend}</div>
      <Chart id={id} spec={spec} height={height} />
      <p className="explain">{children}</p>
    </figure>
  );
}

const DataTable = ({ head, rows }: { head: string[]; rows: (string | number)[][] }) =>
  rows.length ? (
    <details className="twin">
      <summary>查看数据表</summary>
      <Table head={head}>
        {rows.map((r) => (
          <tr key={r[0]}>
            {r.map((c, i) => (
              <td key={i} className="num">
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

// ---------------------------------------------------------------- 棋力曲线

function strengthSpecs(d: RunDetail, summary: StrengthSummary, prefs: Prefs): [ChartSpec, ChartSpec] {
  const ax: Axis = AXES[prefs.x];
  const byRound = new Map(d.metrics.map((m) => [m.round, m]));
  const pts = (missingFlops(d, prefs) ? [] : (summary.group?.points ?? [])).flatMap((p) => {
    const m = byRound.get(p.milestone);
    return m ? [{ p, x: ax.value(m) }] : [];
  });
  const mark = (pt: RatedPoint | null, kind: "ring" | "seal") => {
    const q = pt && pts.find((z) => z.p.milestone === pt.milestone);
    return q ? [{ x: q.x, kind }] : [];
  };
  // 图表只会用画过的点回调，必定找得到
  const find = (x: number) => pts.find((q) => q.x === x)!.p;
  const base = {
    xFmt: ax.tick,
    xInt: prefs.x !== "pflops",
    marks: [...mark(summary.latest, "ring"), ...mark(summary.strongest, "seal")],
    empty: missingFlops(d, prefs) ? NO_FLOPS : "第一个里程碑评测完成后，这里会出现曲线",
    tipTitle: (x: number) => `第 ${find(x).milestone} 轮里程碑`,
  };
  const finite = (v: number) => (Number.isFinite(v) ? v : null);
  return [
    {
      ...base,
      label: "各里程碑胜率",
      yMin: 0,
      yMax: 1,
      yFmt: (v) => `${Math.round(v * 100)}%`,
      refLine: { y: 0.5, text: "五五开" },
      series: [
        {
          cls: "ink",
          dots: true,
          points: pts.map(({ p, x }) => ({
            x,
            y: p.rate.score,
            lo: p.rate.lo,
            hi: p.rate.hi,
            open: !p.confident,
          })),
        },
      ],
      tip: (x) => {
        const p = find(x);
        const m = p.match;
        return [
          { cls: "ink", value: pct(p.rate.score), name: `${pct(p.rate.lo, 0)} – ${pct(p.rate.hi, 0)}` },
          {
            value: `${int(m.games)} 盘`,
            name: m.wins === null ? "" : `${m.wins} 胜 ${m.draws} 和 ${m.losses} 负`,
          },
        ];
      },
    },
    {
      ...base,
      label: "各里程碑 Elo 分差",
      yFmt: (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)),
      refLine: { y: 0, text: "与对手持平" },
      series: [
        {
          cls: "ink",
          dots: true,
          points: pts.map(({ p: { rate: r, confident }, x }) => {
            // 全胜或全负没有点估计，画在能确定的那一侧
            const y = finite(r.bounded ? r.elo : r.score >= 1 ? r.eloLo : r.eloHi);
            return { x, y, lo: r.bounded ? r.eloLo : y, hi: r.bounded ? r.eloHi : y, open: !confident };
          }),
        },
      ],
      tip: (x) => {
        const p = find(x);
        return [
          {
            cls: "ink",
            value: eloText(p.rate),
            name: p.rate.bounded
              ? "Elo 分差"
              : p.rate.score >= 1
                ? "全胜，只能给出下限"
                : "全负，只能给出上限",
          },
          { value: `${int(p.match.games)} 盘`, name: p.confident ? "可信" : "对局太少或误差太大" },
        ];
      },
    },
  ];
}

function Strength({
  d,
  run,
  summary,
  onPick,
  prefs,
}: {
  d: RunDetail;
  run: RatedRun;
  summary: StrengthSummary;
  onPick(key: string): void;
  prefs: Prefs;
}) {
  const { groups, group } = summary;
  const [win, elo] = useMemo(() => strengthSpecs(d, summary, prefs), [d, summary, prefs]);
  return (
    <>
      {groups.length > 1 ? (
        <label className="field inline">
          参照对手{" "}
          <select value={group?.key} onChange={(ev) => onPick(ev.target.value)}>
            {groups.map((g) => (
              <option key={g.key} value={g.key}>
                {anchorText(g.match)}（{g.points.length} 次评测）
              </option>
            ))}
          </select>
        </label>
      ) : (
        group && <p className="run-vs">参照对手：{anchorText(group.match)}</p>
      )}
      <div className="strength-grid">
        <DualStatus run={run} summary={summary} />
        <div className="caveats">
          <h4>注意事项</h4>
          <ul>
            {caveats(summary.strongest || summary.latest).map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
      </div>
      <div className="panels two-up">
        <Panel id="c-win" title="对阵胜率" height={250} spec={win}>
          横线表示五五开，竖线为误差范围，空心点表示对局太少或误差过大、暂不参评。方印是最强可信权重，圆圈是最近一次评测。
        </Panel>
        <Panel id="c-elo" title="Elo 分差" height={250} spec={elo}>
          由同一组胜率换算而来，0 表示与对手实力相当；全胜或全负时只标出可确定的下限或上限。
        </Panel>
      </div>
      <DataTable
        head={["里程碑", "盘数", "胜 / 和 / 负", "胜率", "胜率区间", "Elo 分差", "可信"]}
        rows={(group?.points ?? [])
          .toReversed()
          .map((p) => [
            `第 ${p.milestone} 轮`,
            int(p.match.games),
            wdl(p.match),
            pct(p.match.score),
            `${pct(p.rate.lo)} – ${pct(p.rate.hi)}`,
            eloText(p.rate),
            p.confident ? "是" : "否",
          ])}
      />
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
    empty: missingFlops(d, prefs) ? NO_FLOPS : "学习节点完成第 1 轮后，这里会出现曲线",
    notes: d.notices.flatMap((n) => {
      const i = ms.findIndex((m) => m.round === n.round);
      return i < 0 ? [] : [{ x: xs[i], text: n.body.length > 48 ? `${n.body.slice(0, 48)}…` : n.body }];
    }),
    tipTitle: (x: number) => `第 ${at(x).round} 轮${prefs.x === "round" ? "" : ` · ${ax.read(x)}`}`,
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
      tip: (x) => [{ cls: "s1", value: duration(at(x).wall_sec), name: `第 ${at(x).round} 轮学习耗时` }],
    },
    shards: {
      ...base,
      label: "每轮吸收的棋谱分片",
      yMin: 0,
      yFmt: (v) => Number(v.toFixed(1)).toString(),
      series: [
        { cls: "s1", bars: ms.length <= 64, points: ms.map((m, i) => ({ x: xs[i], y: m.shards_ingested })) },
      ],
      tip: (x) => [
        { cls: "s1", value: String(at(x).shards_ingested), name: "个分片" },
        { value: cnText(at(x).rows_added), name: "个训练局面" },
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
      <p className="sec-note">
        以下是训练过程中的内部指标，只反映训练是否正常，不代表棋力变强。横轴切换对上方棋力曲线同样生效；顶部小三角标出了公告对应的轮次。
      </p>
      <div className="panels two-up">
        <Panel id="c-total" title="总损失" now={last && f3(last.loss_total)} spec={specs.total}>
          模型在训练数据上的总误差。通常先快后慢地下降；更换开局库或调整超参后会先升高再回落。
        </Panel>
        <Panel
          id="c-split"
          title="策略损失与价值损失"
          now={last && `${f3(last.loss_policy)} / ${f3(last.loss_value)}`}
          legend={
            last && (
              <>
                <span>
                  <i className="key s1" />
                  策略：下一手猜得准不准
                </span>
                <span>
                  <i className="key s2" />
                  价值：输赢判断得准不准
                </span>
              </>
            )
          }
          spec={specs.split}
        >
          把总误差拆成“下一手”和“输赢”两部分，看哪一部分还在进步。
          {splitLossIsSynthetic(ms) && (
            <span className="warn-text">
              注意：当前驱动未分别统计两项损失，而是把总损失按 7 : 3 固定拆分上报，这两条曲线不反映各自变化。
            </span>
          )}
        </Panel>
        <Panel
          id="c-wall"
          title="每轮学习耗时"
          now={last && duration(last.wall_sec)}
          legend={last && `纵轴单位：${minutes ? "分钟" : "秒"}`}
          spec={specs.wall}
        >
          学习节点跑完一轮所用的时间。突然变长通常是机器被抢占，或棋谱分片还没送到。
        </Panel>
        <Panel
          id="c-shards"
          title="每轮吸收的棋谱分片"
          now={last && `${last.shards_ingested} 个`}
          spec={specs.shards}
        >
          每轮吸收的自对弈棋谱分片数。长期偏低说明对弈节点不够，学习节点在等棋谱。
        </Panel>
      </div>
      <DataTable
        head={["轮次", "累计评估", "PFLOPs", "总损失", "策略", "价值", "耗时（秒）", "分片"]}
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

// ---------------------------------------------------------------- 里程碑

const EVALS_SHOWN = 6;

function Milestones({ d, demo }: { d: RunDetail; demo: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const all = d.evals.toReversed();
  if (!all.length)
    return (
      <p className="quiet">还没有里程碑。每 {d.run.milestone_interval} 轮会保存一次检查点并派发给评测节点。</p>
    );
  return (
    <>
      <Table head={["里程碑", "状态", "对手 · 胜率 · Elo 分差", "总盘数", "评测人", "完成时间", "样局回放"]}>
        {(showAll ? all : all.slice(0, EVALS_SHOWN)).map((e) => {
          const samples = parseJson<SampleGame[]>(e.sample_games_json, []);
          const games = e.matches.reduce((a, m) => a + m.games, 0);
          return (
            <tr key={e.milestone}>
              <td className="num">第 {e.milestone} 轮</td>
              <td>
                <Status s={e.status} />
              </td>
              <td>
                {e.matches.map((m) => (
                  <div className="ms-match" key={anchorText(m)}>
                    <span>{anchorText(m)}</span>
                    <b className="num">{pct(m.score)}</b>
                    <span className="num">{eloText(rate(m))}</span>
                  </div>
                ))}
                {!e.matches.length && (
                  <span className="quiet">{e.status === "completed" ? "评测报告中没有可用的对局" : "—"}</span>
                )}
              </td>
              <td className="num">{games ? int(games) : "—"}</td>
              <td>{e.evaluator_owner || "—"}</td>
              <td>
                <Stamp t={e.completed_at} />
              </td>
              <td className="btns">
                {samples.map((g, i) => (
                  <button
                    key={i}
                    type="button"
                    className="btn small"
                    data-action="replay"
                    onClick={() =>
                      replay.set({
                        game: d.run.game,
                        record: g,
                        eyebrow: `第 ${e.milestone} 轮里程碑评测`,
                        title: d.run.title,
                        demo,
                      })
                    }
                  >
                    第 {i + 1} 局 · {resultText(g)} ·{" "}
                    {Math.max(g.moves?.length ?? 0, g.moves_uci?.length ?? 0)} 手
                  </button>
                ))}
                {!samples.length && <span className="quiet">无</span>}
              </td>
            </tr>
          );
        })}
      </Table>
      {all.length > EVALS_SHOWN && (
        <p className="btn-row">
          <button type="button" className="btn small" onClick={() => setShowAll(!showAll)}>
            {showAll ? "只看最近几次" : `显示全部 ${all.length} 个里程碑`}
          </button>
        </p>
      )}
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

function Usage({ d }: { d: RunDetail }) {
  const { run: r, usage: u } = d;
  const wasted = u.breakdown.filter((b) => b.status === "failed" || b.status === "expired");
  return (
    <>
      <Facts
        items={[
          ["任务占用时长", `${hours(u.lease_seconds)} 小时`],
          ["估算花费", u.cost.estimated === null ? "未设单价" : money(u.cost.estimated, u.cost.currency)],
          [
            "失败与超时",
            `${int(wasted.reduce((a, b) => a + b.leases, 0))} 次 · ${hours(wasted.reduce((a, b) => a + b.seconds, 0))} 小时`,
          ],
          ["累计评估", `${cnText(r.total_evals)} 次`],
          ["自对弈棋局", `${cnText(r.total_games)} 盘`],
          ["训练局面", `${cnText(r.total_rows)} 个`],
          ["累计计算量", `${fmtP(r.total_flops / 1e15)} PFLOPs`],
          ["每轮评估次数", cnText(r.evals_per_round)],
          ["每轮分片数", r.shards_per_round],
          ["允许权重落后", `${r.max_model_lag_rounds} 轮`],
          ["当前权重校验", (r.latest_actor_model_sha256 || "—").slice(0, 12)],
          ["档案编号", r.id],
        ]}
      />
      <p className="sec-note">
        此处时长由 Hub 按任务领取到结束计时，包含下载上传以及失败、超时的任务；首页的 GPU
        用时则是各节点自行上报的耗时之和，两者统计口径不同，不必相等。
      </p>
      <div className="two">
        <div>
          <h4>按任务类型</h4>
          <Table head={["类型", "结果", "次数", "时长（小时）"]}>
            {u.breakdown.map((b) => (
              <tr key={b.role + b.status}>
                <td>{ROLE[b.role]}</td>
                <td>{LEASE_END[b.status] ?? b.status}</td>
                <td className="num">{int(b.leases)}</td>
                <td className="num">{hours(b.seconds)}</td>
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
                    {l.milestone ? `评测第 ${l.milestone} 轮` : `第 ${l.model_round} 轮`}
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
    </>
  );
}

const Q_REASON: Record<string, string> = {
  stale_model_lag: "所用权重太旧",
  stale_on_arrival: "送达时权重已过期",
  rejected_by_learner: "学习节点校验未通过",
};

const Shards = ({ d }: { d: RunDetail }) =>
  d.recent_shards.length ? (
    <Table head={["分片", "节点", "所用权重", "评估", "对局", "局面", "状态", "送达"]}>
      {d.recent_shards.slice(0, 15).map((s) => (
        <tr key={s.id}>
          <td className="num">{s.id}</td>
          <td>{s.node_name || "—"}</td>
          <td className="num">第 {s.model_round} 轮</td>
          <td className="num">{cnText(s.evals_spent)}</td>
          <td className="num">{int(s.games_count)}</td>
          <td className="num">{int(s.rows_count)}</td>
          <td>
            <Status s={s.status} label={s.status === "pending" ? "待吸收" : undefined} />{" "}
            <span className="quiet num">
              {s.quarantine_reason
                ? (Q_REASON[s.quarantine_reason] ?? s.quarantine_reason)
                : s.consumed_in_round && `用于第 ${s.consumed_in_round} 轮`}
            </span>
          </td>
          <td>
            <Ago t={s.created_at} />
          </td>
        </tr>
      ))}
    </Table>
  ) : (
    <p className="quiet">还没有收到棋谱分片。</p>
  );

// ---------------------------------------------------------------- 页面

export const setRunStatus = (id: string, status: string) =>
  api(`/api/v1/admin/runs/${encodeURIComponent(id)}`, { method: "PATCH", body: { status } });

function Archive({ d, demo }: { d: RunDetail; demo: boolean }) {
  const { isAdmin } = useMe();
  const [prefs, setPrefs] = usePrefs();
  const [anchor, setAnchor] = useState<string>();
  const r = d.run;
  useTitle(r.title);
  const run: RatedRun = useMemo(() => ({ ...d.run, ratings: d.evals }), [d]);
  const summary = useMemo(() => summarize(d.evals, anchor), [d.evals, anchor]);
  return (
    <>
      <div className="run-head" id="r-head">
        <p className="crumb">
          <Link to="/">实况</Link> / 训练线
        </p>
        <div className="run-head-row">
          <div>
            <h1>
              {r.title}
              {demo && <DemoChip />}
            </h1>
            <p className="run-arm num">
              {gameSpec(r.game)?.name ?? r.game} · {r.arm} · 种子 {r.seed}
            </p>
          </div>
          <div className="run-head-act">
            <Status s={r.status} />
            <span>
              始于 <Stamp t={r.created_at} />
            </span>
            <span>
              更新于 <Ago t={r.updated_at} />
            </span>
            {isAdmin && !demo && (r.status === "active" || r.status === "paused") && (
              <ActionButton run={() => setRunStatus(r.id, r.status === "active" ? "paused" : "active")}>
                {r.status === "active" ? "暂停训练" : "恢复训练"}
              </ActionButton>
            )}
          </div>
        </div>
        <Spine run={run} summary={summary} big />
        <SpineLegend />
      </div>
      <Section id="strength" title="棋力">
        <Strength d={d} run={run} summary={summary} onPick={setAnchor} prefs={prefs} />
      </Section>
      <Section id="bench" title="训练指标">
        <Telemetry d={d} prefs={prefs} setPrefs={setPrefs} />
      </Section>
      <Section id="run-notices" title="公告">
        {d.notices.length ? (
          <NoticeList notices={d.notices} withRun={false} />
        ) : (
          <p className="quiet">这条线还没有公告。</p>
        )}
      </Section>
      <Section id="milestones" title="里程碑与棋谱">
        <Milestones d={d} demo={demo} />
      </Section>
      <Section id="usage" title="用量与参数">
        <Usage d={d} />
      </Section>
      <Section id="shards" title="最近的棋谱分片">
        <Shards d={d} />
      </Section>
    </>
  );
}

export function RunPage() {
  const { id } = useParams({ from: "/runs/$id" });
  const demo = isDemoId(id);
  // 打开示例档案的链接等于进入示例模式，打开真实档案则退出
  useEffect(() => demoMode.set(demo), [demo]);
  const poll = usePoll();
  const q = useQuery({ ...runQuery(id), enabled: !demo, refetchInterval: poll });
  const d = demo ? demoData().details[id] : q.data;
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
