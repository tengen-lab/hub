// 训练线档案：棋力、曲线工作台、公告、里程碑与棋谱、用量。
import { gameSpec } from "../boards";
import { type Chart, type ChartPoint, type ChartSeries, type ChartSpec, ema, mountChart } from "../charts";
import {
  anchorText,
  caveats,
  eloText,
  rate,
  splitLossIsSynthetic,
  type RatedPoint,
  type StrengthSummary,
  summarize,
} from "../strength";
import { resultText } from "../theater";
import type { RoundMetric, RunDetail, SampleGame, View } from "../types";
import {
  ago,
  cnText,
  esc,
  hours,
  int,
  money,
  parseJson,
  pct,
  ROLE,
  section,
  setHtml,
  stamp,
  status,
} from "../util";
import { demoChip, dualStatus, noticeList, spine, spineLegend } from "./home";

interface Prefs {
  x: keyof typeof X_AXES;
  y: "linear" | "log";
  ema: string;
}
const prefs: Prefs = {
  x: "round",
  y: "linear",
  ema: "0",
  ...parseJson(localStorage.getItem("tengen-chart"), {}),
};
const groupChoice = new Map<string, string>();

// 标签、取值、刻度格式、读数格式
type Axis = [
  label: string,
  value: (m: RoundMetric) => number,
  tick: (v: number) => string,
  read: (v: number) => string,
];
const X_AXES: Record<"round" | "evals" | "pflops", Axis> = {
  round: ["轮次", (m) => m.round, (v) => int(v), (v) => `第 ${int(v)} 轮`],
  evals: [
    "累计评估",
    (m) => m.total_evals,
    (v) => cnText(v).replace(/\.0+(?= |$)/, ""),
    (v) => `${cnText(v)} 次评估`,
  ],
  pflops: ["PetaFLOPs", (m) => m.total_flops / 1e15, (v) => fmtP(v), (v) => `${fmtP(v)} PFLOPs`],
};
const fmtP = (v: number) =>
  v >= 1e5 ? cnText(v) : v >= 100 ? int(v) : v === 0 ? "0" : Number(v.toPrecision(3)).toString();

const seg = (name: [keyof Prefs, string], options: [string, string][]) =>
  `<div class="seg" role="group" aria-label="${name[1]}"><span>${name[1]}</span>${options
    .map(
      ([v, l]) =>
        `<button data-action="pref" data-pref="${name[0]}" data-value="${v}" aria-pressed="${prefs[name[0]] === v}">${l}</button>`,
    )
    .join("")}</div>`;

const controls = () =>
  seg(
    ["x", "横轴"],
    Object.entries(X_AXES).map(([k, v]) => [k, v[0]]),
  ) +
  seg(
    ["y", "损失纵轴"],
    [
      ["linear", "线性"],
      ["log", "对数"],
    ],
  ) +
  seg(
    ["ema", "平滑"],
    [
      ["0", "关"],
      ["0.6", "轻"],
      ["0.9", "重"],
    ],
  );

const panel = (id: string, title: string, explain: string) =>
  `<figure class="panel"><figcaption><h4>${title}</h4><span class="panel-now num" id="${id}-now"></span></figcaption><div class="panel-legend" id="${id}-legend"></div><div id="${id}"></div><p class="explain">${explain}</p></figure>`;

function tableTwin(id: string, head: string[], rows: (string | number)[][]) {
  return `<details class="twin" data-twin="${id}"><summary>查看数据表</summary><div class="scroll"><table class="ledger"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td class="num">${c}</td>`).join("")}</tr>`)
    .join("")}</tbody></table></div></details>`;
}

function setChart(view: Mounted, id: string, spec: ChartSpec, now = "", legend = "") {
  view.charts[id].set(spec);
  const root = view.root;
  setHtml(root.querySelector(`#${id}-now`), now || "");
  setHtml(root.querySelector(`#${id}-legend`), legend || "");
}

const duration = (sec: number) =>
  sec >= 600
    ? `${(sec / 60).toFixed(1)} 分钟`
    : sec >= 10
      ? `${int(sec)} 秒`
      : `${Number(sec.toPrecision(2))} 秒`;

