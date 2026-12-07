// 训练线档案，分四个标签：棋力、训练、棋谱、资源。
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearch } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, ladderQuery, runQuery } from "../api";
import { gameSpec } from "../boards";
import { Chart, type ChartSpec } from "../components/chart";
import { GameSummary } from "../components/game-summary";
import { collectKifu, type Kifu, KifuCard } from "../components/kifu";
import { RunTraining } from "../components/run-training";
import { RunUsage } from "../components/run-usage";
import { demoData, isDemoId } from "../demo";
import { int, pct, roundText, STATUS, roundName } from "../format";
import { useMe, useOverview, usePoll, useRoundGames, useRunGames, useTitle } from "../hooks";
import { CheckpointStrength } from "../components/checkpoint-strength";
import { type CheckpointHistory, checkpointHistory, ladderPools } from "../ladder";
import { buildPublicBoard, outsidePoints } from "../public-ladder";
import { demoMode, replay } from "../store";
import {
  anchorText,
  currentGroups,
  eloText,
  type RatedPoint,
  type StrengthSummary,
  summarize,
} from "../strength";
import type { RunDetail } from "../types";
import { ActionButton, DataTable, DemoChip, Measure, PagePending, Seg, Stamp, Status } from "../ui";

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
  // 样局不在档案里，选中这一轮才取
  const games = useRoundGames(d.run.id, e.milestone);
  const samples = games.data?.rounds.flatMap((r) => r.games) ?? [];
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
      {games.error && !games.data ? (
        <p className="quiet">棋谱加载失败：{games.error.message}</p>
      ) : games.isPending ? (
        <p className="quiet">正在加载棋谱…</p>
      ) : samples.length > 0 && (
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

/** 历代权重的天梯分，棋力页和训练页共用 */
function useHistory(d: RunDetail, demo: boolean) {
  const { overview } = useOverview();
  const cluster = import.meta.env.DEV && demo ? demoData().overview : overview;
  return useMemo(() => {
    const run = { ...d.run, status: d.run.status === "archived" ? ("completed" as const) : d.run.status, ratings: d.evals };
    const runs = [...(cluster?.runs ?? []).filter((r) => r.id !== run.id), run];
    return checkpointHistory(run, ladderPools(runs));
  }, [d.run, d.evals, cluster?.runs]);
}

function Strength({ d, demo }: { d: RunDetail; demo: boolean }) {
  const [anchor, setAnchor] = useState<string>();
  const [metric, setMetric] = useState<Metric>("win");
  const [picked, setPicked] = useState<number>();
  const summary = useMemo(() => summarize(d.evals, anchor), [d.evals, anchor]);
  const spec = useMemo(() => strengthSpec(summary, metric), [summary, metric]);
  const { groups, group, latest, strongest } = summary;
  const history = useHistory(d, demo);
  const checkpoints =
    history &&
    (!anchor || anchor === CHECKPOINTS || !group);
  const listed = useMemo(() => {
    const fresh = currentGroups(groups, d.evals);
    // 外部对手全停测又没有历代权重时，仍列出旧对手，否则无可选
    const list = fresh.length || history ? fresh : groups;
    // 正在看的对手即使已停测也留在列表里，下拉框才和图对得上
    return !checkpoints && group && !list.includes(group) ? [...list, group] : list;
  }, [groups, d.evals, history, checkpoints, group]);
  const pending = d.evals.filter((e) => e.status !== "completed");
  const wait = pending.length
    ? pending.map((e) => {
        const jobs = d.active_leases.filter((l) => l.task_kind === "eval_milestone" && l.milestone === e.milestone);
        const isSliced = Boolean(e.slices_total && e.slices_total > 0);
        const inFlightGames = jobs.reduce((sum, l) => sum + Math.max(0, l.last_games_done), 0);
        const doneGames = isSliced ? (e.slice_games_done ?? 0) + inFlightGames : (jobs[0]?.last_games_done ?? 0);
        // 五子棋每组开局按三种规则各下一遍，总盘数另算，这里只报已下的
        const total = gameSpec(d.run.game)?.kind === "gomoku"
          ? null
          : isSliced
            ? (e.slice_games_total ?? null)
            : (jobs[0]?.opening_games ?? null);
        const done = isSliced && total
          ? Math.min(1, doneGames / total)
          : e.status === "pending"
            ? 0
            : e.status === "running"
              ? (total ? Math.min(1, doneGames / total) : 0)
              : 1;
        const sliceNote = isSliced ? `（${e.slices_done ?? 0}/${e.slices_total} 对手${jobs.length > 1 ? `，${jobs.length} 机并行` : ""}）` : "";
        const text = `${STATUS[e.status]?.[0] ?? e.status}${sliceNote}${doneGames > 0 ? `，已下 ${int(doneGames)}${total ? ` / ${int(total)}` : ""} 盘` : ""}`;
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
        {listed.length + Number(Boolean(history)) > 1 ? (
          <label className="field inline">
            对手
            <select
              className="unit-text"
              value={checkpoints ? CHECKPOINTS : group?.key}
              onChange={(ev) => setAnchor(ev.target.value)}
            >
              {history && <option value={CHECKPOINTS}>历代权重</option>}
              {listed.toSorted((a, b) => a.match.anchor.localeCompare(b.match.anchor) || (a.match.anchor_budget ?? 0) - (b.match.anchor_budget ?? 0)).map((g) => (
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


/** 公开天梯上这条线定级了的各代，平移到内部天梯分的刻度上，叠在训练页的天梯分图上。 */
function useOutside(d: RunDetail, history: CheckpointHistory | null) {
  const { data } = useQuery({ ...ladderQuery(d.run.game), staleTime: 60_000 });
  return useMemo(() => {
    return outsidePoints(data ? buildPublicBoard(data) : null, d.run.id, history?.points ?? []);
  }, [data, d.run.id, history]);
}

function Train({ d, demo }: { d: RunDetail; demo: boolean }) {
  const history = useHistory(d, demo);
  return <RunTraining d={d} history={history} outside={useOutside(d, history)} />;
}

/** 样局不在档案里，打开这一页才取；从新到旧先取 8 轮，滚到底部附近再取更早的。 */
function Games({ d, demo }: { d: RunDetail; demo: boolean }) {
  const done = d.evals.filter((e) => e.status === "completed").map((e) => e.milestone).join(",");
  const { rounds: data, error, isPending, hasMore, loadMore, loadingMore } = useRunGames(d.run.id, done);
  const rounds = useMemo(() => {
    const by = new Map<number, Kifu[]>();
    for (const it of collectKifu(data ? [{ run: d.run, games: { rounds: data } }] : [])) by.set(it.milestone, [...(by.get(it.milestone) ?? []), it]);
    return [...by].sort((a, b) => b[0] - a[0]);
  }, [d.run, data]);
  const sentinel = useRef<HTMLDivElement>(null);
  const more = useRef(loadMore);
  more.current = loadMore;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore) return;
    // 离底部还有一屏多就开始取，滚到时多半已经到了
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && more.current(), { rootMargin: "1200px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, rounds.length]);
  if (!data) return isPending ? <PagePending inline /> : <p className="quiet loading">棋谱加载失败：{error?.message}</p>;
  if (!rounds.length) return <p className="quiet">还没有棋谱。</p>;
  return (
    <>
      {rounds.map(([milestone, items]) => (
        <section className="round-games" key={milestone}>
          <h3><span className="num">{roundName(milestone)}</span><Stamp t={items[0].at} /></h3>
          <ul className="kifus">
            {items.map((it) => <KifuCard key={it.record.game_id} it={it} demo={demo} />)}
          </ul>
        </section>
      ))}
      {hasMore && (
        <div ref={sentinel} className="more-games">
          {error ? (
            <button type="button" className="btn small" onClick={loadMore}>更早的棋谱加载失败，点此重试</button>
          ) : (
            <span className="quiet">{loadingMore ? "正在加载更早的轮次…" : "往下滚动加载更早的轮次"}</span>
          )}
        </div>
      )}
    </>
  );
}

/** 档案头：标题、状态和标签。首页已有这条线时先画出来，不等档案数据。 */
function ArchiveHead({ r, demo }: { r: RunDetail["run"]; demo: boolean }) {
  const { isAdmin } = useMe();
  const game = gameSpec(r.game)?.name ?? r.game;
  useTitle(r.title);
  return (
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
  );
}

function ArchiveBody({ d, demo }: { d: RunDetail; demo: boolean }) {
  const { tab } = useSearch({ from: "/runs/$id" });
  return (
    <div className="tab-body ink-in" key={tab ?? "strength"}>
      {tab === "train" ? (
        <Train d={d} demo={demo} />
      ) : tab === "games" ? (
        <Games d={d} demo={demo} />
      ) : tab === "usage" ? (
        <RunUsage d={d} />
      ) : (
        <Strength d={d} demo={demo} />
      )}
    </div>
  );
}

export function RunPage() {
  const { id } = useParams({ from: "/runs/$id" });
  const demo = import.meta.env.DEV && isDemoId(id);
  // 打开示例档案的链接等于进入示例模式，打开真实档案则退出
  useEffect(() => demoMode.set(demo), [demo]);
  const poll = usePoll();
  const q = useQuery({ ...runQuery(id), enabled: !demo, refetchInterval: poll });
  const { overview } = useOverview();
  const d = import.meta.env.DEV && demo ? demoData().details[id] : q.data;
  // 档案数据大、到得慢；首页已有这条线时，先把档案头画出来，正文到了再晕开
  const early = !demo && q.isPending ? overview?.runs.find((r) => r.id === id) : undefined;
  const head = d?.run ?? early;
  if (head)
    return (
      <div key={id}>
        <ArchiveHead r={head} demo={demo} />
        {d ? <ArchiveBody d={d} demo={demo} /> : <PagePending inline />}
      </div>
    );
  if (!demo && q.isPending) return <PagePending />;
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
