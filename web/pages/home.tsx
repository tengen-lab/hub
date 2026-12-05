// 首页：总览、训练线、公告。
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { buildTimeline, gameSpec, type Timeline } from "../boards";
import { Board } from "../components/board";
import { GameSummary } from "../components/game-summary";
import { NoticeList } from "../components/notices";
import { Spark } from "../components/rating";
import { cn, fmtP, int, money, pct, ROLE, roundText, roundName } from "../format";
import { useOverview, useTitle } from "../hooks";
import { buildLadder, checkpointHistory, ladderPools, type CheckpointHistory, type Ladder } from "../ladder";
import { replay } from "../store";
import { anchorText, eloText, type StrengthSummary, summarize } from "../strength";
import type { Overview, RatedRun } from "../types";
import { DemoChip, Measure, PagePending, Section, Status } from "../ui";

// ---------------------------------------------------------------- 首屏

/** 最近一盘评测样局，棋盘按那盘棋的棋种画。 */
function LatestGame({ s, tl, arm, demo }: { s: NonNullable<Overview["latest_sample"]>; tl: Timeline; arm: string; demo: boolean }) {
  const item = { game: s.game, record: s.record, arm, milestone: s.milestone, at: s.completed_at, demo };
  const open = () => replay.set(item);
  const numbered = /^(\d+) (.+)$/.exec(tl.spec.name);
  return (
    <figure className="plate">
      <button type="button" className="plate-btn" aria-label="回放这盘棋" onClick={open}>
        <Board spec={tl.spec} frame={tl.frames.at(-1)!} coords={false} label={`${tl.spec.name}终局局面`} />
      </button>
      <figcaption>
        <span>
          {demo && <DemoChip />}最近一盘{numbered ? <Measure value={numbered[1]} unit={numbered[2]} /> : tl.spec.name}评测
        </span>
        <GameSummary item={item} moves={tl.total} />
        <button type="button" className="link" onClick={open}>
          逐手回放
        </button>
      </figcaption>
    </figure>
  );
}

