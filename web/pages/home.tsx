// 首页：透明度总览、训练线、公告、读数说明。
import { Link } from "@tanstack/react-router";
import { buildTimeline, emptyFrame, gameSpec, sideName } from "../boards";
import { Board } from "../components/board";
import { NoticeList } from "../components/notices";
import { DualStatus, Spine, SpineLegend } from "../components/rating";
import { opponentName, resultText } from "../components/theater";
import { cn, cnText, hours, int, money, pct, REG_MODE, ROLE } from "../format";
import { useMe, useOverview, useTitle } from "../hooks";
import { replay } from "../store";
import { anchorText, caveats, eloText, MIN_GAMES, type StrengthSummary, summarize } from "../strength";
import type { Overview, RatedRun } from "../types";
import { DemoToggle } from "../shell";
import { DemoChip, Section, Since, Status } from "../ui";

// ---------------------------------------------------------------- 首屏

function LatestGame({ ov, demo }: { ov: Overview; demo: boolean }) {
  const s = ov.latest_sample;
  const tl = s && buildTimeline(s.game, s.record);
  if (!s || !tl)
    return (
      <figure className="plate">
        <Board
          spec={gameSpec("go9")!}
          frame={emptyFrame("go9")}
          coords={false}
          label="空棋盘，等待第一盘评测样局"
        />
        <figcaption>等待第一盘评测样局</figcaption>
      </figure>
    );
  const open = () =>
    replay.set({
      game: s.game,
      record: s.record,
      eyebrow: `第 ${s.milestone} 轮里程碑评测`,
      title: s.run_title,
      demo,
    });
  return (
    <figure className="plate">
      <button type="button" className="plate-btn" aria-label="回放这盘棋" onClick={open}>
        <Board spec={tl.spec} frame={tl.frames.at(-1)!} coords={false} label={`${tl.spec.name}终局局面`} />
      </button>
      <figcaption>
        <span>
          {demo && <DemoChip />}最近一盘评测样局 · {s.run_title}，第 {s.milestone} 轮
        </span>
        <span>
          天元执{sideName(s.game, s.record.tengen_color !== "white")}，对 {opponentName(s.record.opponent)}，
          {tl.labels.length} 手，天元{resultText(s.record)}
        </span>
        <button type="button" className="link" onClick={open}>
          逐手回放
        </button>
      </figcaption>
    </figure>
  );
}

const COUNT = ["零", "一", "两", "三", "四", "五", "六", "七", "八", "九", "十"];

function Hero({ ov, demo }: { ov: Overview; demo: boolean }) {
  const s = ov.summary;
  const [l1, l2] = !s.total_runs
    ? ["还没有训练线，", "等待第一条启动。"]
    : s.active_runs
      ? [COUNT[s.active_runs] ? `${COUNT[s.active_runs]}条训练线，` : `${s.active_runs} 条训练线，`, "正在从零学棋。"]
      : ["当前没有运行中的训练线，", "历史记录完整保留。"];
  const [evals, unit] = cn(s.total_evals);
  const { estimated, gpu_hour_rate: rate, currency, basis } = s.cost;
  return (
    <div className="hero">
      <div className="hero-text">
        <h1>
          {l1}
          <br />
          {l2}
        </h1>
        <p className="hero-lede">不看人类棋谱，靠自己和自己下棋变强。</p>
        <dl className="figs">
          <div className="fig-main">
            <dt>累计神经网络评估</dt>
            <dd className="num">
              <b>{evals}</b>
              <small>{unit}次</small>
            </dd>
          </div>
          <div>
            <dt>自对弈棋局</dt>
            <dd className="num">
              {cnText(s.total_games)}
              <small>盘</small>
            </dd>
          </div>
          <div>
            <dt>GPU 用时</dt>
            <dd className="num">
              {hours(s.total_gpu_seconds)}
              <small>小时</small>
            </dd>
          </div>
          {estimated !== null && rate !== null && (
            <div>
              <dt>估算花费</dt>
              <dd className="num">{money(estimated, currency)}</dd>
              <dd className="fig-note">
                {money(rate, currency)} / GPU 小时{basis && `，${basis}`}
              </dd>
            </div>
          )}
        </dl>
      </div>
      <LatestGame ov={ov} demo={demo} />
    </div>
  );
}

function Ticker({ ov }: { ov: Overview }) {
  const s = ov.summary;
  const live = ov.nodes.filter((n) => n.status === "online" || n.status === "idle");
  const roles = (["learner", "actor", "evaluator"] as const).map(
    (r) => [r, ROLE[r], live.filter((n) => n.status === "online" && n.current_role === r).length] as const,
  );
  const idle = live.filter((n) => !n.current_role || n.status === "idle").length;
  const [mode, desc] = REG_MODE[s.registration_mode];
  return (
    <dl className="ticker">
      <div className="tk">
        <dt>当前速度</dt>
        <dd className="num">
          <b>{int(s.live_sps)}</b> 次评估/秒
        </dd>
      </div>
      <div className="tk tk-nodes">
        <dt>
          在线节点{" "}
          <span className="num">
            {s.online_nodes} / {s.total_nodes}
          </span>
        </dt>
        <dd>
          {[...roles, ["idle", "空闲", idle] as const].map(([r, name, n]) => (
            <span key={r} className={`role role-${r}${n ? "" : " zero"}`}>
              <i />
              {name} <b className="num">{n}</b>
            </span>
          ))}
        </dd>
      </div>
      <div className="tk">
        <dt>连续记录</dt>
        <dd>{s.streaming_since ? <Since t={s.streaming_since} /> : <span className="num">—</span>}</dd>
      </div>
      <div className="tk tk-reg">
        <dt>加入方式</dt>
        <dd>
          <Link to="/connect">
            <b>{mode}</b> {desc}
          </Link>
        </dd>
      </div>
    </dl>
  );
}

