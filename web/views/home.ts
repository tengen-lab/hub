// 首页：透明度总览、训练线、公告、读数说明。
import { boardSvg, buildTimeline, emptyFrame, gameSpec, sideName } from "../boards";
import { anchorText, caveats, eloText, MIN_GAMES, summarize, type StrengthSummary } from "../strength";
import { opponentName, resultText } from "../theater";
import type { Ctx, Notice, Overview, RatedRun, View, WorkerRole } from "../types";
import {
  cn,
  cnText,
  dayOf,
  esc,
  hours,
  int,
  money,
  NOTICE,
  pct,
  REG_MODE,
  ROLE,
  section,
  setHtml,
  since,
  status,
  timeOf,
} from "../util";

export const demoChip = '<span class="chip-demo">示例</span>';

// ---------------------------------------------------------------- 谱线：每个里程碑是一枚子

export function spine(run: RatedRun, summary: StrengthSummary, big = false) {
  const span = Math.max(1, run.target_rounds);
  const at = (r: number) => ((100 * r) / span).toFixed(2);
  const stones: string[] = [];
  const evals = new Map((run.ratings || []).map((e) => [e.milestone, e]));
  const step = Math.max(1, run.milestone_interval || 1);
  // 里程碑太密时只画刻度，保留已评测的棋子
  const every = Math.max(1, Math.ceil(span / step / (big ? 64 : 48)));
  for (let m = step, i = 1; m <= span; m += step, i++) {
    const e = evals.get(m);
    if (!e && i % every) continue;
    const best = summary.strongest?.milestone === m;
    const last = summary.latest?.milestone === m;
    const cls = best ? "best" : !e ? "future" : e.status === "completed" ? "done" : "wait";
    stones.push(
      `<i class="sp ${cls}${last ? " last" : ""}" style="left:${at(m)}%" title="第 ${m} 轮${best ? " · 最强可信" : last ? " · 最近评测" : !e ? " · 未到" : e.status === "completed" ? " · 已评测" : " · 等待评测"}"></i>`,
    );
  }
  return (
    `<div class="spine${big ? " big" : ""}" role="img" aria-label="已训练 ${run.current_round} / ${run.target_rounds} 轮">` +
    `<div class="sp-line"><b style="width:${at(Math.min(run.current_round, span))}%"></b>${stones.join("")}</div>` +
    `<div class="sp-scale num"><span>第 0 轮</span><span>已训练 <b>${run.current_round}</b> / ${run.target_rounds} 轮</span></div></div>`
  );
}

export const spineLegend =
  '<div class="sp-legend"><span><i class="sp done"></i>已评测的里程碑</span><span><i class="sp done last"></i>最近一次评测</span><span><i class="sp best"></i>最强可信</span><span><i class="sp wait"></i>等待评测</span></div>';

// ---------------------------------------------------------------- 训练线条目

function headline(summary: StrengthSummary) {
  const p = summary.strongest || summary.latest;
  if (!p)
    return '<p class="run-nostrength">还没有评测结果</p><p class="run-vs">第一个里程碑完成并评测后，这里会显示对外部对手的胜率。</p>';
  return (
    `<p class="run-vs">对 ${esc(anchorText(p.match))}</p><p class="run-win num"><b>${pct(p.match.score).replace("%", "")}</b><small>%</small><span>胜率</span></p>` +
    `<p class="run-elo num">Elo ${eloText(p.rate)}　${int(p.match.games)} 盘</p>`
  );
}