const NO_FLOPS = "这条线的驱动没有上报计算量，请改用轮次或累计评估作横轴";
const missingFlops = (d: RunDetail) =>
  prefs.x === "pflops" && d.metrics.length > 0 && !d.metrics.at(-1)!.total_flops;

function drawStrength(view: Mounted, d: RunDetail, summary: StrengthSummary) {
  const group = summary.group;
  const ax = X_AXES[prefs.x];
  const byRound = new Map(d.metrics.map((m) => [m.round, m]));
  const pts = (missingFlops(d) ? [] : group?.points || []).flatMap((p) => {
    const m = byRound.get(p.milestone);
    return m ? [{ p, x: ax[1](m) }] : [];
  });
  const marks: NonNullable<ChartSpec["marks"]> = [];
  const mark = (pt: RatedPoint | null, kind: "ring" | "seal") => {
    const q = pt && pts.find((z) => z.p.milestone === pt.milestone);
    if (q) marks.push({ x: q.x, kind });
  };
  mark(summary.latest, "ring");
  mark(summary.strongest, "seal");
  // 图表只会用画过的点回调，必定找得到
  const find = (x: number) => pts.find((q) => q.x === x)!.p;
  const base = {
    xFmt: ax[2],
    xInt: prefs.x !== "pflops",
    marks,
    empty: missingFlops(d) ? NO_FLOPS : "第一个里程碑评测完成后，这里会出现曲线",
    tipTitle: (x: number) => `第 ${find(x).milestone} 轮里程碑`,
  };
  setChart(view, "c-win", {
    ...base,
    label: "各里程碑胜率",
    yMin: 0,
    yMax: 1,
    yFmt: (v) => `${Math.round(v * 100)}%`,
    ref: { y: 0.5, text: "五五开" },
    series: [
      {
        name: "胜率",
        cls: "ink",
        dots: true,
        points: pts.map((q) => ({
          x: q.x,
          y: q.p.rate.score,
          lo: q.p.rate.lo,
          hi: q.p.rate.hi,
          open: !q.p.confident,
        })),
      },
    ],
    tip: (x) => {
      const p = find(x);
      return [
        { cls: "ink", value: pct(p.rate.score), name: `${pct(p.rate.lo, 0)} – ${pct(p.rate.hi, 0)}` },
        {
          value: `${int(p.match.games)} 盘`,
          name: p.match.wins === null ? "" : `${p.match.wins} 胜 ${p.match.draws} 和 ${p.match.losses} 负`,
        },
      ];
    },
  });
  const cap = (v: number) => (Number.isFinite(v) ? v : null);
  setChart(view, "c-elo", {
    ...base,
    label: "各里程碑 Elo 分差",
    yFmt: (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)),
    ref: { y: 0, text: "与对手持平" },
    series: [
      {
        name: "Elo 分差",
        cls: "ink",
        dots: true,
        points: pts.map((q) => {
          const r = q.p.rate;
          const y = r.bounded ? r.elo : r.score >= 1 ? r.eloLo : r.eloHi;
          return {
            x: q.x,
            y: cap(y),
            lo: r.bounded ? cap(r.eloLo) : y,
            hi: r.bounded ? cap(r.eloHi) : y,
            open: !q.p.confident,
          };
        }),
      },
    ],
    tip: (x) => {
      const p = find(x);
      return [
        {
          cls: "ink",
          value: eloText(p.rate),
          name: p.rate.bounded ? "Elo 分差" : p.rate.score >= 1 ? "全胜，只能给出下限" : "全负，只能给出上限",
        },
        { value: `${int(p.match.games)} 盘`, name: p.confident ? "可信" : "对局太少或误差太大" },
      ];
    },
  });
  setHtml(
    view.root.querySelector("#twin-strength"),
    pts.length
      ? tableTwin(
          "s",
          ["里程碑", "盘数", "胜 / 和 / 负", "胜率", "胜率区间", "Elo 分差", "可信"],
          pts
            .slice()
            .reverse()
            .map(({ p }) => [
              `第 ${p.milestone} 轮`,
              int(p.match.games),
              p.match.wins === null ? "—" : `${p.match.wins} / ${p.match.draws} / ${p.match.losses}`,
              pct(p.rate.score),
              `${pct(p.rate.lo)} – ${pct(p.rate.hi)}`,
              eloText(p.rate),
              p.confident ? "是" : "否",
            ]),
        )
      : "",
  );
}

