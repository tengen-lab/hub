// 训练线的资源：现在顺不顺、时间花在哪、每台机器在干什么、钱花在哪。
import { type ReactNode, useMemo, useState } from "react";
import { cn, fmtP, hours, int, money, ROLE, timeOf } from "../format";
import { type LadderBar, type Lane, type LaneTask, machineLanes, WINDOW_MS } from "../machine-timing";
import type { RunDetail, RunTiming, ZoomMetric } from "../types";
import { Ago, Facts, Measure, numeric, PagePending, Status, Table } from "../ui";
import { useRunTiming, useZoom } from "../hooks";
import { within } from "../training";
import { Chart, ZoomOut } from "./chart";
import { Kpi, Strip } from "./kpi";

const STAGES = [
  ["wait", "等棋谱", "s1"], ["verify", "校验", "s2"], ["train", "学习", "train"], ["transfer", "压缩传输", "transfer"],
  ["wait_predecessor", "等上一轮交付", "pred"], ["other", "其他", "other"],
] as const;
/** “其他”里叫得出名字的部分，提示框里列在“其他”下面。 */
const OTHER_PARTS = [
  ["diag", "梯度诊断"], ["metrics", "训练指标"], ["setup", "准备"], ["cleanup", "收尾"], ["publish", "导出模型"], ["load_model", "加载模型"], ["unlisted", "未计时"],
] as const;
/** 顶上的数字取最近几轮的平均 */
const RECENT_ROUNDS = 10;
const seconds = (v: number) => (v >= 10 ? int(v) : String(Number(v.toPrecision(2))));
const num3 = (v: number) => Number(v.toPrecision(3)).toString();

const Key = ({ items }: { items: (readonly [string, string])[] }) => (
  <span className="res-key">{items.map(([name, cls]) => <span key={cls}><i className={`key ${cls}`} />{name}</span>)}</span>
);

// ---------------------------------------------------------------- 结论

type Timed = RunTiming["rounds"][number];
const NO_ROUNDS: Timed[] = [];

function RoundTime({ timing }: { timing?: RunTiming }) {
  const rounds = (timing?.rounds ?? NO_ROUNDS).map((m) => m.phases).slice(-RECENT_ROUNDS);
  if (!rounds.length) return null;
  const parts = STAGES.map(([k, name, cls]) => {
    const value = rounds.reduce((a, p) => a + (p[k] ?? 0), 0) / rounds.length;
    return { name, value, text: `${seconds(value)} 秒`, cls: `res-${cls}` };
  });
  return <Kpi title="每轮" value={int(parts.reduce((a, p) => a + p.value, 0))} unit="秒"><Strip label={`最近 ${rounds.length} 轮平均`} parts={parts} /></Kpi>;
}

/** 棋谱存量像油箱：实心是已收到的，斜线是正在下的，一格是学习一轮的用量。 */
function Stock({ d }: { d: RunDetail }) {
  const s = d.supply;
  if (!s) return null;
  const need = d.run.samples_per_round / d.run.reuse;
  const full = Math.max(s.limit_rows, s.pending_rows + s.in_flight_rows);
  const width = (rows: number) => `${(100 * rows) / full}%`;
  const label = `已收到 ${int(s.pending_rows)} 个局面，正在生成约 ${int(s.in_flight_rows)} 个，上限 ${int(s.limit_rows)} 个，每轮用 ${int(need)} 个`;
  return (
    <Kpi title="棋谱存量" value={(s.pending_rows / need).toFixed(1)} unit="轮">
      <span className="kpi-tank" role="img" aria-label={label} title={label}>
        <i className="have" style={{ width: width(s.pending_rows) }} />
        <i className="coming" style={{ left: width(s.pending_rows), width: width(s.in_flight_rows) }} />
        {Array.from({ length: Math.ceil(full / need) - 1 }, (_, i) => <i key={i} className="mark" style={{ left: width((i + 1) * need) }} />)}
      </span>
    </Kpi>
  );
}

