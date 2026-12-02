// 棋谱库：汇集各训练线里程碑评测留下的样局。
import { useQueries } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { buildTimeline, type GameKind, gameSpec, ruleLabel, sideName } from "../boards";
import { api } from "../api";
import { Board } from "../components/board";
import { opponentName, ResultStatus } from "../components/theater";
import { demoData } from "../demo";
import { parseJson } from "../format";
import { useOverview, useTitle } from "../hooks";
import { DemoToggle } from "../shell";
import { replay } from "../store";
import type { RunDetail, SampleGame } from "../types";
import { DemoChip, Seg, Stamp } from "../ui";

const NAMES: Record<GameKind, string> = { go: "围棋", gomoku: "五子棋", xiangqi: "象棋", othello: "黑白棋" };
type Filter = GameKind | "all";
const KINDS: GameKind[] = ["go", "gomoku", "xiangqi", "othello"];

interface Kifu {
  game: string;
  title: string;
  milestone: number;
  at: string;
  record: SampleGame;
  n: number;
}

function collect(details: RunDetail[]): Kifu[] {
  return details
    .flatMap((d) =>
      d.evals
        .filter((e) => e.status === "completed")
        .flatMap((e) =>
          parseJson<SampleGame[]>(e.sample_games_json, []).map((record, i) => ({
            game: d.run.game,
            title: d.run.title,
            milestone: e.milestone,
            at: e.completed_at ?? "",
            record,
            n: i + 1,
          })),
        ),
    )
    .sort((a, b) => (a.at < b.at ? 1 : -1));
}

function Card({ it, demo }: { it: Kifu; demo: boolean }) {
  const tl = useMemo(() => buildTimeline(it.game, it.record), [it]);
  if (!tl) return null;
  return (
    <li className="kifu">
      <button
        type="button"
        aria-label={`回放：${it.title}`}
        onClick={() =>
          replay.set({
            game: it.game,
            record: it.record,
            eyebrow: `第 ${it.milestone} 轮里程碑评测`,
            title: it.title,
            demo,
          })
        }
      >
        <Board spec={tl.spec} frame={tl.frames.at(-1)!} coords={false} label={`${tl.spec.name}终局局面`} />
      </button>
      <div>
        <h3>
          {it.title}
          {demo && <DemoChip />}
        </h3>
        <p className="num">
          第 {it.milestone} 轮 · 第 {it.n} 局 · {tl.labels.length} 手
        </p>
        <p>
          天元执{sideName(it.game, it.record.tengen_color !== "white")}，对 {opponentName(it.record.opponent)}
        </p>
        <p>{ruleLabel(it.game, it.record.rule)}</p>
        <p>
          <ResultStatus rec={it.record} /> <Stamp t={it.at} />
        </p>
      </div>
    </li>
  );
}

export function Games() {
  useTitle("棋谱");
  const { overview, demo } = useOverview();
  const [filter, setFilter] = useState<Filter>("all");
  const runs = overview?.runs.filter((r) => r.ratings.some((e) => e.status === "completed")) ?? [];
  const results = useQueries({
    queries: demo
      ? []
      : runs.map((r) => ({
          // 评测没有新增就不重复拉取整份档案
          queryKey: ["run-games", r.id, r.ratings.filter((e) => e.status === "completed").length],
          queryFn: () => api<RunDetail>(`/api/v1/runs/${encodeURIComponent(r.id)}`),
          staleTime: Infinity,
        })),
  });
  const items = demo
    ? collect(Object.values(demoData().details))
    : collect(results.flatMap((q) => q.data ?? []));
  const pending = !overview || results.some((q) => q.isPending);
  const kinds = KINDS.filter((k) => items.some((i) => gameSpec(i.game)?.kind === k));
  const active = filter !== "all" && kinds.includes(filter) ? filter : "all";
  const shown = items.filter((i) => active === "all" || gameSpec(i.game)?.kind === active).slice(0, 60);
  return (
    <>
      <div className="page-head">
        <h1>棋谱库</h1>
        <p>每次里程碑评测会留下几盘样局。胜率只说明谁赢得多，它怎么下的要看棋。</p>
      </div>
      {kinds.length > 1 && (
        <div className="controls games-filter">
          <Seg<Filter>
            label="棋种"
            value={active}
            options={[["all", "全部"], ...kinds.map((k): [Filter, string] => [k, NAMES[k]])]}
            onChange={setFilter}
          />
        </div>
      )}
      {shown.length ? (
        <ul className="kifus">
          {shown.map((it) => (
            <Card key={it.record.game_id} it={it} demo={demo} />
          ))}
        </ul>
      ) : pending ? (
        <p className="quiet loading">正在收集棋谱…</p>
      ) : (
        <div className="empty">
          <h3>还没有棋谱</h3>
          <p>里程碑评测完成后，样局会自动出现在这里。</p>
          <p className="btn-row">
            <DemoToggle className="btn primary" on="打开示例实况预览" off="退出示例预览" />
          </p>
        </div>
      )}
    </>
  );
}
