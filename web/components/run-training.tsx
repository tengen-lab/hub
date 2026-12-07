// 训练线的训练页：棋力有没有跟着损失一起走、学得正不正常、喂进去的棋谱合不合理。所有图共用横轴和读数位置。
import { type ReactNode, useMemo, useState } from "react";
import { cnText, fmtP, int, parseJson, pct } from "../format";
import type { CheckpointHistory } from "../ladder";
import type { OutsidePoint } from "../public-ladder";
import { splitLossIsSynthetic } from "../strength";
import { useZoom } from "../hooks";
import { bins, hourly, type Learning, reuse, within } from "../training";
import type { RoundMetric, RunDetail, ZoomMetric } from "../types";
import { DataTable, Measure, Seg } from "../ui";
import { Chart, type ChartPoint, type ChartSeries, type ChartSpec, clip, ema, type Span, tickCn, ZoomOut } from "./chart";
import { Kpi } from "./kpi";
import { NoticeList } from "./notices";

const AXES = {
  round: { name: "轮次", value: (m: RoundMetric) => m.round, tick: int },
  evals: { name: "评估", value: (m: RoundMetric) => m.total_evals, tick: tickCn },
  pflops: { name: "计算量", value: (m: RoundMetric) => m.total_flops / 1e15, tick: fmtP },
};
type AxisKey = keyof typeof AXES;
const SAVED = "tengen-training-axis";
const SMOOTH = 0.85;
/** 分段统计的图最多画几根柱子 */
const BARS = 60;
const f3 = (v: number) => v.toFixed(3);
const num3 = (v: number) => Number(v.toPrecision(3)).toString();
const signed = (v: number) => (v < 0 ? "−" : "+") + int(Math.abs(v));

// ---------------------------------------------------------------- 结论

/** 没有坐标的小走势，只看方向。 */
function Trend({ values, label }: { values: (number | null)[]; label: string }) {
  const pts = values.flatMap((v, i) => (v === null ? [] : [[i, v] as const]));
  if (pts.length < 2) return null;
  const ys = pts.map(([, v]) => v);
  const lo = Math.min(...ys);
  const span = Math.max(...ys) - lo || 1;
  return (
    <svg className="kpi-trend" viewBox="0 0 100 26" preserveAspectRatio="none" role="img" aria-label={label}>
      <path d={`M${pts.map(([i, v]) => `${((100 * i) / (values.length - 1)).toFixed(2)} ${(25 - ((v - lo) / span) * 24).toFixed(2)}`).join("L")}`} />
    </svg>
  );
}

function Kpis({ d, ms }: { d: RunDetail; ms: RoundMetric[] }) {
  const pace = useMemo(() => hourly(ms, Date.now(), 12), [ms]);
  const last = ms.at(-1)!;
  const times = reuse(ms).at(-1);
  const lengths = ms.map((m) => m.telemetry?.learning?.avg_game_length ?? null);
  const length = lengths.findLast((v) => v !== null);
  const top = Math.max(1, ...pace);
  return (
    <dl className="kpis">
      <Kpi title="速度" value={int(pace.at(-1))} unit="轮 / 小时">
        <span className="kpi-pace" role="img" aria-label={`最近 12 小时每小时 ${pace.join("、")} 轮`}>
          {pace.map((n, i) => <i key={i} title={`${pace.length - i} 小时前：${n} 轮`} className={i < pace.length - 1 ? "old" : undefined} style={{ alignSelf: "flex-end", height: `max(1px, ${(100 * n) / top}%)` }} />)}
        </span>
      </Kpi>
      <Kpi title="损失" value={last.loss_total.toFixed(2)}><Trend label="损失走势" values={ema(ms.map((m) => m.loss_total), SMOOTH)} /></Kpi>
      {length != null && <Kpi title="每盘" value={int(length)} unit="手"><Trend label="每盘手数走势" values={ema(lengths.map((v) => v ?? NaN), SMOOTH)} /></Kpi>}
      {times != null && (
        <Kpi title="每个新局面学" value={times.toFixed(1)} unit={`/ ${d.run.reuse} 遍`}>
          <span className="kpi-gain" role="img" aria-label={`计划 ${d.run.reuse} 遍，实际 ${times.toFixed(1)} 遍`}><i style={{ width: pct(Math.min(1, times / d.run.reuse)) }} /></span>
        </Kpi>
      )}
    </dl>
  );
}

// ---------------------------------------------------------------- 图