function Hours({ d }: { d: RunDetail }) {
  const { breakdown, lease_seconds } = d.usage;
  const wasted = (status: string) => status === "failed" || status === "expired";
  const total = (pick: (b: (typeof breakdown)[number]) => boolean) => breakdown.filter(pick).reduce((a, b) => a + b.seconds, 0);
  const part = (name: string, cls: string, value: number) => ({ name, cls, value, text: `${hours(value)} 小时` });
  return (
    <Kpi title="机时" value={hours(lease_seconds)} unit="小时">
      <Strip label="机时构成" parts={[
        ...([["actor", "res-play"], ["learner", "res-learn"], ["evaluator", "res-eval"]] as const)
          .map(([role, cls]) => part(ROLE[role], cls, total((b) => b.role === role && !wasted(b.status)))),
        part("失败", "res-wasted", total((b) => wasted(b.status))),
      ]} />
    </Kpi>
  );
}

const gpuName = (name: string) => name.replace(/^NVIDIA (GeForce )?/, "").replace(/-SXM\d-/, " ") || "未记录";

function Cost({ d }: { d: RunDetail }) {
  const { cost, by_gpu = [] } = d.usage;
  if (cost.estimated === null) return null;
  return (
    <Kpi title="花费" value={money(Math.round(cost.estimated), cost.currency)}>
      <Strip label="花费构成" parts={by_gpu.map((g, i) => ({
        name: gpuName(g.gpu_name), value: g.estimated ?? 0, text: money(g.estimated ?? 0, cost.currency), cls: `res-tone tone-${Math.min(i, 4)}`,
      }))} />
    </Kpi>
  );
}

// ---------------------------------------------------------------- 时间花在哪

/** 放大时从放大接口的一轮里取出每轮用时 */
const timed = (m: ZoomMetric): Timed | null => (m.telemetry?.phases ? { round: m.round, phases: m.telemetry.phases } : null);

function RoundTiming({ d, timing }: { d: RunDetail; timing?: RunTiming }) {
  const { rounds: zoom, setRounds: setZoom, metrics: all } = useZoom(d.run.id, timing?.rounds ?? NO_ROUNDS, timed);
  const points = within(all, zoom);
  if (!points.length) return null;
  const bases = points.map(() => 0);
  const rounds = new Set(points.map((m) => m.round));
  // 等上一轮交付只在这段轮次里出现过时才画、才进图例。
  const stages = points.some((m) => m.phases.wait_predecessor) ? STAGES : STAGES.filter(([k]) => k !== "wait_predecessor");
  return (
    <figure className="res-sec">
      <figcaption><h3>每轮用时</h3>{zoom && <ZoomOut rounds={[points[0].round, points.at(-1)!.round]} onReset={() => setZoom(null)} />}<Key items={stages.map(([, name, cls]) => [name, cls] as const)} /></figcaption>
      <Chart id="round-timings" height={300} onZoom={(to) => {
        const part = to && all.filter((m) => m.round >= to[0] && m.round <= to[1]);
        if (!part || part.length > 1) setZoom(part && [part[0].round, part.at(-1)!.round]);
      }} spec={{
        label: "每轮用时（秒）", empty: "暂无用时记录", xFmt: int, yFmt: num3, xInt: true, yMin: 0,
        notes: d.notices.flatMap((n) => (n.round !== null && rounds.has(n.round) ? [{ x: n.round, text: n.body }] : [])),
        series: stages.map(([k, , cls]) => ({
          cls, bars: true, points: points.map((m, i) => {
            const value = m.phases[k] ?? null;
            const base = bases[i];
            bases[i] += value ?? 0;
            return { x: m.round, base, y: value === null ? null : bases[i] };
          }),
        })),
        tipTitle: (x) => `第${x}轮`,
        tip: (x) => {
          const { phases } = points.find((m) => m.round === x)!;
          const parts = phases.other_parts;
          const row = (cls: string, name: string, value: number | null) => ({ cls, name, value: value === null ? "—" : <Measure value={seconds(value)} unit="秒" /> });
          return STAGES.flatMap(([k, name, cls]) => {
            if (k === "wait_predecessor" && !phases.wait_predecessor) return [];
            const shown = row(cls, name, phases[k] ?? null);
            // 后台校验与上一轮训练重叠，只在提示里列在校验旁边，不进柱子。
            if (k === "verify" && phases.verify_background) return [shown, row("bg-verify", "后台校验", phases.verify_background)];
            if (k !== "other" || !parts) return [shown];
            return [shown, ...OTHER_PARTS.flatMap(([p, label]) => {
              const v = parts[p];
              return v === undefined || v <= 0 ? [] : [row("other-part", label, v)];
            })];
          });
        },
      }} />
    </figure>
  );
}