export function dualStatus(run: RatedRun, summary: StrengthSummary) {
  const { latest, strongest } = summary;
  const behind = latest ? run.current_round - latest.milestone : 0;
  const lastBody = latest
    ? `<b class="num">第 ${latest.milestone} 轮</b><span class="num">${pct(latest.match.score)} · ${int(latest.match.games)} 盘</span><em>${
        behind > 0
          ? `训练已到第 ${run.current_round} 轮，后 ${behind} 轮未评测`
          : latest.match.kind === "smoke"
            ? "流程测试，不反映棋力"
            : latest.confident
              ? "对局数足够，读数可信"
              : "对局少，读数仅供参考"
      }</em>`
    : `<b class="num">第 ${run.current_round} 轮</b><em>尚未评测</em>`;
  const bestBody = strongest
    ? `<b class="num">第 ${strongest.milestone} 轮</b><span class="num">${pct(strongest.match.score)} · ${int(strongest.match.games)} 盘</span><em>${
        latest && strongest.milestone === latest.milestone
          ? "最近评测的就是最强的"
          : "之后的权重没有可靠地超过它"
      }</em>`
    : `<b>暂无</b><em>至少 ${MIN_GAMES} 盘且误差足够小才评定</em>`;
  return `<dl class="dual"><div class="dual-last"><dt><i></i>最新权重</dt><dd>${lastBody}</dd></div><div class="dual-best"><dt><i></i>最强可信评级</dt><dd>${bestBody}</dd></div></dl>`;
}

function runEntry(run: RatedRun, demo: boolean) {
  const s = summarize(run.ratings);
  const spec = gameSpec(run.game);
  return (
    `<article class="run"><div class="run-id"><p class="run-game">${esc(spec?.name || run.game)}${demo ? demoChip : ""}</p>` +
    `<h3><a href="/runs/${encodeURIComponent(run.id)}" data-link>${esc(run.title)}</a></h3>` +
    `<p class="run-arm num">${esc(run.arm)} · 种子 ${esc(run.seed)}</p><p>${status(run.status)}</p></div>` +
    `<div class="run-strength">${headline(s)}</div>${dualStatus(
      run,
      s,
    )}<div class="run-foot">${spine(run, s)}<p class="caveat">${esc(caveats(s.strongest || s.latest)[0])} <a href="/runs/${encodeURIComponent(run.id)}" data-link>完整档案与曲线</a></p></div></article>`
  );
}

const onlySmoke = (run: RatedRun) => {
  const ms = (run.ratings || []).flatMap((e) => e.matches);
  return ms.length > 0 && ms.every((m) => m.kind === "smoke");
};

function smokeList(runs: RatedRun[], demo: boolean) {
  if (!runs.length) return "";
  return `<div class="smoke"><h3>流程验证线</h3><p class="sec-note">评测时双方随机落子，只用来确认新棋种和新节点能跑通，不代表棋力。</p><ul class="plain-list">${runs
    .map(
      (r) =>
        `<li><a href="/runs/${encodeURIComponent(r.id)}" data-link>${esc(r.title)}</a>${demo ? demoChip : ""}<span class="num">${esc(r.arm)} · ${r.current_round}/${r.target_rounds} 轮</span>${status(r.status)}</li>`,
    )
    .join("")}</ul></div>`;
}

// ---------------------------------------------------------------- 公告

export function noticeList(notices: Notice[], { withRun = true, limit = 50 } = {}) {
  let day = "";
  return `<ol class="notices">${notices
    .slice(0, limit)
    .map((n) => {
      const d = dayOf(n.occurred_at);
      const head = d === day ? "" : d;
      day = d;
      return `<li><span class="nt-day num">${head.slice(5)}</span><div class="nt-body"><p class="nt-meta"><span class="nt-kind k-${esc(n.kind)}">${esc(NOTICE[n.kind] || n.kind)}</span>${
        withRun ? `<a href="/runs/${encodeURIComponent(n.run_id)}" data-link>${esc(n.run_title)}</a>` : ""
      }${n.round !== null && n.round !== undefined ? `<span class="num">第 ${n.round} 轮</span>` : ""}${`<time class="num" datetime="${esc(n.occurred_at)}">${timeOf(n.occurred_at)}</time>`}</p><p>${esc(n.body)}</p></div></li>`;
    })
    .join("")}</ol>`;
}

// ---------------------------------------------------------------- 首屏