function drawTelemetry(view: Mounted, d: RunDetail) {
  const ax = X_AXES[prefs.x];
  const ms = missingFlops(d) ? [] : d.metrics;
  const a = Number(prefs.ema);
  const xs = ms.map(ax[1]);
  const notes = (d.notices || [])
    .filter((n) => n.round !== null)
    .map((n) => ({
      x: xs[ms.findIndex((m) => m.round === n.round)],
      text: n.body.slice(0, 48) + (n.body.length > 48 ? "…" : ""),
    }))
    .filter((n) => n.x !== undefined);
  const series = (
    key: "loss_total" | "loss_policy" | "loss_value" | "wall_sec",
    cls: string,
    name: string,
  ): ChartSeries => {
    const raw = ms.map((m) => m[key]);
    const smooth = a ? ema(raw, a) : raw;
    return {
      name,
      cls,
      points: xs.map((x, i) => ({ x, y: smooth[i] })),
      faint: a ? xs.map((x, i) => ({ x, y: raw[i] })) : undefined,
    };
  };
  const at = (x: number) => ms[xs.indexOf(x)];
  const base = {
    xFmt: ax[2],
    xInt: prefs.x !== "pflops",
    notes,
    empty: missingFlops(d) ? NO_FLOPS : "学习端完成第一轮后，这里会出现曲线",
    tipTitle: (x: number) => `第 ${at(x).round} 轮${prefs.x === "round" ? "" : ` · ${ax[3](x)}`}`,
  };
  const last = ms.at(-1);
  const f3 = (v: number) => Number(v).toFixed(3);
  const yl = prefs.y === "log";
  const read = (s: ChartSeries, x: number) => f3(s.points.find((p) => p.x === x)?.y ?? NaN);
  const smoothTip = (s: ChartSeries, x: number) =>
    a ? [{ cls: s.cls, value: read(s, x), name: `${s.name}（平滑后）` }] : [];

  const total = series("loss_total", "s1", "总损失");
  setChart(
    view,
    "c-total",
    {
      ...base,
      label: "总损失",
      yLog: yl,
      yFmt: (v) => Number(v.toPrecision(3)).toString(),
      series: [total],
      tip: (x) => [...smoothTip(total, x), { cls: "s1", value: f3(at(x).loss_total), name: "总损失" }],
    },
    last && f3(last.loss_total),
  );

  const pol = series("loss_policy", "s1", "策略");
  const val = series("loss_value", "s2", "价值");
  setChart(
    view,
    "c-split",
    {
      ...base,
      label: "策略损失与价值损失",
      yLog: yl,
      yMin: yl ? undefined : 0,
      yFmt: (v) => Number(v.toPrecision(3)).toString(),
      series: [pol, val],
      tip: (x) => [
        { cls: "s1", value: read(pol, x), name: `策略${a ? "（平滑后）" : ""}` },
        { cls: "s2", value: read(val, x), name: `价值${a ? "（平滑后）" : ""}` },
      ],
    },
    last && `${f3(last.loss_policy)} / ${f3(last.loss_value)}`,
    ms.length
      ? '<span><i class="key s1"></i>策略：下一手猜得准不准</span><span><i class="key s2"></i>价值：输赢判断得准不准</span>'
      : "",
  );
  setHtml(
    view.root.querySelector("#split-warn"),
    splitLossIsSynthetic(ms)
      ? "注意：这条线的驱动没有分别测量两项，只把总损失固定按 7 : 3 拆开上报，这两条曲线不含新信息。"
      : "",
  );

  // 统一换算成同一个单位再取刻度，避免出现“33 分”这种不整的刻度
  const inMinutes = ms.some((m) => m.wall_sec >= 600);
  const unit = inMinutes ? 60 : 1;
  const scaled = (ps?: ChartPoint[]) => ps?.map((p) => ({ x: p.x, y: p.y === null ? null : p.y / unit }));
  const raw = series("wall_sec", "s1", "耗时");
  const wall: ChartSeries = { ...raw, points: scaled(raw.points) ?? [], faint: scaled(raw.faint) };
  setChart(
    view,
    "c-wall",
    {
      ...base,
      label: "每轮耗时",
      yMin: 0,
      yFmt: (v) => Number(v.toPrecision(3)).toString(),
      series: [wall],
      tip: (x) => [{ cls: "s1", value: duration(at(x).wall_sec), name: `第 ${at(x).round} 轮学习耗时` }],
    },
    last && duration(last.wall_sec),
    ms.length ? `纵轴单位：${inMinutes ? "分钟" : "秒"}` : "",
  );
  setChart(
    view,
    "c-shards",
    {
      ...base,
      label: "每轮吸收的棋谱分片",
      yMin: 0,
      yFmt: (v) => Number(v.toFixed(1)).toString(),
      series: [
        {
          name: "分片",
          cls: "s1",
          bars: ms.length <= 64,
          points: xs.map((x, i) => ({ x, y: ms[i].shards_ingested })),
        },
      ],
      tip: (x) => [
        { cls: "s1", value: String(at(x).shards_ingested), name: "个分片" },
        { value: cnText(at(x).rows_added), name: "个训练局面" },
      ],
    },
    last && `${last.shards_ingested} 个`,
  );
  setHtml(
    view.root.querySelector("#twin-telemetry"),
    ms.length
      ? tableTwin(
          "t",
          ["轮次", "累计评估", "PFLOPs", "总损失", "策略", "价值", "耗时（秒）", "分片"],
          ms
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
            ]),
        )
      : "",
  );
}