const ABOUT: Record<string, string> = {
  "t-ladder": "和历代权重混战排出的分数，只和自己的旧版本比，涨幅会偏大，用来看有没有在进步。另一种颜色的点是同一代在公开天梯上对外部引擎的分数，最早一个点对齐到这条线；两者拉开多少，就是内部分数多涨了多少。换过评测计算量时会在换档处断开，新一段承接换档前与内部分数的差距继续比。浅色带和竖线是误差。",
  "t-loss": "猜着法和猜胜负的总误差。损失走平而天梯分还在涨，不用担心；两个都走平才要查。红点是一步都没更新的轮次。",
  "t-policy": "猜下一手的误差，越低越好。棋谱变难时会暂时回升。",
  "t-value": "猜胜负的误差，越低越好。棋风突然变化时会鼓起来，再学回去。",
  "t-fresh-policy": "新棋谱学之前先测一次，和学过的比。差距越拉越大，就是在死记硬背。",
  "t-top1": "网络第一眼选的着法，和搜索之后的首选一样的比例。",
  "t-value-acc": "只看一眼局面，猜中这盘胜、和、负的比例。",
  "t-grad": "每一步想改动多大。底色是平时水平的一半到两倍，范围外标红。",
  "t-results": "自对弈里先手胜、和、后手胜各占多少。一方突然占绝大多数，或和棋猛增，要查。",
  "t-length": "自对弈平均一盘多少手。刚开始乱走会很长，会收官后变短。",
  "t-reuse": "最近 10 轮平均。底色是计划的一半到计划值：高于它容易死记硬背，低于它是棋谱用不完。",
  "t-rows": "每轮收到多少新局面。忽多忽少是因为几台机器交棋谱的时间不同。",
  "t-age": "这一轮的棋谱是几轮以前的模型下的，越小越新鲜。底色是正常范围。",
  "t-deviation": "学习机抽查局面重算，取本轮最大一处浮点微差占容差上限的比例。不同机器舍入略有差异，100% 以内（底色）都属正常；超过 100% 说明有棋谱超限被退回。",
  "t-sources": "每段时间里，各台机器交的棋谱占多少。",
};

interface Cursor {
  at: number | null;
  set(x: number | null): void;
}

/** 标题右边是读数：指着哪一轮就是哪一轮，没有指着就是最新。 */
function Plot({ id, title, about, spec, cursor, onZoom, height = 150, full, read }: {
  id: string;
  title: ReactNode;
  /** 停在标题上显示的一句解释 */
  about?: string;
  spec: Omit<ChartSpec, "tip" | "label" | "empty"> & { label?: string };
  cursor: Cursor;
  onZoom(span: Span | null): void;
  height?: number;
  /** 占满一整行 */
  full?: boolean;
  read(x: number): ReactNode;
}) {
  const xs = useMemo(() => [...new Set(spec.series.flatMap((s) => s.points.filter((p) => p.y !== null && Number.isFinite(p.y)).map((p) => p.x)))], [spec]);
  const x = !xs.length ? null : cursor.at === null ? Math.max(...xs) : xs.reduce((a, b) => (Math.abs(b - cursor.at!) < Math.abs(a - cursor.at!) ? b : a));
  return (
    <figure className={full ? "plot full" : "plot"}>
      <figcaption><h4>{about ? <button type="button" className="about" aria-label={`${typeof title === "string" ? title : ""}。${about}`} data-about={about}>{title}</button> : title}</h4><span className="num">{x === null ? "—" : read(x)}</span></figcaption>
      <Chart id={id} height={height} cursor={cursor} onZoom={onZoom} spec={{ label: typeof title === "string" ? title : id, empty: "这一段没有记录", tip: () => [], ...spec }} />
    </figure>
  );
}

const Swatches = ({ items }: { items: { name: string; cls: string; value: ReactNode }[] }) => (
  <span className="plot-key">{items.map((i) => <span key={i.name}><i className={`key ${i.cls}`} />{i.name} <b>{i.value}</b></span>)}</span>
);

const asMetric = (m: ZoomMetric): RoundMetric => m;