function heroBoard(ov: Overview, demo: boolean) {
  const s = ov.latest_sample;
  if (!s) {
    const spec = gameSpec("go9")!;
    const f = emptyFrame("go9");
    return `<figure class="plate">${boardSvg(spec, f, { coords: false, label: "空棋盘，等待第一盘评测样局" })}<figcaption>等待第一盘评测样局</figcaption></figure>`;
  }
  const tl = buildTimeline(s.game, s.record);
  if (!tl) return "";
  const first = s.record.tengen_color !== "white";
  return (
    `<figure class="plate"><button class="plate-btn" data-action="replay-latest" aria-label="回放这盘棋">${boardSvg(
      tl.spec,
      tl.frames.at(-1)!,
      { coords: false, label: `${tl.spec.name}终局局面` },
    )}</button><figcaption><span>${demo ? demoChip : ""}最近一盘评测样局 · ${esc(s.run_title)}，第 ${s.milestone} 轮</span>` +
    `<span>天元执${sideName(s.game, first)}，对 ${esc(opponentName(s.record.opponent))}，${tl.labels.length} 手，天元${esc(resultText(s.record))}</span><button class="link" data-action="replay-latest">逐手回放</button></figcaption></figure>`
  );
}

function hero(ov: Overview, demo: boolean) {
  const s = ov.summary;
  const active = s.active_runs;
  const title = !s.total_runs
    ? "棋盘已经摆好，<br>等第一条训练线落子。"
    : active
      ? `${cnCount(active)}条训练线，<br>正在从零学棋。`
      : "训练线都已停下，<br>记录完整保留。";
  const [ev, evUnit] = cn(s.total_evals);
  const cost = s.cost;
  const costHtml =
    cost.estimated === null || cost.gpu_hour_rate === null
      ? '<dd class="num unset">未设单价</dd><dd class="fig-note">管理员填写每 GPU 小时单价后才会估算，不显示编出来的钱数</dd>'
      : `<dd class="num">${money(cost.estimated, cost.currency)}</dd><dd class="fig-note">${money(cost.gpu_hour_rate, cost.currency)} / GPU 小时${cost.basis ? `，${esc(cost.basis)}` : ""}</dd>`;
  return (
    `<div class="hero-text"><h1>${title}</h1>` +
    `<p class="hero-lede">网络只知道规则，不看人类棋谱，靠自己和自己下棋变强。外面的强引擎只用来当尺子。重启、事故和花掉的钱，都记在这里。</p>` +
    `<dl class="figs"><div class="fig-main"><dt>累计神经网络评估</dt><dd class="num"><b>${ev}</b><small>${evUnit}次</small></dd><dd class="fig-note">网络每看一个局面算一次，是训练用掉多少脑力的总账</dd></div>` +
    `<div><dt>自对弈棋局</dt><dd class="num">${cnText(s.total_games)}<small>盘</small></dd></div>` +
    `<div><dt>GPU 用时</dt><dd class="num">${hours(s.total_gpu_seconds)}<small>小时</small></dd><dd class="fig-note">各节点上报的任务耗时之和</dd></div>` +
    `<div><dt>估算花费</dt>${costHtml}</div></dl></div>${heroBoard(ov, demo)}`
  );
}
const cnCount = (n: number) =>
  ["零", "一", "两", "三", "四", "五", "六", "七", "八", "九", "十"][n] || String(n);

function ticker(ov: Overview) {
  const s = ov.summary;
  const live = ov.nodes.filter((n) => n.status === "online" || n.status === "idle");
  const by = (r: WorkerRole) => live.filter((n) => n.status === "online" && n.current_role === r).length;
  const idle = live.filter((n) => !n.current_role || n.status === "idle").length;
  const [mode, desc] = REG_MODE[s.registration_mode] || [s.registration_mode, ""];
  return (
    `<div class="tk tk-speed"><dt>当前速度</dt><dd class="num"><b>${int(s.live_sps)}</b> 次评估/秒</dd></div>` +
    `<div class="tk tk-nodes"><dt>在线节点 <span class="num">${s.online_nodes} / ${s.total_nodes}</span></dt><dd>${(
      ["learner", "actor", "evaluator"] as const
    )
      .map(
        (r) =>
          `<span class="role role-${r}${by(r) ? "" : " zero"}"><i></i>${ROLE[r]} <b class="num">${by(r)}</b></span>`,
      )
      .join(
        "",
      )}<span class="role role-idle${idle ? "" : " zero"}"><i></i>空闲 <b class="num">${idle}</b></span></dd></div>` +
    `<div class="tk"><dt>连续记录</dt><dd>${s.streaming_since ? since(s.streaming_since) : '<span class="num">—</span>'}</dd></div>` +
    `<div class="tk tk-reg"><dt>加入方式</dt><dd><a href="/connect" data-link><b>${esc(mode)}</b> ${esc(desc)}</a></dd></div>`
  );
}