// ---------------------------------------------------------------- 训练线

function Headline({ summary }: { summary: StrengthSummary }) {
  const p = summary.strongest || summary.latest;
  if (!p)
    return (
      <div className="run-strength">
        <p className="run-nostrength">还没有评测结果</p>
        <p className="run-vs">第一个里程碑评测完成后，这里会显示评测胜率。</p>
      </div>
    );
  return (
    <div className="run-strength">
      <p className="run-vs">对 {anchorText(p.match)}</p>
      <p className="run-win num">
        <b>{pct(p.match.score).replace("%", "")}</b>
        <small>%</small>
        <span>胜率</span>
      </p>
      <p className="run-elo num">
        Elo {eloText(p.rate)}　{int(p.match.games)} 盘
      </p>
    </div>
  );
}

function RunEntry({ run, demo }: { run: RatedRun; demo: boolean }) {
  const s = summarize(run.ratings);
  return (
    <article className="run">
      <div className="run-id">
        <p className="run-game">
          {gameSpec(run.game)?.name ?? run.game}
          {demo && <DemoChip />}
        </p>
        <h3>
          <Link to="/runs/$id" params={{ id: run.id }}>
            {run.title}
          </Link>
        </h3>
        <p className="run-arm num">
          {run.arm} · 种子 {run.seed}
        </p>
        <p>
          <Status s={run.status} />
        </p>
      </div>
      <Headline summary={s} />
      <DualStatus run={run} summary={s} />
      <div className="run-foot">
        <Spine run={run} summary={s} />
        <p className="caveat">
          {caveats(s.strongest || s.latest)[0]}{" "}
          <Link to="/runs/$id" params={{ id: run.id }}>
            完整档案与曲线
          </Link>
        </p>
      </div>
    </article>
  );
}

const onlySmoke = (run: RatedRun) => {
  const ms = run.ratings.flatMap((e) => e.matches);
  return ms.length > 0 && ms.every((m) => m.kind === "smoke");
};

function Runs({ ov, demo }: { ov: Overview; demo: boolean }) {
  const { isAdmin } = useMe();
  const shown = ov.runs.filter((r) => r.status !== "archived");
  const main = shown.filter((r) => !onlySmoke(r));
  const smoke = shown.filter(onlySmoke);
  if (!shown.length)
    return (
      <div className="empty">
        <h3>还没有训练线</h3>
        <p>
          管理员发布第一条训练线后，这里会显示它的棋力、进度和公告。如果想先体验页面效果，可以打开示例实况预览（里面全是编造的演示数据）。
        </p>
        <p className="btn-row">
          <DemoToggle className="btn primary" on="打开示例实况预览" off="退出示例预览" />
          {isAdmin ? (
            <Link className="btn" to="/admin">
              发布训练线
            </Link>
          ) : (
            <Link className="btn" to="/connect">
              登录或注册
            </Link>
          )}
        </p>
      </div>
    );
  return (
    <>
      {main.length > 0 && <SpineLegend />}
      {main.map((r) => (
        <RunEntry key={r.id} run={r} demo={demo} />
      ))}
      {smoke.length > 0 && (
        <div className="smoke">
          <h3>流程验证线</h3>
          <p className="sec-note">评测时双方随机落子，只用来确认新棋种和新节点能跑通，不代表棋力。</p>
          <ul className="plain-list">
            {smoke.map((r) => (
              <li key={r.id}>
                <Link to="/runs/$id" params={{ id: r.id }}>
                  {r.title}
                </Link>
                {demo && <DemoChip />}
                <span className="num">
                  {r.arm} · {r.current_round}/{r.target_rounds} 轮
                </span>
                <Status s={r.status} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- 读数说明

const GUIDE = [
  ["胜率", "对固定对手的得分率，和棋算半盘。对手是谁、每步算多少，都标在旁边。"],
  [
    "Elo ± 误差",
    "把胜率换算成分差，+100 约等于 64% 胜率。± 表示约 95% 的误差范围，两个区间重叠时，无法判断谁更强。",
  ],
  ["每步节点数", "每走一步棋之前，引擎向前推算的局面数。算得越多越强，看对手强弱时要结合这个数字。"],
  ["最新权重", "刚训练出来的权重，可能还没评测，也可能比上一版弱。"],
  [
    "最强可信权重",
    `先剔除对局少于 ${MIN_GAMES} 盘或误差过大的评测，再按误差下限取最高的一个。刚上传、碰巧赢几盘的不会被算作最强。`,
  ],
  [
    "训练损失",
    "模型在训练数据上的误差。它下降只说明训练在正常进行，不代表棋力变强，详情见训练线档案页。",
  ],
];

export function Home() {
  useTitle("实况");
  const { overview: ov, demo, error } = useOverview();
  if (!ov) return <p className="quiet loading">{error ? `数据加载失败：${error.message}` : "正在加载实况…"}</p>;
  return (
    <>
      <Hero ov={ov} demo={demo} />
      <Ticker ov={ov} />
      <Section id="runs" title="训练线">
        <Runs ov={ov} demo={demo} />
      </Section>
      <Section id="notices" title="公告">
        {ov.notices.length ? (
          <>
            <p className="sec-note">时间为北京时间。</p>
            <NoticeList notices={ov.notices.slice(0, 8)} />
          </>
        ) : (
          <p className="quiet">暂无公告。训练中断、参数调整或数据异常时，管理员会在这里说明。</p>
        )}
      </Section>
      <Section id="guide" title="指标说明">
        <dl className="guide">
          {GUIDE.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </Section>
    </>
  );
}
