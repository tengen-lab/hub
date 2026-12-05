// 棋谱卡片：棋谱库和训练线档案共用。
import { useMemo } from "react";
import { buildTimeline } from "../boards";
import { endingKind, endingText, gameRecord } from "../game-record";
import { replay } from "../store";
import type { RunDetail, RunGames, SampleGame } from "../types";
import { DemoChip, EndingTag, Measure } from "../ui";
import { Board } from "./board";
import { SideMark } from "./side-mark";

export interface Kifu {
  game: string;
  title: string;
  arm: string;
  milestone: number;
  at: string | null;
  record: SampleGame;
  n: number;
}

/** 样局另取（RunGames），训练线的名字和棋种从档案里来。 */
export function collectKifu(sets: { run: Pick<RunDetail["run"], "game" | "title" | "arm">; games: RunGames }[]): Kifu[] {
  return sets
    .flatMap(({ run, games }) =>
      games.rounds.flatMap((e) =>
        e.games.map((record, i) => ({
          game: run.game,
          title: run.title,
          arm: run.arm,
          milestone: e.milestone,
          at: e.completed_at,
          record,
          n: i + 1,
        })),
      ),
    )
    .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
}

const RESULT: Record<string, string> = { win: "胜", draw: "和", loss: "负" };

export function KifuCard({ it, demo }: { it: Kifu; demo: boolean }) {
  const tl = useMemo(() => buildTimeline(it.game, it.record), [it]);
  if (!tl) return null;
  const { sides, rule } = gameRecord(it);
  const us = sides.findIndex((s) => s.name === `${it.arm} · 第${it.milestone}轮`);
  const them = sides[us === 0 ? 1 : 0];
  const result = it.record.result ?? "";
  const ending = endingText(it.record.ending, result === "win" ? "对方" : "自己");
  return (
    <li className="kifu">
      <button
        type="button"
        aria-label={`回放${it.title}第${it.milestone}轮第${it.n}局`}
        onClick={() => replay.set({ ...it, demo })}
      >
        <Board spec={tl.spec} frame={tl.frames.at(-1)!} coords={false} label={`${tl.spec.name}终局局面`} ending={it.record.ending} />
      </button>
      <div>
        <h3>
          {RESULT[result] && <i className={`lib-result ${result}`}>{RESULT[result]}</i>}
          {them.name.replace(`${it.arm} · `, "")}
          <EndingTag kind={endingKind(it.record.ending)} text={ending} />
          {demo && <DemoChip />}
        </h3>
        {them.budget && <p>每步<Measure value={them.budget.value} unit={them.budget.unit} /></p>}
        <p className="lib-meta"><SideMark game={it.game} first={us === 0} />执{sides[us === 0 ? 0 : 1].side.replace("方", "")} · <Measure value={String(tl.total)} unit="手" />{rule && ` · ${rule}`}</p>      </div>
    </li>
  );
}
