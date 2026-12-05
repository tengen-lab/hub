// 棋谱库：天元对其他引擎的对局，和历代权重之间的样局。筛选条件写在网址里，可以直接分享。
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useMemo } from "react";
import { type LibraryFilter, libraryQuery } from "../api";
import { buildTimeline, gameSpec, sideName } from "../boards";
import { Board } from "../components/board";
import { collectKifu, KifuCard } from "../components/kifu";
import { demoData } from "../demo";
import { endingText, ON_BOARD } from "../game-record";
import { gameStampText, int, pct, utcText } from "../format";
import { useOverview, useTitle } from "../hooks";
import { limitText, scoreOf, sum, tallyText } from "../public-ladder";
import { replay } from "../store";
import type { GameLibrary, LibraryGame, ReplayItem } from "../types";
import { Measure, Seg } from "../ui";

const RESULT = { win: "胜", draw: "和", loss: "负" } as const;
const resultOf = (g: LibraryGame) => (g.score === 1 ? "win" : g.score === 0 ? "loss" : "draw");
const roundOf = (opponent: string) => /^Checkpoint r(\d+)$/.exec(opponent)?.[1];

function toReplay(game: string, g: LibraryGame): ReplayItem {
  const arm = g.arm ?? "天元";
  const us = `${arm} · 第${g.milestone}轮`;
  const round = roundOf(g.opponent);
  const them = round ? `${arm} · 第${round}轮` : [g.opponent, g.search_limit && limitText(g.search_limit)].filter(Boolean).join(" · ");
  return {
    game, arm, milestone: g.milestone, at: g.at, demo: false, players: g.first ? [us, them] : [them, us],
    record: { game_id: g.id, opponent: g.opponent, rule: g.rule, tengen_color: g.first ? "black" : "white", result: resultOf(g), moves: g.moves, ending: g.ending },
  };
}

function GameCard({ game, g }: { game: string; g: LibraryGame }) {
  const item = useMemo(() => toReplay(game, g), [game, g]);
  const tl = useMemo(() => buildTimeline(game, item.record), [game, item]);
  if (!tl) return null;
  const result = resultOf(g);
  const round = roundOf(g.opponent);
  const ending = endingText(g.ending, g.score === 1 ? "对方" : "自己");
  return (
    <li>
      <button type="button" className="lib-card" onClick={() => replay.set(item)}
        aria-label={`回放：${item.players![0]} 对 ${item.players![1]}，${g.arm ?? "天元"}${RESULT[result]}`}>
        <Board spec={tl.spec} frame={tl.frames.at(-1)!} coords={false} label={`${tl.spec.name}终局局面`} />
        <span className="lib-text">
          <span className="lib-title"><i className={`lib-result ${result}`}>{RESULT[result]}</i><b>{round ? `第${round}轮` : g.opponent}</b></span>
          {g.search_limit && <span className="unit-text">{limitText(g.search_limit)}</span>}
          <span><span className="num">第{int(g.milestone)}轮</span> 执{sideName(game, g.first).replace("方", "")}{!round && g.arm && <small>{g.arm}</small>}</span>
          {ending && <span className={ON_BOARD.has(g.ending) ? "lib-meta" : "lib-meta foul"}>{ending}</span>}
          <span className="lib-meta">
            <Measure value={String(g.moves.length)} unit="手" />{g.opening !== null && <> · 开局 {g.opening + 1}</>}
          </span>
          <time className="lib-meta num" dateTime={g.at} title={utcText(g.at)}>{gameStampText(g.at)}</time>
        </span>
      </button>
    </li>
  );
}

function Record({ data }: { data: GameLibrary }) {
  const t = sum(data.tally.map((x) => ({ ...x, games: x.wins + x.draws + x.losses })));
  if (!t.games) return null;
  return (
    <div className="lib-record">
      <p><b className="num">{int(t.games)}</b> 盘 · 得分率 <b className="num">{pct(scoreOf(t), 0)}</b></p>
      <span className="split-bar" aria-hidden="true">
        {t.wins > 0 && <i className="w" style={{ flexGrow: t.wins }} />}
        {t.draws > 0 && <i className="d" style={{ flexGrow: t.draws }} />}
        {t.losses > 0 && <i className="l" style={{ flexGrow: t.losses }} />}
      </span>
      <p>{tallyText(t)}</p>
    </div>
  );
}