function Hero({ ov, demo }: { ov: Overview; demo: boolean }) {
  const s = ov.summary;
  const sample = ov.latest_sample;
  const sampleRun = sample && ov.runs.find((r) => r.id === sample.run_id && r.status !== "archived");
  const tl = sample && sampleRun && buildTimeline(sample.game, sample.record);
  const [games, gamesUnit] = cn(s.total_games);
  const [evals, evalsUnit] = cn(s.total_evals);
  const { estimated, gpu_hour_rate: rate, currency, basis } = s.cost;
  return (
    <div className={tl ? "hero" : s.total_runs ? "hero solo" : "hero start"}>
      <div className="hero-text">
        {!s.total_runs ? (
          <>
            <h1>训练还没开始</h1>
            <p className="hero-lede">不看人类棋谱，靠自己和自己下棋变强。</p>
            <p className="btn-row">
              <Link className="btn primary" to="/connect">
                接入机器
              </Link>
            </p>
          </>
        ) : (
          <>
            <dl className="figs">
              <div className="fig-main">
                <dt>自对弈棋局</dt>
                <dd className="num">
                  <Measure value={<b>{games}</b>} unit={`${gamesUnit}盘`} />
                </dd>
              </div>
              <div>
                <dt>推演局面</dt>
                <dd className="num">
                  <Measure value={evals} unit={`${evalsUnit}次`} />
                </dd>
              </div>
              <div>
                <dt>累计计算量</dt>
                <dd className="num">
                  <Measure value={fmtP(s.total_flops / 1e15)} unit="PFLOPs" />
                </dd>
              </div>
              {estimated !== null && (
                <div>
                  <dt>估算花费</dt>
                  <dd className="num">{money(estimated, currency)}</dd>
                  {(rate !== null || basis) && (
                    <dd className="fig-note">
                      {rate !== null
                        ? `${money(rate, currency)} / GPU 小时${basis ? `，${basis}` : ""}`
                        : basis}
                    </dd>
                  )}
                </div>
              )}
            </dl>
            <Ticker ov={ov} />
          </>
        )}
      </div>
      {sample && sampleRun && tl && <LatestGame s={sample} tl={tl} arm={sampleRun.arm} demo={demo} />}
      {!s.total_runs && <i className="stone" aria-hidden="true" />}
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
  const actors = live.filter((n) => n.status === "online" && n.current_role === "actor");
  const measured = actors.filter((n) => n.actor_sps !== null).length;
  return (
    <dl className="ticker">
      <div className="tk">
        <dt>当前自对弈速度</dt>
        <dd className="num">
          {actors.length && !measured ? "等待实测" : <Measure value={<b>{int(s.live_sps)}</b>} unit="次推演/秒" />}
          {measured > 0 && measured < actors.length && <small>（<Measure value={`${measured}/${actors.length}`} unit="台" />已实测）</small>}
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
          {[...roles, ["idle", "空闲", idle] as const, ["offline", "离线", s.total_nodes - s.online_nodes] as const].map(([r, name, n]) => n > 0 && (
            <span key={r} className={`role role-${r}`} aria-label={`${name} ${n} 台`}>
              {Array.from({ length: n }, (_, i) => <i key={i} />)}{name}
            </span>
          ))}
        </dd>
      </div>
    </dl>
  );
}

// ---------------------------------------------------------------- 训练线

function Headline({ summary, history }: { summary: StrengthSummary; history: CheckpointHistory | null }) {
  const current = history?.points.at(-1);
  const first = history?.points[0];
  const gain = current && first ? Math.round(current.elo - first.elo) : 0;
  if (current && first) return (
    <div className="run-strength">
      <p className="run-vs">{roundName(current.milestone)}比{roundName(first.milestone)}{gain < 0 ? "弱" : "强"}</p>
      <p className="run-win num"><Measure value={<b>{int(Math.abs(gain))}</b>} unit="分" /></p>
      <p className="run-elo"><Link to="/ladder">看天元在业内的排名</Link></p>
    </div>
  );
  const p = summary.strongest || summary.latest;
  if (!p)
    return (
      <div className="run-strength">
        <p className="run-vs">还没有评测结果</p>
      </div>
    );
  return (
    <div className="run-strength">
      <p className="run-vs unit-text">对 {anchorText(p.match)}</p>
      <p className="run-win num">
        <b>{pct(p.match.score).replace("%", "")}</b>
        <small>%</small>
        <span>胜率</span>
      </p>
      <p className="run-elo num">
        Elo {eloText(p.rate)}　<Measure value={int(p.match.games)} unit="盘" />
      </p>
    </div>
  );
}

function RunEntry({ run, summary, history }: { run: RatedRun; summary: StrengthSummary; history: CheckpointHistory | null }) {
  const game = gameSpec(run.game)?.name ?? run.game;
  return (
    <article className="run">
      <div className="run-id">
        {!run.title.includes(game.replace(/^中国/, "")) && <p className="run-game">{game}</p>}
        <h3>
          <Link to="/runs/$id" params={{ id: run.id }}>
            {run.title}
          </Link>
        </h3>
        <p className="run-state">
          <Status s={run.status} />
          <span className="num">{roundText(run)}</span>
        </p>
      </div>
      <Headline summary={summary} history={history} />
      <Spark summary={summary} history={history} />
    </article>
  );
}

const onlySmoke = (run: RatedRun) => {
  const ms = run.ratings.flatMap((e) => e.matches);
  return ms.length > 0 && ms.every((m) => m.kind === "smoke");
};

function Runs({ ov }: { ov: Overview }) {
  const previews = useMemo(() => {
    const pools = ladderPools(ov.runs);
    const ladders = new Map<string, Ladder>();
    return new Map(ov.runs.map(run => {
      const summary = summarize(run.ratings);
      const history = run.status === "paused" || run.status === "archived" ? null :
        checkpointHistory(run, pools, pool => {
          const ladder = ladders.get(pool.key) ?? buildLadder(pool);
          ladders.set(pool.key, ladder);
          return ladder;
        });
      return [run.id, { summary, history }];
    }));
  }, [ov.runs]);
  const shown = ov.runs.filter((r) => r.status !== "archived" && r.status !== "paused");
  const main = shown.filter((r) => !onlySmoke(r));
  const smoke = shown.filter(onlySmoke);
  if (!shown.length) return <p className="quiet">训练线都已暂停或归档。</p>;
  return (
    <>
      {main.map((r) => (
        <RunEntry key={r.id} run={r} {...previews.get(r.id)!} />
      ))}
      {smoke.length > 0 && (
        <div className="smoke">
          <h3>流程验证线</h3>
          <p className="sec-note">双方随机落子，只确认流程能跑通。</p>
          <ul className="plain-list">
            {smoke.map((r) => (
              <li key={r.id}>
                <Link to="/runs/$id" params={{ id: r.id }}>
                  {r.title}
                </Link>
                <span className="num">
                  {r.arm} · {roundText(r)}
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

export function Home() {
  useTitle("实况");
  const { overview: ov, demo, error } = useOverview();
  if (!ov) return error ? <p className="quiet loading">数据加载失败：{error.message}</p> : <PagePending />;
  return (
    <>
      <Hero ov={ov} demo={demo} />
      {ov.summary.total_runs > 0 && (
        <Section id="runs" title="训练线">
          <Runs ov={ov} />
        </Section>
      )}
      {ov.notices.length > 0 && (
        <Section id="notices" title="公告">
          <NoticeList notices={ov.notices} first={3} />
        </Section>
      )}
    </>
  );
}
