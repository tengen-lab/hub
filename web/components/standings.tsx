// 公开天梯：一家一行，同一把分数尺子；点开看各档算力和对每个对手的战绩。
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ladderGamesQuery } from "../api";
import { sideName } from "../boards";
import { int, pct } from "../format";
import {
  buildPublicBoard, expected, type Family, limitParts, limitText, type PublicBoard, rankText, type RatedPlayer, scoreOf, type Tally, thinkTime, versionText,
} from "../public-ladder";
import { replay } from "../store";
import type { PublicLadder } from "../types";
import { Ago, Measure, Section } from "../ui";
import { niceTicks } from "./chart";

const signed = (v: number) => (v <= -0.5 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("en-US");
const Limit = ({ p }: { p: RatedPlayer }) => {
  const { before, value, unit } = limitParts(p.search_limit);
  return <span className="unit-text">{before}<Measure value={value} unit={unit} /></span>;
};
const Think = ({ p }: { p: RatedPlayer }) => {
  const [value, unit] = thinkTime(p.ms);
  return <Measure value={value} unit={unit} />;
};

/** 胜、和、负三段条，中线是五成。 */
const Split = ({ t }: { t: Tally }) => (
  <span className="split-bar" aria-hidden="true">
    {t.wins > 0 && <i className="w" style={{ flexGrow: t.wins }} />}
    {t.draws > 0 && <i className="d" style={{ flexGrow: t.draws }} />}
    {t.losses > 0 && <i className="l" style={{ flexGrow: t.losses }} />}
  </span>
);
const tallyText = (t: Tally) => `${t.wins}胜 ${t.draws}和 ${t.losses}负`;

// ---------------------------------------------------------------- 一句话结论

function Standing({ board }: { board: PublicBoard }) {
  const { families } = board;
  const at = families.findIndex((f) => f.ours);
  if (at < 0) return null;
  const us = families[at];
  const rivals = { above: families.slice(0, at).findLast((f) => !f.ours), below: families.slice(at + 1).find((f) => !f.ours) };
  const gap = (other: Family | undefined, title: string) => {
    if (!other) return null;
    const diff = Math.round(other.best.elo - us.best.elo);
    return (
      <div>
        <dt>{title} <b>{other.name}</b></dt>
        <dd>
          {diff ? <Measure value={<strong className="num">{int(Math.abs(diff))}</strong>} unit="分" /> : <strong>持平</strong>}
          <span>{diff > 0 ? "的差距" : diff < 0 ? "的领先" : ""}，对它预计胜率 {pct(expected(-diff), 0)}</span>
        </dd>
      </div>
    );
  };
  return (
    <div className="standing">
      <p className="standing-rank">
        <i className="lad-dot" aria-hidden="true" />
        天元排第<b className="num">{rankText(us.rank)}</b>
        <small>共 {families.length} 家</small>
      </p>
      <dl>
        {gap(rivals.above, "前面是")}
        {gap(rivals.below, "后面是")}
      </dl>
    </div>
  );
}

// ---------------------------------------------------------------- 排名

function Track({ f, x }: { f: Family; x(elo: number): string }) {
  const [best] = f.players;
  const weakest = f.players.at(-1)!;
  return (
    <span className="track" aria-hidden="true">
      <i className="track-err" style={{ left: x(best.elo - best.pm), right: `calc(100% - ${x(best.elo + best.pm)})` }} />
      {f.players.length > 1 && <i className="track-span" style={{ left: x(weakest.elo), right: `calc(100% - ${x(best.elo)})` }} />}
      {f.past.map((p) => <i key={p.id} className="track-past" style={{ left: x(p.elo) }} title={`${versionText(p)} · ${signed(p.elo)} 分`} />)}
      {f.players.toReversed().map((p) => (
        <i key={p.id} className={p === best ? "track-stone best" : "track-stone"} style={{ left: x(p.elo) }}
          title={`${limitText(p.search_limit)} · ${signed(p.elo)} 分`} />
      ))}
    </span>
  );
}

function Detail({ f, board, onGames }: { f: Family; board: PublicBoard; onGames(a: string, b: string): void }) {
  const list = [...f.players, ...f.past.toSorted((a, b) => b.milestone! - a.milestone!)];
  const [picked, setPicked] = useState(f.best.id);
  const player = list.find((p) => p.id === picked) ?? f.best;
  const rivals = [...player.records].map(([id, t]) => ({ p: board.players.get(id)!, t })).filter(({ p }) => p.engine !== f.id)
    .sort((a, b) => b.p.elo - a.p.elo);
  const { author, source, license, method } = f.best.details;
  return (
    <div className="sd-detail">
      <div>
        <h3>{f.ours ? "参赛轮次" : "各档算力"}</h3>
        <ul className="sd-tiers">
          {list.map((p) => (
            <li key={p.id}>
              <button type="button" aria-pressed={p === player} onClick={() => setPicked(p.id)}>
                <span>{f.ours && <>{versionText(p)} · </>}<Limit p={p} /></span>
                <span className="num">{signed(p.elo)} <small>± {Math.round(p.pm)}</small></span>
                <span className="num sd-think"><Think p={p} /></span>
              </button>
            </li>
          ))}
        </ul>
        <p className="sd-about">
          {(f.ours ? ["不看人类棋谱，自己和自己下棋训练"] : [author, method, license]).filter(Boolean).join(" · ")}
          {source && <> · <a href={source} target="_blank" rel="noopener">源码</a></>}
          {f.best.run_id && <> · <Link to="/runs/$id" params={{ id: f.best.run_id }}>训练线</Link></>}
        </p>
      </div>
      <div>
        <h3>{f.ours ? versionText(player) : limitText(player.search_limit)}的战绩</h3>
        <ul className="sd-rivals">
          {rivals.map(({ p, t }) => (
            <li key={p.id}>
              <button type="button" onClick={() => onGames(player.id, p.id)} aria-label={`看对 ${p.name} 的棋谱，${tallyText(t)}`}>
                <span className="sd-rival">{p.name} <small>{p.run_id ? versionText(p) : <Limit p={p} />}</small></span>
                <span className="num sd-tally">{tallyText(t)}</span>
                <Split t={t} />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function Ranking({ board, onGames }: { board: PublicBoard; onGames(a: string, b: string): void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  // 全都打平时分数相同，留出宽度让棋子落在中间。
  const pad = Math.max((board.high - board.low) * 0.05, 50);
  const x = (elo: number) => {
    const at = (elo - board.low + pad) / (board.high - board.low + 2 * pad);
    return `${(100 * Math.max(0, Math.min(1, at))).toFixed(2)}%`;
  };
  const ticks = niceTicks(board.low, board.high, 5);
  const focused = board.families.find((f) => f.id === focus);
  return (
    <div className="sd">
      <div className="sd-head" aria-hidden="true">
        <span>名次</span>
        <span />
        <span>棋手</span>
        <span className="sd-axis">
          {ticks.map((t) => <span key={t} className="num" style={{ left: x(t) }}>{signed(t)}</span>)}
        </span>
        <span className="r">分数</span>
        <span className="r">每步用时</span>
      </div>
      <div className="sd-grid" aria-hidden="true">
        <span>
          {ticks.map((t) => <i key={t} style={{ left: x(t) }} />)}
          {focused && <i className="on" style={{ left: x(focused.best.elo) }} />}
        </span>
      </div>
      <ol>
        {board.families.map((f) => {
          const { best } = f;
          const id = `sd-${f.id}`;
          return (
            <li key={f.id} className={f.ours ? "ours" : undefined}>
              <button type="button" className="sd-row" aria-expanded={open === f.id} aria-controls={id}
                onPointerEnter={() => setFocus(f.id)} onPointerLeave={() => setFocus(null)}
                onClick={() => setOpen(open === f.id ? null : f.id)}>
                <span className="sd-rank num">{rankText(f.rank)}</span>
                <i className="lad-dot" aria-hidden="true" />
                <span className="sd-name">
                  <b>{f.name}</b>
                  <small>{versionText(best)} · <Limit p={best} />{best.provisional && " · 暂定"}</small>
                </span>
                <Track f={f} x={x} />
                <span className="sd-elo num"><b>{signed(best.elo)}</b><small>± {Math.round(best.pm)}</small></span>
                <span className="sd-time num"><Think p={best} /></span>
              </button>
              {open === f.id && <div id={id}><Detail f={f} board={board} onGames={onGames} /></div>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// ---------------------------------------------------------------- 对阵表

function CrossTable({ board, onGames }: { board: PublicBoard; onGames(a: string, b: string): void }) {
  const [hover, setHover] = useState<[number, number] | null>(null);
  const list = board.families;
  return (
    <div className="cross-wrap" tabIndex={0} role="region" aria-label="对阵表，可横向滚动">
      <table className="cross" onPointerLeave={() => setHover(null)}>
        <thead>
          <tr>
            <td />
            {list.map((f, j) => (
              <th key={f.id} scope="col" className={hover?.[1] === j ? "on" : undefined}><span className="num">{j + 1}</span><span className="sr">{f.name}</span></th>
            ))}
          </tr>
        </thead>
        <tbody>
          {list.map((f, i) => (
            <tr key={f.id} className={f.ours ? "ours" : undefined}>
              <th scope="row" className={hover?.[0] === i ? "on" : undefined}><span className="num">{i + 1}</span> {f.name}</th>
              {list.map((g, j) => {
                const t = f.best.records.get(g.best.id);
                if (i === j) return <td key={g.id} className="self" />;
                if (!t) return <td key={g.id} className="none" title="还没有对局">·</td>;
                const score = scoreOf(t);
                return (
                  <td key={g.id} onPointerEnter={() => setHover([i, j])}>
                    {/* 五成以下浅底深字，以上深底浅字，中间留一段空，文字始终看得清 */}
                    <button type="button" className={score > 0.5 ? "dark" : undefined}
                      style={{ "--score": `${Math.round(score > 0.5 ? 66 + (score - 0.5) * 48 : score * 50)}%` } as CSSProperties}
                      title={`${f.name} 对 ${g.name}：${tallyText(t)}`} aria-label={`${f.name} 对 ${g.name}，得分率 ${pct(score, 0)}，${tallyText(t)}`}
                      onClick={() => onGames(f.best.id, g.best.id)}>
                      <b className="num">{Math.round(score * 100)}</b>
                      <small className="num">{t.games}盘</small>
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- 两家之间的棋谱

const ENDING: Record<string, string> = { resign: "对方认输", illegal_move: "对方走了违规着法" };

function Games({ game, a, b, onClose }: { game: string; a: RatedPlayer; b: RatedPlayer; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { data, error } = useQuery(ladderGamesQuery(a.id, b.id));
  useEffect(() => dialog.current!.showModal(), []);
  const label = (p: RatedPlayer) => `${p.name} · ${p.run_id ? versionText(p) : limitText(p.search_limit)}`;
  const t = a.records.get(b.id);
  return (
    <dialog ref={dialog} className="pair" aria-label={`${label(a)} 对 ${label(b)}`} onClose={onClose}
      onClick={(ev) => ev.target === dialog.current && dialog.current.close()}>
      <header>
        <div><h2>{a.name} <small>对</small> {b.name}</h2>
          <p className="unit-text">{[a, b].map((p) => p.run_id ? versionText(p) : limitText(p.search_limit)).join(" 对 ")}</p></div>
        <button type="button" className="btn small" onClick={() => dialog.current!.close()}>关闭</button>
      </header>
      {t && <p className="pair-score"><b className="num">{pct(scoreOf(t), 0)}</b><span>{a.name} 的得分率<br />{tallyText(t)}</span><Split t={t} /></p>}
      {!data ? <p className="quiet">{error ? `棋谱加载失败：${error.message}` : "正在加载棋谱…"}</p> : (
        <ol className="pair-games">
          {data.map((g) => {
            const first = g.first === a.id ? a : b;
            const second = first === a ? b : a;
            const won = g.first_score === 1 ? first : g.first_score === 0 ? second : null;
            return (
              <li key={`${g.opening}-${g.first}`}>
                <button type="button" onClick={() => replay.set({
                  game, arm: "", milestone: 0, at: g.played_at, demo: false, players: [label(first), label(second)],
                  record: { game_id: `${g.first}|${g.second}|${g.opening}`, opponent: second.name, rule: "standard", tengen_color: "black", moves: g.moves,
                    result: g.first_score === 1 ? "win" : g.first_score === 0 ? "loss" : "draw" },
                })}>
                  <span className="num">开局 {g.opening + 1}</span>
                  <span>{sideName(game, true)} {first.name}</span>
                  <span className={won ? "pair-won" : undefined}>{won ? `${won.name} 胜` : "和棋"}{ENDING[g.ending] && <small>{ENDING[g.ending]}</small>}</span>
                  <Measure value={String(g.moves.length)} unit="手" />
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </dialog>
  );
}

// ---------------------------------------------------------------- 页面

export function Standings({ data, filters }: { data: PublicLadder; filters: ReactNode }) {
  const board = useMemo(() => buildPublicBoard(data), [data]);
  const [pair, setPair] = useState<[string, string] | null>(null);
  if (!board) return <><div className="controls games-filter">{filters}</div><p className="quiet">对局刚开始，还排不出名次。</p></>;
  const onGames = (a: string, b: string) => setPair([a, b]);
  const [a, b] = pair?.map((id) => board.players.get(id)) ?? [];
  const c = data.conditions;
  return (
    <>
      <div className="controls games-filter">{filters}</div>
      <Standing board={board} />
      <Ranking board={board} onGames={onGames} />
      <p className="sd-key">
        <span><i className="track-stone best" />最强一档</span>
        <span><i className="track-stone" />同一家算得更少的档位</span>
        <span><i className="track-err" />误差范围</span>
      </p>
      <p className="lad-base">
        <Measure value="0" unit="分" /> = {board.zero.name} <Limit p={board.zero} /> · 共<Measure value={board.games} unit="盘" /> · <Ago t={data.updated_at} />更新 · <Link to="/guide">怎么算的</Link>
      </p>
      <Section id="cross" title="对阵" note="各家最强档位两两对局的得分率（%），横行对竖列，墨色越深赢得越多。点格子看棋谱。">
        <CrossTable board={board} onGames={onGames} />
      </Section>
      <Section id="terms" title="比赛条件">
        <dl className="terms">
          <div><dt>开局</dt><dd>从 {c.openings} 个双方接近均势的开局出发，同一开局红黑各下一盘。</dd></div>
          <div><dt>算力</dt><dd>每步的计算量固定，不限时间。引擎只用一个线程，能设哈希的用 {c.hash_mb} MB，跑在 {c.cpu} 上{c.gpu && <>；天元用 {c.gpu}</>}。每步用时是对局中实测的平均值，天元几盘棋共用一块显卡，算上了排队。</dd></div>
          <div><dt>裁判</dt><dd>胜负、长将、长捉和自然限着由同一套规则程序判定。引擎认输或走出违规着法判负。</dd></div>
          <div><dt>配对</dt><dd>每两名选手至少下一组，之后棋力越接近、误差越大的下得越多。</dd></div>
        </dl>
      </Section>
      {a && b && <Games key={a.id + b.id} game={data.game} a={a} b={b} onClose={() => setPair(null)} />}
    </>
  );
}