// ---------------------------------------------------------------- 机器

const speed = ({ role, rate }: Lane): ReactNode =>
  rate === null ? "—"
    : role === "actor" ? <Measure value={int(rate)} unit="评估/秒" />
    : role === "learner" ? <Measure value={num3(rate)} unit="步/秒" />
    : <Measure value={num3(rate * 60)} unit="盘/分" />;
const clock = (t: number) => timeOf(new Date(t).toISOString());
const duration = (from: number, to: number) => {
  const took = (to - from) / 1000;
  return took >= 100 ? `${num3(took / 60)} 分钟` : `${int(took)} 秒`;
};
const pct = (v: number) => Math.round(v * 100);
/** 忙碌的构成。两项相加等于忙碌，天梯只算没有训练任务的那部分。 */
const busyParts = (lane: Lane) =>
  lane.ladderBusy > 0 ? `训练任务 ${pct(lane.busy) - pct(lane.ladderBusy)}% · 天梯 ${pct(lane.ladderBusy)}%` : null;
type Hover = { lane: Lane; task: LaneTask; bar?: never } | { lane: Lane; bar: LadderBar; task?: never };

function Machines({ d, timing }: { d: RunDetail; timing?: RunTiming }) {
  const { lanes, now } = useMemo(() => {
    const now = Date.now();
    return { lanes: machineLanes(d, timing?.rates ?? [], now, timing?.ladder ?? []), now };
  }, [d, timing]);
  const [hover, setHover] = useState<Hover | null>(null);
  if (!lanes.length) return null;
  const start = now - WINDOW_MS;
  const at = (t: number) => ((t - start) / WINDOW_MS) * 100;
  const step = 5 * 60_000;
  const ticks = Array.from({ length: WINDOW_MS / step }, (_, i) => Math.ceil(start / step) * step + i * step).filter((t) => t < now);
  return (
    <section className="res-sec">
      <div className="res-head">
        <h3>机器</h3>
        {hover ? (() => {
          const s = hover.task ?? hover.bar;
          return (
            <p className="res-read num">
              <b>{hover.lane.name}</b> {hover.task ? hover.task.text : "公开天梯"} · {clock(s.from)}{!s.open && `–${clock(s.to)}`} · {duration(s.from, s.to)}
              {hover.task?.wasted && " · 未采用"}{s.open && " · 进行中"}{hover.bar?.open && hover.bar.games > 0 && `，手上 ${hover.bar.games} 盘`}
            </p>
          );
        })() : <Key items={[["学习", "res-learn"], ["对弈", "res-play"], ["评测", "res-eval"], ["天梯", "res-ladder"], ["失败", "res-wasted"]]} />}
      </div>
      <div className="lanes" onPointerLeave={() => setHover(null)}>
        {lanes.map((lane) => (
          <div className="lane" key={lane.id}>
            <b>{lane.name}</b>
            <div className="lane-track" role="img" aria-label={`${lane.name}，最近半小时忙碌 ${pct(lane.busy)}%${busyParts(lane) ? `：${busyParts(lane)}` : ""}`}>
              {ticks.map((t) => <i key={t} className="lane-tick" style={{ left: `${at(t)}%` }} />)}
              {/* 天梯是一圈浅框，画在训练任务底下；重叠时任务落在框里，两样都看得见 */}
              {lane.ladder.map((bar) => (
                <i key={`ladder-${bar.from}`}
                  className={`lane-ladder${bar.open ? " open" : ""}`}
                  style={{ left: `${at(bar.from)}%`, width: `${at(bar.to) - at(bar.from)}%` }}
                  onPointerEnter={() => setHover({ lane, bar })}
                />
              ))}
              {lane.tasks.map((task) => (
                <i key={task.id}
                  className={`lane-task res-${task.wasted ? "wasted" : task.kind}${task.open ? " open" : ""}`}
                  style={{ left: `${at(task.from)}%`, width: `${at(task.to) - at(task.from)}%` }}
                  onPointerEnter={() => setHover({ lane, task })}
                />
              ))}
            </div>
            <span className="num r">{speed(lane)}</span>
            <span className="num r lane-busy" title={busyParts(lane) ?? undefined}>{pct(lane.busy)}%</span>
          </div>
        ))}
        <div className="lane lane-axis" aria-hidden="true">
          <span />
          <div className="lane-track num">{ticks.filter((t) => at(t) < 96).map((t) => <span key={t} style={{ left: `${at(t)}%` }}>{clock(t)}</span>)}</div>
          <span className="r">速度</span>
          <span className="r lane-busy">忙碌</span>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- 花费和产出

function ByGpu({ d }: { d: RunDetail }) {
  const { by_gpu = [], cost } = d.usage;
  if (!by_gpu.length) return null;
  const most = { hours: Math.max(...by_gpu.map((g) => g.seconds), 1), money: Math.max(...by_gpu.map((g) => g.estimated ?? 0), 0.01) };
  const bar = (share: number, text: ReactNode, title?: string) => (
    <span className="gpu-bar" title={title}><i style={{ width: `${share * 70}%` }} /><span className="num">{text}</span></span>
  );
  return (
    <section className="res-sec">
      <div className="res-head"><h3>显卡</h3></div>
      <div className="gpus">
        <div className="gpu gpu-head" aria-hidden="true"><span /><span>机时</span><span>花费</span></div>
        {by_gpu.map((g) => (
          <div className="gpu" key={g.gpu_name}>
            <b>{gpuName(g.gpu_name)}</b>
            {bar(g.seconds / most.hours, <Measure value={hours(g.seconds)} unit="小时" />, `${int(g.leases)} 个任务`)}
            {g.estimated === null ? <span className="quiet">未定价</span>
              : bar(g.estimated / most.money, money(g.estimated, cost.currency), g.rate === null ? undefined : `每小时 ${money(g.rate, cost.currency)}`)}
          </div>
        ))}
      </div>
    </section>
  );
}

/** 从评估到学习，一步步变少：算力最后变成了多少训练数据。 */
function Output({ d }: { d: RunDetail }) {
  const r = d.run;
  const newRows = r.total_rows - (r.import_rows ?? 0);
  const times = newRows ? (r.total_samples_trained - (r.import_samples ?? 0)) / newRows : null;
  const big = (v: number, unit: string) => {
    const [value, scale] = cn(v);
    return <><b className="num">{value}</b><small>{scale}{unit}</small></>;
  };
  return (
    <section className="res-sec">
      <div className="res-head"><h3>产出</h3></div>
      <ol className="flow">
        <li><span>计算量</span>{<><b className="num">{fmtP(r.total_flops / 1e15)}</b><small>PFLOPs</small></>}</li>
        <li><span>评估</span>{big(r.total_evals, "次")}</li>
        <li><span>对局</span>{big(r.total_games, "盘")}</li>
        <li><span>局面</span>{big(r.total_rows, "个")}</li>
        {times !== null && (
          <li>
            <span>每个局面学了</span><b className="num">{times.toFixed(1)}</b><small>/ {r.reuse} 遍</small>
            <i className="flow-gauge" aria-hidden="true"><i style={{ width: `${Math.min(100, (100 * times) / r.reuse)}%` }} /></i>
          </li>
        )}
      </ol>
    </section>
  );
}

// ---------------------------------------------------------------- 明细，默认收起

const Q_REASON: Record<string, string> = {
  stale_model_lag: "所用模型太旧",
  stale_on_arrival: "送达时模型已过期",
  rejected_by_learner: "学习节点校验未通过",
};

function Details({ d }: { d: RunDetail }) {
  const r = d.run;
  const { breakdown, cost } = d.usage;
  const wasted = breakdown.filter((b) => b.status === "failed" || b.status === "expired");
  return (
    <div className="res-details">
      {d.recent_shards.length > 0 && (
        <details className="twin">
          <summary>最近收到的棋谱</summary>
          <Table head={["机器", numeric("模型轮次"), numeric("评估"), numeric("对局"), numeric("局面"), "状态", numeric("送达")]}>
            {d.recent_shards.slice(0, 20).map((s) => (
              <tr key={s.id} title={s.id}>
                <td>{s.node_name || "—"}</td>
                <td className="num r">{s.model_round}</td>
                <td className="num r"><Measure value={s.evals_spent} /></td>
                <td className="num r">{int(s.games_count)}</td>
                <td className="num r">{int(s.rows_count)}</td>
                <td>
                  <Status s={s.status} label={s.status === "pending" ? "待学习" : undefined} />{" "}
                  <span className="quiet num">
                    {s.quarantine_reason ? (Q_REASON[s.quarantine_reason] ?? s.quarantine_reason) : s.consumed_in_round && `第${s.consumed_in_round}轮`}
                  </span>
                </td>
                <td className="r"><Ago t={s.created_at} /></td>
              </tr>
            ))}
          </Table>
        </details>
      )}
      <details className="twin">
        <summary>技术信息</summary>
        <Facts items={[
          ["每轮学习", <Measure value={int(r.samples_per_round)} unit="个局面" />],
          ["每个局面计划学", <Measure value={r.reuse} unit="遍" />],
          ["旧模型最多落后", <Measure value={r.max_model_lag_rounds} unit="轮" />],
          ["评测间隔", <Measure value={r.milestone_interval} unit="轮" />],
          ["失败与超时", <><Measure value={int(wasted.reduce((a, b) => a + b.leases, 0))} unit="次" /> · <Measure value={hours(wasted.reduce((a, b) => a + b.seconds, 0))} unit="小时" /></>],
          ...(cost.basis ? [["单价依据", cost.basis] as [string, ReactNode]] : []),
          ...(cost.unpriced_seconds ? [["未定价机时", <Measure value={hours(cost.unpriced_seconds)} unit="小时" />] as [string, ReactNode]] : []),
          ["模型名称", r.arm],
          ["档案编号", r.id],
          ["模型校验值", r.latest_actor_model_sha256 || "—"],
        ]} />
      </details>
    </div>
  );
}

/** 每轮用时和机器速度不在档案里，打开这一页才取；取不到时其余部分照常显示。 */
export function RunUsage({ d }: { d: RunDetail }) {
  const { data: timing, error, isPending } = useRunTiming(d.run.id);
  if (isPending) return <PagePending inline />;
  return (
    <div className="res">
      {error && !timing && <p className="quiet">每轮用时加载失败：{error.message}</p>}
      <dl className="kpis"><RoundTime timing={timing} /><Stock d={d} /><Hours d={d} /><Cost d={d} /></dl>
      <RoundTiming d={d} timing={timing} />
      <Machines d={d} timing={timing} />
      <div className="res-two"><ByGpu d={d} /><Output d={d} /></div>
      <Details d={d} />
    </div>
  );
}