const EVALS_SHOWN = 6;
let showAllEvals = false;

function milestones(d: RunDetail) {
  if (!d.evals.length)
    return `<p class="quiet">还没有里程碑。每 ${d.run.milestone_interval} 轮会存一个检查点并派给评测节点。</p>`;
  const all = d.evals.slice().reverse();
  const rows = (showAllEvals ? all : all.slice(0, EVALS_SHOWN)).map((e) => {
    const matches = e.matches;
    const samples = parseJson<SampleGame[]>(e.sample_games_json, []);
    const games = matches.reduce((a, m) => a + m.games, 0);
    const lines = matches.length
      ? matches
          .map(
            (m) =>
              `<div class="ms-match"><span>${esc(anchorText(m))}</span><b class="num">${pct(m.score)}</b><span class="num">${eloText(rate(m))}</span></div>`,
          )
          .join("")
      : `<span class="quiet">${e.status === "completed" ? "报告里没有可用的对局" : "—"}</span>`;
    const btns = samples
      .map(
        (g, i) =>
          `<button class="btn small" data-action="replay" data-eval="${e.milestone}" data-game="${i}">第 ${i + 1} 局 · ${esc(resultText(g))} · ${Math.max(g.moves?.length || 0, g.moves_uci?.length || 0)} 手</button>`,
      )
      .join("");
    return `<tr><td class="num">第 ${e.milestone} 轮</td><td>${status(e.status)}</td><td class="ms-cell">${lines}</td><td class="num">${games ? int(games) : "—"}</td><td>${esc(e.evaluator_owner || "—")}</td><td>${stamp(e.completed_at)}</td><td class="btns">${btns || '<span class="quiet">无</span>'}</td></tr>`;
  });
  return `<div class="scroll"><table class="ledger"><thead><tr><th>里程碑</th><th>状态</th><th>对手 · 胜率 · Elo 分差</th><th>总盘数</th><th>评测人</th><th>完成</th><th>样局回放</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>${all.length > EVALS_SHOWN ? `<p class="btn-row"><button class="btn small" data-action="all-evals">${showAllEvals ? "只看最近几次" : `显示全部 ${all.length} 个里程碑`}</button></p>` : ""}`;
}

