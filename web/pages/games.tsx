// 棋谱库：汇集各训练线里程碑评测留下的样局。
import { useQueries } from "@tanstack/react-query";
import { useState } from "react";
import { type GameKind, gameSpec } from "../boards";
import { api } from "../api";
import { collectKifu, KifuCard } from "../components/kifu";
import { demoData } from "../demo";
import { useOverview, useTitle } from "../hooks";
import { DemoToggle } from "../shell";
import type { RunDetail } from "../types";
import { Seg } from "../ui";

const NAMES: Record<GameKind, string> = { go: "围棋", gomoku: "五子棋", xiangqi: "象棋", othello: "黑白棋" };
type Filter = GameKind | "all";
const KINDS: GameKind[] = ["go", "gomoku", "xiangqi", "othello"];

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
    ? collectKifu(Object.values(demoData().details))
    : collectKifu(results.flatMap((q) => q.data ?? []));
  const pending = !overview || results.some((q) => q.isPending);
  const kinds = KINDS.filter((k) => items.some((i) => gameSpec(i.game)?.kind === k));
  const active = filter !== "all" && kinds.includes(filter) ? filter : "all";
  const shown = items.filter((i) => active === "all" || gameSpec(i.game)?.kind === active).slice(0, 60);
  return (
    <>
      <div className="page-head">
        <h1>棋谱库</h1>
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
            <KifuCard key={it.record.game_id} it={it} demo={demo} />
          ))}
        </ul>
      ) : pending ? (
        <p className="quiet loading">正在加载棋谱…</p>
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
