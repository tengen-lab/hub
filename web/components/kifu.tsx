// 棋谱卡片：棋谱库和训练线档案共用。
import { useMemo } from "react";
import { buildTimeline, ruleLabel, sideName } from "../boards";
import { parseJson } from "../format";
import { replay } from "../store";
import type { RunDetail, SampleGame } from "../types";
import { DemoChip, Stamp } from "../ui";
import { Board } from "./board";
import { opponentName, ResultStatus } from "./theater";

export interface Kifu {
  game: string;
  title: string;
  milestone: number;
  at: string;
  record: SampleGame;
  n: number;
}

export function collectKifu(details: RunDetail[]): Kifu[] {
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

export function KifuCard({ it, demo }: { it: Kifu; demo: boolean }) {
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