export function RunTraining({ d, history, outside = [] }: { d: RunDetail; history: CheckpointHistory | null; outside?: OutsidePoint[] }) {
  const [axis, setAxis] = useState<AxisKey>(() => parseJson<AxisKey>(localStorage.getItem(SAVED), "round"));
  const [at, setAt] = useState<number | null>(null);
  // 放大的范围记轮次，换横轴后还是同一段
  const { rounds, setRounds, metrics: ms } = useZoom(d.run.id, d.metrics, asMetric);
  const key: AxisKey = axis in AXES && !(axis === "pflops" && !ms.at(-1)?.total_flops) ? axis : "round";
  const cursor = { at, set: setAt };

  const plots = useMemo(() => {
    if (!ms.length) return null;
    const ax = AXES[key];
    const xs = ms.map(ax.value);
    const view = within(ms, rounds);
    const span = view.length > 1 ? [ax.value(view[0]), ax.value(view.at(-1)!)] as const : undefined;
    const roundAt = (x: number) => ms[xs.indexOf(x)]?.round;
    const base = {
      xFmt: ax.tick, xInt: key !== "pflops",
      tipTitle: (x: number) => `第${roundAt(x) ?? ""}轮`,
      notes: d.notices.flatMap((n) => {
        const i = ms.findIndex((m) => m.round === n.round);
        return i < 0 ? [] : [{ x: xs[i], text: n.body }];
      }),
    };
    type Value = number | null | undefined;
    const points = (values: Value[]): ChartPoint[] => xs.map((x, i) => ({ x, y: values[i] ?? null }));
    const line = (values: Value[], cls = "ink", smooth = true): ChartSeries => {
      const raw = points(values);
      return smooth ? { cls, points: points(ema(values.map((v) => v ?? NaN), SMOOTH)), faint: raw } : { cls, points: raw };
    };
    const learn = (k: keyof Learning) => ms.map((m) => m.telemetry?.learning?.[k]);
    const reader = (values: Value[], fmt: (v: number) => ReactNode) => (x: number) => {
      const v = values[xs.indexOf(x)];
      return v == null ? "—" : fmt(v);
    };
    const one = (id: string, title: string, values: Value[], fmt: (v: number) => ReactNode, more: Partial<ChartSpec> = {}, smooth = true) =>
      values.some((v) => v != null) ? { id, title, spec: { ...base, yFmt: num3, series: [line(values, "ink", smooth)], ...more }, read: reader(values, fmt) } : null;
    /** 每段合计后算占比，从下往上叠 */
    const stacked = (id: string, title: string, parts: { name: string; cls: string; of(m: RoundMetric): number }[]) => {
      if (!ms.some((m) => parts.some((p) => p.of(m)))) return null;
      const groups = bins(view, BARS).map((g) => {
        const sums = parts.map((p) => g.reduce((a, m) => a + p.of(m), 0));
        const total = sums.reduce((a, b) => a + b, 0);
        return { x: ax.value(g.at(-1)!), shares: total ? sums.map((s) => s / total) : null };
      }).filter((g) => g.shares);
      return {
        id, title,
        spec: {
          ...base, yMin: 0, yMax: 1, yFmt: (v: number) => pct(v, 0),
          series: parts.map((p, i) => ({
            cls: p.cls, bars: true,
            points: groups.map((g) => {
              const from = g.shares!.slice(0, i).reduce((a, b) => a + b, 0);
              return { x: g.x, base: from, y: from + g.shares![i] };
            }),
          })),
        },
        read: (x: number) => {
          const g = groups.find((v) => v.x === x);
          return g && <Swatches items={parts.map((p, i) => ({ name: p.name, cls: p.cls, value: pct(g.shares![i], 0) }))} />;
        },
      };
    };

    const placed = <P extends { milestone: number }>(points: P[]) => points.flatMap((p) => {
      const i = ms.findIndex((m) => m.round >= p.milestone);
      return i < 0 || ms[0].round > p.milestone ? [] : [{ ...p, x: xs[i] }];
    });
    const ladder = placed(history?.points ?? []);
    const versus = ladder.length > 1 ? placed(outside) : [];
    const synthetic = splitLossIsSynthetic(ms);
    const total = ms.map((m) => m.loss_total);
    const times = reuse(ms);
    /** 一步都没更新的轮次，这一轮等于没学 */
    const idle = xs.filter((_, i) => ms[i].telemetry?.learning?.steps === 0);
    const grad = learn("grad_norm");
    const measured = grad.filter((v) => v !== undefined).sort((a, b) => a - b);
    const usual = measured[measured.length >> 1] ?? 0;
    const length = learn("avg_game_length");
    const [p10, p90] = [learn("game_length_p10"), learn("game_length_p90")];
    const names = new Map([...d.active_leases, ...(d.recent_tasks ?? [])].map((l) => [l.node_id, l.node_name]));
    const sources = new Map<string, number>();
    const rowsOf = (m: RoundMetric, id: string) => m.telemetry?.rows[id] ?? 0;
    for (const m of ms) for (const [id, n] of Object.entries(m.telemetry?.rows ?? {})) sources.set(id, (sources.get(id) ?? 0) + n);
    const COLORS = ["s1", "s2", "transfer", "train"];
    const ranked = [...sources].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    const shown = ranked.filter((id) => names.has(id)).slice(0, COLORS.length);
    const others = ranked.filter((id) => !shown.includes(id));
    const fresh = learn("fresh_loss_policy");
    const pair = (id: string, title: string, seen: Value[], unseen: Value[], fmt: (v: number) => string, yFmt: (v: number) => string) =>
      unseen.some((v) => v != null) ? {
        id, title, spec: { ...base, yFmt, series: [line(unseen, "s2"), line(seen, "s1")] },
        read: (x: number) => <Swatches items={[
          { name: "没学过", cls: "s2", value: reader(unseen, fmt)(x) }, { name: "学过", cls: "s1", value: reader(seen, fmt)(x) },
        ]} />,
      } : null;
    const percent = (v: number) => pct(v, 0);
    const fit = <T extends { spec: Pick<ChartSpec, "series"> }>(list: (T | null)[]) => list.flatMap((p) => (p ? [{ ...p, spec: clip(p.spec, span) }] : []));

    return {
      view,
      zoom: (to: Span | null) => {
        const part = to && ms.filter((_, i) => xs[i] >= to[0] && xs[i] <= to[1]);
        if (!part || part.length > 1) setRounds(part && [part[0].round, part.at(-1)!.round]);
        setAt(null);
      },
      progress: fit([
        ladder.length > 1 ? {
          id: "t-ladder", title: versus.length ? "天梯分：内部 · 对外部引擎" : "天梯分", height: 200,
          spec: {
            ...base, yFmt: int, series: [
              { cls: "ink", dots: true, band: true, points: ladder.map((p) => ({ x: p.x, y: p.elo, lo: p.elo - p.pm, hi: p.elo + p.pm, open: !p.confident })) },
              ...[...new Set(versus.map((p) => p.budget))].map((b) => ({
                cls: "s2",
                dots: true,
                points: versus.filter((p) => p.budget === b).map((p) => ({ x: p.x, y: p.elo, lo: p.elo - p.pm, hi: p.elo + p.pm })),
              })),
            ],
            tipTitle: (x: number) => `第${(ladder.find((p) => p.x === x) ?? versus.find((p) => p.x === x))?.milestone ?? ""}轮`,
          },
          read: (x: number) => {
            const i = ladder.findIndex((p) => p.x === x);
            const gain = i > 0 ? ladder[i].elo - ladder[i - 1].elo : null;
            const own = i < 0 ? "—" : <>{int(ladder[i].elo)}{gain !== null && <small>{signed(gain)}</small>}</>;
            const o = versus.find((p) => p.x === x);
            if (!versus.length) return own;
            return <Swatches items={[{ name: "内部", cls: "ink", value: own }, { name: "对外部引擎", cls: "s2", value: o ? int(o.elo) : "—" }]} />;
          },
        } : null,
        { ...one("t-loss", "总损失", total, f3, { alerts: idle })!, height: 200 },
      ]),
      learning: fit([
        !synthetic ? one("t-policy", "策略损失", ms.map((m) => m.loss_policy), f3) : null,
        !synthetic ? one("t-value", "价值损失", ms.map((m) => m.loss_value), f3) : null,
        pair("t-fresh-policy", "策略损失：新棋谱对旧棋谱", ms.map((m) => m.loss_policy), fresh, f3, num3),
        pair("t-top1", "猜中搜索首选", learn("policy_top1"), learn("fresh_policy_top1"), percent, percent),
        one("t-value-acc", "猜中胜负", learn("fresh_value_accuracy"), percent, { yFmt: percent }),
        one("t-grad", "梯度", grad, num3, { yMin: 0, normal: { lo: usual / 2, hi: usual * 2, alert: true } }),
      ]),
      data: fit([
        stacked("t-results", "对局结果", [
          { name: "先手胜", cls: "s1", of: (m) => m.telemetry?.learning?.first_wins ?? 0 },
          { name: "和", cls: "other", of: (m) => m.telemetry?.learning?.draws ?? 0 },
          { name: "后手胜", cls: "s2", of: (m) => m.telemetry?.learning?.first_losses ?? 0 },
        ]),
        one("t-length", "每盘手数", length, int, p10.some((v) => v != null) ? {
          yMin: 0, yFmt: int, series: [{ cls: "ink", band: true, points: xs.map((x, i) => ({ x, y: length[i] ?? null, lo: p10[i], hi: p90[i] })) }],
        } : { yFmt: int }),
        one("t-reuse", `每个新局面学几遍，计划 ${d.run.reuse}`, times, (v) => v.toFixed(1), { yMin: 0, normal: { lo: d.run.reuse / 2, hi: d.run.reuse } }, false),
        one("t-rows", "每轮新局面", ms.map((m) => m.rows_added), (v) => cnText(v), { yMin: 0, yFmt: tickCn }),
        one("t-age", "棋谱落后", learn("model_age"), (v) => <Measure value={v.toFixed(1)} unit="轮" />, { yMin: 0, normal: { lo: 0, hi: d.run.max_model_lag_rounds / 4 } }),
        one("t-deviation", "抽查浮点差，占容差上限", learn("max_deviation_ratio"), percent, { yMin: 0, yFmt: percent, normal: { lo: 0, hi: 1, alert: true } }),
        shown.length > 1 ? { ...stacked("t-sources", "来自哪台机器", [
          ...shown.map((id, i) => ({ name: names.get(id)!, cls: COLORS[i], of: (m: RoundMetric) => rowsOf(m, id) })),
          ...(others.length ? [{ name: "其他", cls: "other", of: (m: RoundMetric) => others.reduce((a, id) => a + rowsOf(m, id), 0) }] : []),
        ])!, full: true } : null,
      ]),
    };
  }, [ms, key, rounds, setRounds, history, outside, d.notices, d.active_leases, d.recent_tasks, d.run.reuse, d.run.max_model_lag_rounds]);

  if (!plots) return <p className="quiet">学习节点完成第 1 轮后，这里会出现曲线。</p>;
  const draw = (list: Omit<Parameters<typeof Plot>[0], "cursor" | "about" | "onZoom">[]) =>
    list.map((p) => <Plot key={p.id} {...p} about={ABOUT[p.id]} cursor={cursor} onZoom={plots.zoom} />);
  const back = rounds && <ZoomOut rounds={[plots.view[0].round, plots.view.at(-1)!.round]} onReset={() => plots.zoom(null)} />;
  return (
    <div className="res train" onPointerLeave={() => setAt(null)}>
      <Kpis d={d} ms={d.metrics} />
      <section className="res-sec">
        <div className="res-head">
          <h3>进展</h3>
          {back}
          <Seg<AxisKey> label="横轴" value={key} options={(Object.keys(AXES) as AxisKey[]).map((k) => [k, AXES[k].name] as const)}
            onChange={(k) => { localStorage.setItem(SAVED, JSON.stringify(k)); setAt(null); setAxis(k); }} />
        </div>
        <div className="plots wide">{draw(plots.progress)}</div>
      </section>
      <section className="res-sec"><div className="res-head"><h3>学习</h3>{back}</div><div className="plots">{draw(plots.learning)}</div></section>
      <section className="res-sec"><div className="res-head"><h3>棋谱</h3>{back}</div><div className="plots">{draw(plots.data)}</div></section>
      <DataTable
        head={["轮次", "累计评估", "PFLOPs", "总损失", "策略", "价值", "梯度", "学习率", "权重大小", "更新步数", "每盘手数", "新局面", "耗时（秒）"]}
        rows={d.metrics.slice(-60).reverse().map((m) => {
          const t = m.telemetry?.learning;
          return [m.round, cnText(m.total_evals), fmtP(m.total_flops / 1e15), f3(m.loss_total), f3(m.loss_policy), f3(m.loss_value),
            ...([[t?.grad_norm, num3], [t?.lr, (v: number) => v.toExponential(2)], [t?.weight_norm, int], [t?.steps, int]] as const).map(([v, fmt]) => (v === undefined ? "—" : fmt(v))),
            t?.avg_game_length === undefined ? "—" : int(t.avg_game_length), int(m.rows_added), m.wall_sec.toFixed(0)];
        })}
      />
      {d.notices.length > 0 && (
        <details className="twin" id="notices"><summary>公告 {d.notices.length}</summary><NoticeList notices={d.notices} withRun={false} /></details>
      )}
    </div>
  );
}