// ---------------------------------------------------------------- 读数说明

const guide = () =>
  `<dl class="guide"><div><dt>胜率</dt><dd>对一个固定对手的得分率，和棋算半盘。对手是谁、每步算多少，都写在旁边。</dd></div>` +
  `<div><dt>Elo ± 误差</dt><dd>把胜率换算成分差：+100 大约是 64% 胜率。± 是约 95% 的误差范围，两个数的范围重叠，就不能说谁更强。</dd></div>` +
  `<div><dt>每步节点数</dt><dd>每下一手棋之前，引擎往后推算多少个局面。算得越多越强，所以对手的强弱要连同这个数一起看。</dd></div>` +
  `<div><dt>最新权重</dt><dd>刚训练出来的网络。它可能还没评测，也可能比上一个弱。</dd></div>` +
  `<div><dt>最强可信评级</dt><dd>先剔除少于 ${MIN_GAMES} 盘或误差太大的，再比误差下限，取最高的一个。刚上传、碰巧赢几盘的不会被算成最强。</dd></div>` +
  `<div><dt>训练损失</dt><dd>网络在自己的训练数据上的误差。它下降只说明训练在正常进行，不等于棋力变强，所以放在档案页的后半部分。</dd></div></dl>`;

// ---------------------------------------------------------------- 视图

function emptyRuns(ctx: Ctx) {
  return (
    `<div class="empty"><h3>还没有训练线</h3><p>管理员发布第一条训练线后，这里会出现它的棋力、进度和公告。想先看看页面长什么样，可以打开示例预览，里面全部是编造的演示数据。</p>` +
    `<p class="btn-row"><button class="btn primary" data-action="demo-on">打开示例实况预览</button>${
      ctx.isAdmin()
        ? '<a class="btn" href="/admin" data-link>发布训练线</a>'
        : '<a class="btn" href="/connect" data-link>登录或注册</a>'
    }</p></div>`
  );
}

export const home: View = {
  title: "实况",
  mount(root) {
    root.innerHTML = `<div class="hero" id="h-hero"></div><dl class="ticker" id="h-ticker"></dl>${section(
      "runs",
      "训练线",
      "",
      '<div id="h-runs"></div>',
    )}${section(
      "notices",
      "公告",
      "",
      '<div id="h-notices"></div>',
    )}${section("guide", "读数说明", "", guide())}`;
  },
  update(root, ctx) {
    const ov = ctx.overview;
    if (!ov) return;
    const demo = ctx.demo;
    setHtml(root.querySelector("#h-hero"), hero(ov, demo));
    setHtml(root.querySelector("#h-ticker"), ticker(ov));
    const shown = ov.runs.filter((r) => r.status !== "archived");
    const main = shown.filter((r) => !onlySmoke(r));
    setHtml(
      root.querySelector("#h-runs"),
      shown.length
        ? (main.length ? spineLegend : "") +
            main.map((r) => runEntry(r, demo)).join("") +
            smokeList(shown.filter(onlySmoke), demo)
        : emptyRuns(ctx),
    );
    const notices = ov.notices || [];
    setHtml(
      root.querySelector("#h-notices"),
      notices.length
        ? `<p class="sec-note">重启、抢占、换开局库、改超参，都用大白话写在这里，只增不改。时间为北京时间。</p>${noticeList(notices, { limit: 8 })}`
        : '<p class="quiet">还没有公告。训练中断、参数改动和数据问题发生时，管理员会写在这里。</p>',
    );
  },
};