function Library({ games }: { games: string[] }) {
  const search = useSearch({ from: "/games" });
  const navigate = useNavigate();
  const filter: LibraryFilter = {
    game: games.includes(search.game ?? "") ? search.game! : games[0],
    kind: search.kind ?? "rivals", result: search.result ?? "all", ending: search.ending ?? "all", opponent: search.opponent ?? "all", page: Number(search.page ?? 1),
  };
  const { data, error, isPlaceholderData } = useQuery(libraryQuery(filter));
  const go = (patch: Partial<typeof search>) => void navigate({ to: "/games", search: { ...search, page: undefined, ...patch }, resetScroll: "page" in patch });
  const checkpoints = filter.kind === "checkpoints";
  const picked = data?.tally.filter((x) => filter.opponent === "all" || x.opponent === filter.opponent) ?? [];
  const counts = { win: 0, draw: 0, loss: 0, all: 0 };
  for (const x of picked) {
    counts.win += x.wins; counts.draw += x.draws; counts.loss += x.losses;
    counts.all += x.wins + x.draws + x.losses;
  }
  const total = data?.available_games ?? counts[filter.result];
  const size = data?.page_size ?? 1;
  const from = (filter.page - 1) * size;
  const option = (key: LibraryFilter["result"], text: string) => [key, <>{text} <span className="num">{int(counts[key])}</span></>] as const;
  return (
    <>
      <nav className="tabs lad-tabs" aria-label="棋谱类别">
        <button type="button" aria-pressed={!checkpoints} onClick={() => go({ kind: undefined, result: undefined, ending: undefined, opponent: undefined })}>对其他引擎</button>
        <button type="button" aria-pressed={checkpoints} onClick={() => go({ kind: "checkpoints", result: undefined, ending: undefined, opponent: undefined })}>历代权重内战</button>
      </nav>
      {data && <Record data={data} />}
      <div className="controls lib-controls">
        {games.length > 1 && (
          <Seg label="棋种" value={filter.game} options={games.map((g) => [g, gameSpec(g)?.name ?? g] as const)} onChange={(game) => go({ game, opponent: undefined })} />
        )}
        <Seg<LibraryFilter["result"]>
          label="结果"
          value={filter.result}
          options={checkpoints
            ? [option("all", "全部"), option("win", "新权重赢"), option("draw", "和棋"), option("loss", "旧权重赢")]
            : [option("all", "全部"), option("win", "天元赢"), option("draw", "和棋"), option("loss", "天元输")]}
          onChange={(r) => go({ result: r === "all" ? undefined : r })}
        />
        {gameSpec(filter.game)?.kind === "xiangqi" && (
          <label className="check">
            <input type="checkbox" checked={filter.ending === "board"} onChange={(ev) => go({ ending: ev.target.checked ? "board" : undefined })} />
            只看将死、困毙
          </label>
        )}
        {data && data.tally.length > 1 && (
          <label className="field inline">
            对手
            <select value={filter.opponent} onChange={(ev) => go({ opponent: ev.target.value === "all" ? undefined : ev.target.value })}>
              <option value="all">全部对手</option>
              {data.tally.map((x) => (
                <option key={x.opponent} value={x.opponent}>
                  {roundOf(x.opponent) ? `第${roundOf(x.opponent)}轮` : x.opponent}（{tallyText({ ...x, games: 0 })}）
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {!data ? <p className="quiet loading">{error ? `棋谱加载失败：${error.message}` : "正在加载棋谱…"}</p> : data.games.length ? (
        <>
          <ul className={isPlaceholderData ? "lib stale" : "lib"}>
            {data.games.map((g) => <GameCard key={g.id} game={filter.game} g={g} />)}
          </ul>
          {total > size && (
            <nav className="pager" aria-label="翻页">
              <button type="button" className="btn small" disabled={filter.page === 1} onClick={() => go({ page: String(filter.page - 1) })}>上一页</button>
              <span className="num">{int(from + 1)}–{int(Math.min(total, from + size))} / {int(total)} 盘</span>
              <button type="button" className="btn small" disabled={from + size >= total} onClick={() => go({ page: String(filter.page + 1) })}>下一页</button>
            </nav>
          )}
        </>
      ) : (
        <div className="empty">
          <h3>没有符合条件的棋谱</h3>
          <p>{counts.all ? "换一个条件看看。" : checkpoints ? "下一次评测完成后，这里会留下几盘历代权重之间的对局。" : "天元参加公开天梯后，这里会列出全部对局。"}</p>
        </div>
      )}
    </>
  );
}

export function Games() {
  useTitle("棋谱");
  const { overview, demo } = useOverview();
  const games = [...new Set((overview?.runs ?? []).filter((r) => r.ratings.some((e) => e.status === "completed")).map((r) => r.game))]
    .sort((a, b) => Number(b === "xiangqi") - Number(a === "xiangqi"));
  return (
    <>
      <div className="page-head"><h1>棋谱库</h1></div>
      {import.meta.env.DEV && demo ? (
        <ul className="kifus">
          {collectKifu(overview!.runs.map((r) => demoData().details[r.id])).slice(0, 60).map((it) => <KifuCard key={it.record.game_id} it={it} demo />)}
        </ul>
      ) : games.length ? <Library games={games} /> : overview ? (
        <div className="empty">
          <h3>还没有棋谱</h3>
          <p>训练线完成评测后，这里会显示留存的棋谱。</p>
        </div>
      ) : <p className="quiet loading">正在加载棋谱…</p>}
    </>
  );
}
