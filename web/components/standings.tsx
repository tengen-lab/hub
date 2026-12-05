// 公开天梯：一家一行（或每档算力一行），同一把分数尺子；点开看各档算力和对每个对手的战绩。
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ladderGamesQuery } from "../api";
import { sideName } from "../boards";
import { int, parseJson, pct } from "../format";
import { endingKind, endingText } from "../game-record";
import {
  buildPublicBoard, type Family, flatRows, forestRows, generations, limitParts, limitText, type PublicBoard, rankText, type RatedPlayer, scoreOf, type Tally,
  tallyText, thinkTime, threadsText, versionText,
} from "../public-ladder";
import { replay } from "../store";
import type { PublicLadder } from "../types";
import { Ago, EndingTag, Measure, Section, Seg } from "../ui";
import { niceTicks } from "./chart";
import { Forest } from "./forest";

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

// ---------------------------------------------------------------- 一句话结论

/** 结论里的一行：合并时是一家，平铺时是一档。 */
interface Line {
  p: RatedPlayer;
  ours: boolean;
  rank: [number, number];
}

function Standing({ lines, us, unit }: { lines: Line[]; us: RatedPlayer | undefined; unit: string }) {
  const at = lines.findIndex((l) => l.p === us);
  if (at < 0) return null;
  const me = lines[at];
  const rivals = { above: lines.slice(0, at).findLast((l) => !l.ours), below: lines.slice(at + 1).find((l) => !l.ours) };
  const gap = (other: Line | undefined, title: string) => {
    if (!other) return null;
    const diff = Math.round(other.p.elo - me.p.elo);
    return (
      <div>
        <dt><span className="sr">{title}</span><b>{other.p.name}</b>{unit === "个" && <> <Limit p={other.p} /></>}</dt>
        <dd>
          {diff ? <Measure value={<strong className="num">{diff > 0 ? "−" : "+"}{int(Math.abs(diff))}</strong>} unit="分" /> : <strong>持平</strong>}
        </dd>
      </div>
    );
  };
  return (
    <div className="standing">
      <p className="standing-rank">
        <i className="lad-dot" aria-hidden="true" />
        天元排第<b className="num">{rankText(me.rank)}</b>
        <small>共 {lines.length} {unit}</small>
        {me.p.tag && <small className="standing-tier">{me.p.tag}</small>}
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
  // 主表只画这一家当前的几档；天元的历代分数在点开后的列表和训练页的天梯分图里
  const elos = f.players.map((p) => p.elo);
  return (
    <span className="track" aria-hidden="true">
      <i className="track-err" style={{ left: x(best.elo - best.pm), right: `calc(100% - ${x(best.elo + best.pm)})` }} />
      {f.players.length > 1 && <i className="track-span" style={{ left: x(Math.min(...elos)), right: `calc(100% - ${x(Math.max(...elos))})` }} />}
      {f.players.toReversed().map((p) => (
        <i key={p.id} className={p === best ? "track-stone best" : "track-stone"} style={{ left: x(p.elo) }}
          title={`${limitText(p.search_limit)} · ${signed(p.elo)} 分`} />
      ))}
    </span>
  );
}

/** 平铺时一行只有一颗子。 */
function Stone({ p, x }: { p: RatedPlayer; x(elo: number): string }) {
  return (
    <span className="track" aria-hidden="true">
      <i className="track-err" style={{ left: x(p.elo - p.pm), right: `calc(100% - ${x(p.elo + p.pm)})` }} />
      <i className="track-stone best" style={{ left: x(p.elo) }} title={`${p.tag} · ${signed(p.elo)} 分`} />
    </span>
  );
}

function Detail({ f, board, start, onGames }: { f: Family; board: PublicBoard; start?: string; onGames(a: string, b: string): void }) {
  const { recent, older, olderCount } = generations(f);
  const [picked, setPicked] = useState(start ?? f.best.id);
  const [early, setEarly] = useState(() => older.some((p) => p.id === start));
  const list = early ? [...recent, ...older] : recent;
  const player = list.find((p) => p.id === picked) ?? f.best;
  const head = useRef<HTMLHeadingElement>(null);
  // 窄屏时战绩排在列表下面：点了一档而标题不在屏里，就把它带进来，免得像没反应
  const pick = (id: string, from: HTMLElement) => {
    setPicked(id);
    requestAnimationFrame(() => {
      const h = head.current;
      if (!h) return;
      const top = h.getBoundingClientRect().top;
      if (top < from.getBoundingClientRect().bottom || top < innerHeight - 120) return;
      h.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    });
  };
  // 定级中：盘数还不够，或这一代还没定完级（主表写“正在定级”的那些）
  const placing = (p: RatedPlayer) => p.provisional || f.entering.includes(p);
  const next = f.entering.length ? recent[0] : undefined;
  const current = (p: RatedPlayer) => f.ours && p === f.best;
  // 标题下一行：看代表时指向正在定级的新一代，看定级中的档时提醒误差、指回代表。两种情况同一个按钮，键盘来回切焦点不丢
  const note = placing(player)
    ? { text: player.provisional ? "定级中，盘数还少、误差大" : "定级中，误差还大", caveat: true, go: f.ours ? (["回到当前代表", f.best.id] as const) : null }
    : current(player) && next ? { text: `${versionText(next)}正在定级`, caveat: false, go: ["看它的战绩", next.id] as const } : null;
  const go = note?.go;
  // 没定完级就换下的天元旧权重不列；上面的盘数仍是全部对局
  const rivals = forestRows(board, player);
  const { author, source, license, method } = f.best.details;
  return (
    <div className="sd-detail">
      <div>
        <h3>{f.ours ? "参赛轮次" : "各档算力"}</h3>
        <ul className="sd-tiers">
          {list.map((p) => (
            <li key={p.id}>
              <button type="button" aria-pressed={p === player} onClick={(e) => pick(p.id, e.currentTarget)}>
                <span>{f.ours ? versionText(p) : <Limit p={p} />}{placing(p) && <small> 定级中</small>}{current(p) && <small> 当前代表</small>}{p.tiered && <small className="sd-limit"><Limit p={p} /></small>}</span>
                <span className="num">{signed(p.elo)} <small>± {Math.round(p.pm)}</small></span>
                <span className="num sd-think"><Think p={p} /></span>
              </button>
            </li>
          ))}
          {olderCount > 0 && (
            <li className="sd-older">
              <button type="button" aria-expanded={early} onClick={() => setEarly(!early)}>
                {early ? "收起更早的" : "更早的"} {olderCount} 代
              </button>
            </li>
          )}
        </ul>
        <p className="sd-about">
          {(f.ours ? [limitText(f.best.search_limit)] : [author, method, license]).filter(Boolean).join(" · ")}
          {source && <> · <a href={source} target="_blank" rel="noopener">源码</a></>}
          {f.best.run_id && <> · <Link to="/runs/$id" params={{ id: f.best.run_id }}>训练线</Link></>}
        </p>
      </div>
      <div>
        <h3 ref={head}>{player.tag}{current(player) && " · 当前代表"}的战绩 <small className="num">{int(player.games)} 盘</small></h3>
        {/* 这一家有定级中的档时这一行始终占位，换档时图不上下跳 */}
        {(next || list.some(placing)) && (
          <p className="sd-note">
            {note && <>
              <span className={note.caveat ? "sd-caveat" : undefined}>{note.text}</span>
              {go && <> · <button type="button" className="link" onClick={() => setPicked(go[1])}>{go[0]}</button></>}
            </>}
          </p>
        )}
        <Forest rows={rivals} elo={player.elo} pm={player.pm} who={`${player.name} ${player.tag}`} onPick={(r) => onGames(player.id, r.id)} />
      </div>
    </div>
  );
}

export type Layout = "merged" | "flat";

/** 分数尺子：盖住这一屏画出来的所有子；全都打平时分数相同，留出宽度让棋子落在中间。 */
function scale(elos: number[]) {
  const low = Math.min(...elos), high = Math.max(...elos);
  const pad = Math.max((high - low) * 0.05, 50);
  const x = (elo: number) => {
    const at = (elo - low + pad) / (high - low + 2 * pad);
    return `${(100 * Math.max(0, Math.min(1, at))).toFixed(2)}%`;
  };
  return { x, ticks: niceTicks(low, high, 5) };
}

/** 排名里的一行：合并时是一家，平铺时是一档算力或一代权重。 */
interface Entry {
  key: string;
  family: Family;
  p: RatedPlayer;
  rank: [number, number];
}

function Ranking({ board, entries, flat, older, onOlder, onGames }: {
  board: PublicBoard;
  entries: Entry[];
  flat: boolean;
  /** 平铺时有更早几代收着的训练线，以及哪些已经展开 */
  older: Family[];
  onOlder(id: string): void;
  onGames(a: string, b: string): void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const drawn = flat ? entries.map((e) => e.p) : entries.flatMap((e) => [...e.family.players, ...e.family.past]);
  const { x, ticks } = scale(drawn.map((p) => p.elo));
  const focused = entries.find((e) => e.key === focus);
  return (
    <>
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
            {focused && <i className="on" style={{ left: x(focused.p.elo) }} />}
          </span>
        </div>
        <ol>
          {entries.map(({ key, family: f, p, rank }) => {
            const id = `sd-${key}`;
            return (
              <li key={key} className={f.ours ? "ours" : undefined}>
                <button type="button" className="sd-row" aria-expanded={open === key} aria-controls={id}
                  onPointerEnter={() => setFocus(key)} onPointerLeave={() => setFocus(null)}
                  onClick={() => setOpen(open === key ? null : key)}>
                  <span className="sd-rank num">{rankText(rank)}</span>
                  <i className="lad-dot" aria-hidden="true" />
                  {flat ? (
                    <span className="sd-name">
                      <b>{p.name}</b>
                      <small>{f.ours && <>{versionText(p)} · </>}<Limit p={p} />{p.provisional && " · 定级中"}</small>
                    </span>
                  ) : (
                    <span className="sd-name">
                      <b>{f.name}</b>
                      <small>{versionText(p)} · <Limit p={p} />{p.provisional && " · 定级中"}</small>
                      {!p.provisional && f.entering.length > 0 && <small>{versionText(f.entering.reduce((a, b) => (b.milestone! > a.milestone! ? b : a)))}正在定级</small>}
                    </span>
                  )}
                  {flat ? <Stone p={p} x={x} /> : <Track f={f} x={x} />}
                  <span className="sd-elo num"><b>{signed(p.elo)}</b><small>± {Math.round(p.pm)}</small></span>
                  <span className="sd-time num"><Think p={p} /></span>
                </button>
                {open === key && <div id={id}><Detail key={p.id} f={f} board={board} start={p.id} onGames={onGames} /></div>}
              </li>
            );
          })}
        </ol>
      </div>
      {older.map((f) => {
        const { olderCount } = generations(f);
        const shown = entries.some((e) => e.p === f.older[0]);
        return (
          <button key={f.id} type="button" className="sd-older-all" aria-expanded={shown} onClick={() => onOlder(f.id)}>
            {shown ? "收起" : "列出"}{f.name} 更早的 {olderCount} 代
          </button>
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------- 天元对各家

const budget = (p: RatedPlayer) => Number(p.search_limit.split(" ")[1]) || 0;

/** 天元代表的那一代，选一档，看它对每个外部对手的表现分是否和总分一致。 */
function Versus({ board, onGames }: { board: PublicBoard; onGames(a: string, b: string): void }) {
  const f = board.families.find((x) => x.ours);
  const [picked, setPicked] = useState<string | null>(null);
  // 换档时先按换之前的高度占住位置：两档的对手行数不同，这一块又常在页面最底，
  // 变矮会让浏览器把整页往下挪，按钮从手指下跑开。展开、收起对手时再按实际高度。
  const box = useRef<HTMLDivElement>(null);
  const [floor, setFloor] = useState(0);
  if (!f) return null;
  const me = f.players.find((p) => p.id === picked) ?? f.best;
  const tiers = f.players.toSorted((a, b) => budget(a) - budget(b));
  return (
    <Section id="versus" title="天元对各家">
      <div ref={box} style={floor ? { minHeight: floor } : undefined}
        onClick={(e) => { if (floor && !(e.target as Element).closest(".fp-pick")) setFloor(0); }}>
        <Forest rows={forestRows(board, me)} elo={me.elo} pm={me.pm} who={`天元 ${limitText(me.search_limit)}`}
          onPick={(r) => onGames(me.id, r.id)}
          controls={tiers.length > 1 && (
            <div className="controls fp-pick">
              <Seg label={`天元${versionText(me)}`} value={me.id} options={tiers.map((p) => [p.id, limitText(p.search_limit)] as const)}
                onChange={(id) => { setFloor(Math.max(floor, box.current?.offsetHeight ?? 0)); setPicked(id); }} />
            </div>
          )} />
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- 两家之间的棋谱

function Games({ game, a, b, onClose }: { game: string; a: RatedPlayer; b: RatedPlayer; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { data, error } = useQuery(ladderGamesQuery(a.id, b.id));
  useEffect(() => dialog.current!.showModal(), []);
  const label = (p: RatedPlayer) => `${p.name} · ${p.tag}`;
  const t = a.records.get(b.id);
  return (
    <dialog ref={dialog} className="pair" aria-label={`${label(a)} 对 ${label(b)}`} onClose={onClose}
      onClick={(ev) => ev.target === dialog.current && dialog.current.close()}>
      <header>
        <div><h2>{a.name} <small>对</small> {b.name}</h2>
          <p className="unit-text">{[a, b].map((p) => p.tag).join(" 对 ")}</p></div>
        <button type="button" className="btn small" onClick={() => dialog.current!.close()}>关闭</button>
      </header>
      {t && <p className="pair-score"><b className="num">{pct(scoreOf(t), 0)}</b><span>{a.name} 的得分率<br />{tallyText(t)}</span><Split t={t} /></p>}
      {!data ? <p className="quiet">{error ? `棋谱加载失败：${error.message}` : "正在加载棋谱…"}</p> : (
        <ol className="pair-games">
          {data.map((g) => {
            const first = g.first === a.id ? a : b;
            const second = first === a ? b : a;
            const won = g.first_score === 1 ? first : g.first_score === 0 ? second : null;
            const ending = endingText(g.ending, "对方");
            return (
              <li key={`${g.opening}-${g.first}`}>
                <button type="button" onClick={() => replay.set({
                  game, arm: "", milestone: 0, at: g.played_at, demo: false, players: [label(first), label(second)],
                  record: { game_id: `${g.first}|${g.second}|${g.opening}`, opponent: second.name, rule: "standard", tengen_color: "black", moves: g.moves, ending: g.ending,
                    result: g.first_score === 1 ? "win" : g.first_score === 0 ? "loss" : "draw" },
                })}>
                  <span className="num">开局 {g.opening + 1}</span>
                  <span>{sideName(game, true)} {first.name}</span>
                  <span className={won ? "pair-won" : undefined}>{won ? `${won.name} 胜` : "和棋"}<EndingTag kind={endingKind(g.ending)} text={ending} /></span>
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

const SAVED = "tengen-ladder-layout";

export function Standings({ data, filters }: { data: PublicLadder; filters: ReactNode }) {
  const board = useMemo(() => buildPublicBoard(data), [data]);
  const [pair, setPair] = useState<[string, string] | null>(null);
  const [layout, setLayout] = useState<Layout>(() => (parseJson<Layout>(localStorage.getItem(SAVED), "merged") === "flat" ? "flat" : "merged"));
  const [withOlder, setWithOlder] = useState<ReadonlySet<string>>(new Set());
  const flat = layout === "flat";
  const entries = useMemo((): Entry[] => {
    if (!board) return [];
    return flat
      ? flatRows(board, withOlder).map((r) => ({ key: r.p.id, family: r.family, p: r.p, rank: r.rank }))
      : board.families.map((f) => ({ key: f.id, family: f, p: f.best, rank: f.rank }));
  }, [board, flat, withOlder]);
  const pick = (
    <Seg<Layout> label="各档算力" value={layout} options={[["merged", "合并"], ["flat", "平铺"]]}
      onChange={(v) => { localStorage.setItem(SAVED, JSON.stringify(v)); setLayout(v); }} />
  );
  if (!board) return <><div className="controls games-filter">{filters}</div><p className="quiet">对局刚开始，还排不出名次。</p></>;
  const onGames = (a: string, b: string) => setPair([a, b]);
  const [a, b] = pair?.map((id) => board.players.get(id)) ?? [];
  const c = data.conditions;
  const us = board.families.find((f) => f.ours)?.best;
  return (
    <>
      <div className="controls games-filter">{filters}{pick}</div>
      <Standing lines={entries.map((e) => ({ p: e.p, ours: e.family.ours, rank: e.rank }))} us={us} unit={flat ? "个" : "家"} />
      <Ranking board={board} entries={entries} flat={flat} older={flat ? board.families.filter((f) => f.older.length > 0) : []}
        onOlder={(id) => setWithOlder((old) => { const next = new Set(old); if (!next.delete(id)) next.add(id); return next; })}
        onGames={onGames} />
      <p className="lad-base">
        <Measure value="0" unit="分" /> = {board.zero.name} <Limit p={board.zero} /> · 共<Measure value={board.games} unit="盘" /> · <Ago t={data.updated_at} />更新 · <Link to="/guide" hash="terms">怎么算的</Link>
        <br />
        {c.openings} 个开局 · 固定计算量 · 引擎{threadsText(c.threads)}，哈希 {c.hash_mb} MB
      </p>
      <Versus board={board} onGames={onGames} />
      {a && b && <Games key={a.id + b.id} game={data.game} a={a} b={b} onClose={() => setPair(null)} />}
    </>
  );
}