const LEASE_END: Record<string, string> = {
  completed: "完成",
  failed: "失败",
  expired: "超时",
  cancelled: "取消",
  leased: "进行中",
};

function usage(d: RunDetail) {
  const u = d.usage;
  const r = d.run;
  const wasted = u.breakdown.filter((b) => b.status === "failed" || b.status === "expired");
  const wastedSec = wasted.reduce((a, b) => a + b.seconds, 0);
  const cost = u.cost.estimated === null ? "未设单价" : money(u.cost.estimated, u.cost.currency);
  const facts = [
    ["任务占用时长", `${hours(u.lease_seconds)} 小时`],
    ["估算花费", cost],
    ["失败与超时", `${int(wasted.reduce((a, b) => a + b.leases, 0))} 次 · ${hours(wastedSec)} 小时`],
    ["累计评估", `${cnText(r.total_evals)} 次`],
    ["自对弈", `${cnText(r.total_games)} 盘`],
    ["训练局面", `${cnText(r.total_rows)} 个`],
    ["累计计算量", `${fmtP(r.total_flops / 1e15)} PFLOPs`],
    ["每轮评估量", cnText(r.evals_per_round)],
    ["每轮分片", r.shards_per_round],
    ["允许权重落后", `${r.max_model_lag_rounds} 轮`],
    ["当前权重校验", (r.latest_actor_model_sha256 || "—").slice(0, 12)],
    ["档案编号", r.id],
  ];
  return (
    `<dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd class="num">${esc(v)}</dd></div>`).join("")}</dl>` +
    `<p class="sec-note">时长由 Hub 按任务领取到结束计时，包括下载上传，也包括失败和超时的任务。首页的 GPU 用时来自节点自己上报，两者口径不同，不必相等。</p>` +
    `<div class="two"><div><h4>按任务类型</h4><div class="scroll"><table class="ledger"><thead><tr><th>类型</th><th>结果</th><th>次数</th><th>时长（小时）</th></tr></thead><tbody>${
      u.breakdown
        .map(
          (b) =>
            `<tr><td>${ROLE[b.role] || esc(b.role)}</td><td>${LEASE_END[b.status] || esc(b.status)}</td><td class="num">${int(b.leases)}</td><td class="num">${hours(b.seconds)}</td></tr>`,
        )
        .join("") || '<tr><td colspan="4" class="quiet">还没有任务</td></tr>'
    }</tbody></table></div></div><div><h4>正在进行</h4>${
      d.active_leases.length
        ? `<ul class="plain-list">${d.active_leases.map((l) => `<li><b>${ROLE[l.role] || esc(l.role)}</b><span>${esc(l.node_name)}</span><span class="num">${l.milestone ? `评测第 ${l.milestone} 轮` : `第 ${l.model_round} 轮`}${l.last_sps ? ` · ${int(l.last_sps)}/秒` : ""}</span>${ago(l.leased_at)}</li>`).join("")}</ul>`
        : '<p class="quiet">当前没有节点在做这条线的任务。</p>'
    }</div></div>`
  );
}

const Q_REASON: Record<string, string> = {
  stale_model_lag: "所用权重太旧",
  stale_on_arrival: "送达时权重已过期",
  rejected_by_learner: "学习端校验不通过",
};
function shards(d: RunDetail) {
  if (!d.recent_shards.length) return '<p class="quiet">还没有节点交来棋谱。</p>';
  return `<div class="scroll"><table class="ledger"><thead><tr><th>分片</th><th>节点</th><th>所用权重</th><th>评估</th><th>对局</th><th>局面</th><th>状态</th><th>送达</th></tr></thead><tbody>${d.recent_shards
    .slice(0, 15)
    .map(
      (s) =>
        `<tr><td class="num">${esc(s.id)}</td><td>${esc(s.node_name || "—")}</td><td class="num">第 ${s.model_round} 轮</td><td class="num">${cnText(s.evals_spent)}</td><td class="num">${int(s.games_count)}</td><td class="num">${int(s.rows_count)}</td><td>${status(s.status, s.status === "pending" ? "待吸收" : undefined)}${s.quarantine_reason ? ` <span class="quiet">${esc(Q_REASON[s.quarantine_reason] || s.quarantine_reason)}</span>` : s.consumed_in_round ? ` <span class="quiet num">用于第 ${s.consumed_in_round} 轮</span>` : ""}</td><td>${ago(s.created_at)}</td></tr>`,
    )
    .join("")}</tbody></table></div>`;
}

const CHARTS = ["c-win", "c-elo", "c-total", "c-split", "c-wall", "c-shards"];

interface Mounted {
  root: HTMLElement;
  id: string;
  charts: Record<string, Chart>;
}
let view: Mounted | null = null;

export const run: View = {
  title: "训练档案",
  mount(root, _ctx, params) {
    root.innerHTML = `<div id="r-missing"></div><div id="r-main" hidden><div class="run-head" id="r-head"></div>${section(
      "strength",
      "棋力",
      "",
      `<div id="r-strength"></div><div class="panels two-up">${panel(
        "c-win",
        "对这个对手的胜率",
        "横线是五五开。竖线是误差范围，空心点表示对局太少，不作数。方印是最强可信，圆圈是最近一次评测。",
      )}${panel("c-elo", "Elo 分差", "同一组对局换算成分差，0 表示和对手一样强。涨得越慢，说明离这个对手能量出的上限越近。")}</div><div id="twin-strength"></div>`,
    )}${section(
      "bench",
      "训练遥测",
      "",
      `<div class="controls" id="r-controls"></div><p class="sec-note">以下是学习端自己的读数，只说明训练是否正常，不能证明棋力变强。横轴设置同时作用于上面两张棋力曲线；顶部的小三角标出公告发生的轮次。</p><div class="panels two-up">${panel(
        "c-total",
        "总损失",
        "网络在训练数据上的总误差。一般先快后慢地下降；换开局库或改超参后会跳高再回落。",
      )}${panel(
        "c-split",
        "策略损失与价值损失",
        '把总误差拆成“下一手”和“输赢”两部分，看是哪一部分还在学。<span id="split-warn" class="warn-text"></span>',
      )}${panel(
        "c-wall",
        "每轮学习耗时",
        "学习端跑完一轮用的时间。突然变长通常是机器被抢占或数据没送到。",
      )}${panel("c-shards", "每轮吸收的棋谱分片", "每轮用掉几份自对弈棋谱。长期偏低说明对弈节点不够，学习端在等棋谱。")}</div><div id="twin-telemetry"></div>`,
    )}${section("run-notices", "公告", "", '<div id="r-notices"></div>')}${section(
      "milestones",
      "里程碑与棋谱",
      "",
      '<div id="r-evals"></div>',
    )}${section(
      "usage",
      "用量与参数",
      "",
      '<div id="r-usage"></div>',
    )}${section("shards", "最近的棋谱分片", "", '<div id="r-shards"></div>')}</div>`;
    const charts = Object.fromEntries(
      CHARTS.map((id) => [
        id,
        mountChart(root.querySelector<HTMLElement>(`#${id}`)!, id === "c-win" || id === "c-elo" ? 250 : 210),
      ]),
    );
    view = { root, id: params.id, charts };
  },
  unmount() {
    Object.values(view?.charts ?? {}).forEach((c) => c.destroy());
  },
  update(root, ctx) {
    if (!view) return;
    const d = ctx.detail;
    const main = root.querySelector<HTMLElement>("#r-main")!;
    if (!d || d.run?.id !== view.id) {
      main.hidden = true;
      setHtml(
        root.querySelector("#r-missing"),
        ctx.detailError
          ? `<div class="empty"><h3>打不开这条训练线</h3><p>${esc(ctx.detailError)}</p><p class="btn-row"><a class="btn" href="/" data-link>回到实况</a></p></div>`
          : '<p class="quiet loading">正在读取档案…</p>',
      );
      return;
    }
    setHtml(root.querySelector("#r-missing"), "");
    main.hidden = false;
    const r = d.run;
    const ratings = d.evals.map((e) => ({
      milestone: e.milestone,
      status: e.status,
      completed_at: e.completed_at,
      matches: e.matches,
    }));
    const s = summarize(ratings, groupChoice.get(r.id));
    const withRatings = { ...r, ratings };
    const admin = ctx.isAdmin() && !ctx.demo && r.status !== "completed";
    const spec = gameSpec(r.game);
    document.title = `${r.title} · 天元`;
    setHtml(
      root.querySelector("#r-head"),
      `<p class="crumb"><a href="/" data-link>实况</a> / 训练线</p><div class="run-head-row"><div><h1>${esc(r.title)}${ctx.demo ? demoChip : ""}</h1><p class="run-arm num">${esc(spec?.name || r.game)} · ${esc(r.arm)} · 种子 ${esc(r.seed)}</p></div><div class="run-head-act">${status(r.status)}<span>始于 ${stamp(r.created_at)}</span><span>更新于 ${ago(r.updated_at)}</span>${
        admin
          ? `<button class="btn small" data-action="run-status" data-run="${esc(r.id)}" data-status="${r.status === "active" ? "paused" : "active"}">${r.status === "active" ? "暂停训练" : "恢复训练"}</button>`
          : ""
      }</div></div>${spine(withRatings, s, true)}${spineLegend}`,
    );
    const p = s.strongest || s.latest;
    const picker =
      s.groups.length > 1
        ? `<label class="field inline">参照对手 <select data-change="anchor">${s.groups.map((g) => `<option value="${esc(g.key)}"${g === s.group ? " selected" : ""}>${esc(anchorText(g.match))}（${g.points.length} 次评测）</option>`).join("")}</select></label>`
        : s.group
          ? `<p class="run-vs">参照对手：${esc(anchorText(s.group.match))}</p>`
          : "";
    setHtml(
      root.querySelector("#r-strength"),
      `${picker}<div class="strength-grid">${dualStatus(
        withRatings,
        s,
      )}<div class="caveats"><h4>读这些数字之前</h4><ul>${caveats(p)
        .map((c) => `<li>${esc(c)}</li>`)
        .join("")}</ul></div></div>`,
    );
    setHtml(root.querySelector("#r-controls"), controls());
    drawStrength(view, d, s);
    drawTelemetry(view, d);
    setHtml(
      root.querySelector("#r-notices"),
      d.notices.length
        ? noticeList(d.notices, { withRun: false })
        : '<p class="quiet">这条线还没有公告。</p>',
    );
    setHtml(root.querySelector("#r-evals"), milestones(d));
    setHtml(root.querySelector("#r-usage"), usage(d));
    setHtml(root.querySelector("#r-shards"), shards(d));
  },
  action(name, el, ctx) {
    if (!view) return false;
    if (name === "pref") {
      Object.assign(prefs, { [el.dataset.pref ?? ""]: el.dataset.value });
      localStorage.setItem("tengen-chart", JSON.stringify(prefs));
      void this.update(view.root, ctx);
      view.root
        .querySelector<HTMLElement>(`[data-pref="${el.dataset.pref}"][data-value="${el.dataset.value}"]`)
        ?.focus({ preventScroll: true });
      return true;
    }
    if (name === "all-evals") {
      showAllEvals = !showAllEvals;
      void this.update(view.root, ctx);
      return true;
    }
    if (name === "replay") {
      const d = ctx.detail;
      const e = d?.evals.find((x) => x.milestone === Number(el.dataset.eval));
      const record = parseJson<SampleGame[]>(e?.sample_games_json, [])[Number(el.dataset.game)];
      if (!d || !e || !record) return true;
      ctx.replay({
        game: d.run.game,
        record,
        eyebrow: `第 ${e.milestone} 轮里程碑评测`,
        title: d.run.title,
      });
      return true;
    }
    return false;
  },
  change(name, el, ctx) {
    if (name !== "anchor" || !view) return;
    groupChoice.set(view.id, el.value);
    void this.update(view.root, ctx);
  },
};
