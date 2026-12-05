// 表现分图：每个对手一行，按这一组对局反推的分数和误差，对照选手自己的总分。偏离超出误差的才标出来。
import { type ReactNode } from "react";
import { int, pct } from "../format";
import { type ForestRow, forestGap, forestPm, forestSummary, sum, tallyText } from "../public-ladder";
import { niceTicks } from "./chart";

/** 少于这么多盘时误差太大，点画成空心，和战绩图一致 */
const FEW = 10;
/** 尺子最多铺到总分两边这么远，再远的线头画成箭头 */
const REACH = 1200;
/** 只有一端的界限，朝没有界限的那边至少留这么宽 */
const ROOM = 150;

const signed = (v: number) => (v <= -0.5 ? "−" : v >= 0.5 ? "+" : "") + int(Math.abs(v));
const plain = (v: number) => (v <= -0.5 ? "−" : "") + int(Math.abs(v));

/** 一行右边写的偏离：明显的才写；全胜、全负只写能确定的那一端。 */
function gapText(r: ForestRow): string {
  if (!r.significant) return "";
  const pm = forestPm(r);
  return pm === null ? `${r.side > 0 ? "≥" : "≤"} ${signed(forestGap(r))}` : `${signed(forestGap(r))} ± ${int(pm)}`;
}

function readout(r: ForestRow, who: string, elo: number): string {
  const range = r.lo === null ? `至多 ${plain(r.hi!)}` : r.hi === null ? `至少 ${plain(r.lo)}` : `${plain(r.lo)} 到 ${plain(r.hi)}`;
  const perf = r.perf === null ? "" : `表现分 ${plain(r.perf)}，`;
  const verdict = r.side > 0 ? "，明显偏强" : r.side < 0 ? "，明显偏弱" : "，和总分一致";
  return `对${r.name}：${perf}范围 ${range}，${who}的总分 ${plain(elo)}${verdict}。${tallyText(r.t)}，预计得分率 ${pct(r.expected, 0)}`;
}

interface Scale {
  x(elo: number): string;
  low: number;
  high: number;
  /** 总分的误差半宽 */
  pm: number;
  ticks: number[];
}

function Row({ r, s, who, elo, onPick }: { r: ForestRow; s: Scale; who: string; elo: number; onPick?(r: ForestRow): void }) {
  const tone = r.side > 0 ? " up" : r.side < 0 ? " down" : "";
  const text = readout(r, who, elo);
  const cut = (v: number) => (v < s.low ? " cut-lo" : v > s.high ? " cut-hi" : "");
  let mark: ReactNode;
  if (r.lo !== null && r.hi !== null) {
    mark = (
      <>
        <i className={`fp-ci${cut(r.lo)}${cut(r.hi)}`} style={{ left: s.x(r.lo), right: `calc(100% - ${s.x(r.hi)})` }} />
        <i className={r.t.games < FEW ? "fp-dot few" : "fp-dot"} style={{ left: s.x(r.perf!) }} />
      </>
    );
  } else if (r.hi !== null) {
    // 全负：只有上限，表现分在它左边某处
    mark = (
      <>
        <i className="fp-open lo" style={{ left: 0, right: `calc(100% - ${s.x(r.hi)})` }} />
        <i className="fp-arrow lo" style={{ left: `max(9px, ${s.x(r.hi)})` }} />
      </>
    );
  } else if (r.lo !== null) {
    mark = (
      <>
        <i className="fp-open hi" style={{ left: s.x(r.lo), right: 0 }} />
        <i className="fp-arrow hi" style={{ left: `min(100% - 9px, ${s.x(r.lo)})` }} />
      </>
    );
  }
  const cells = (
    <>
      <span className="fp-name">
        {r.significant ? <b>{r.name}</b> : r.name}
        <small className="num">{r.t.games}&nbsp;盘</small>
      </span>
      <span className="fp-track" aria-hidden="true">
        <Ref s={s} elo={elo} />
        {mark}
      </span>
      <span className="fp-gap num">{gapText(r)}</span>
    </>
  );
  return (
    <li className={`fp-row${tone}`}>
      {onPick ? <button type="button" title={text} aria-label={`看棋谱：${text}`} onClick={() => onPick(r)}>{cells}</button> : <div title={text}>{cells}</div>}
    </li>
  );
}

/** 竖线是总分，浅色带是它的误差；每行各画一段，连起来是一整条。 */
const Ref = ({ s, elo }: { s: Scale; elo: number }) => (
  <>
    {s.ticks.map((t) => <i key={t} className="fp-tick" style={{ left: s.x(t) }} />)}
    <i className="fp-band" style={{ left: s.x(elo - s.pm), right: `calc(100% - ${s.x(elo + s.pm)})` }} />
    <i className="fp-ref" style={{ left: s.x(elo) }} />
  </>
);

/** 一边倒又没偏离总分的对手收成一行，需要时再展开。 */
function Swept({ title, rows, ...rest }: { title: string; rows: ForestRow[]; s: Scale; who: string; elo: number; onPick?(r: ForestRow): void }) {
  if (!rows.length) return null;
  const list = <ul>{rows.map((r) => <Row key={r.id} r={r} {...rest} />)}</ul>;
  if (rows.length === 1) return list;
  return (
    <details className="vs-more fp-more">
      <summary><span>{title}的 {rows.length} 个对手</span><span className="num">{tallyText(sum(rows.map((r) => r.t)))}</span></summary>
      {list}
    </details>
  );
}

/** 一句话结论加表现分图。who 是读屏和提示里的称呼，比如“天元 每步 800 次评估”。 */
export function Forest({ rows, elo, pm, who, onPick, controls }: {
  rows: ForestRow[];
  elo: number;
  pm: number;
  who: string;
  onPick?(r: ForestRow): void;
  /** 放在结论和图之间，比如选哪一档 */
  controls?: ReactNode;
}) {
  if (!rows.length) return <p className="quiet">还没有对局。</p>;
  const swept = (r: ForestRow) => r.perf === null && !r.significant;
  const shown = rows.filter((r) => !swept(r));
  // 尺子盖住画出来的点、两端都有的误差线、标出来的单侧界限（朝没有界限的那边再留一段画箭头）和总分的误差带
  const open = (r: ForestRow) => (r.lo === null && r.hi !== null ? r.hi - ROOM : r.hi === null && r.lo !== null ? r.lo + ROOM : null);
  const ends = [elo - pm, elo + pm, ...shown.flatMap((r) => [r.perf, r.lo, r.hi, open(r)]).filter((v): v is number => v !== null)]
    .map((v) => Math.max(elo - REACH, Math.min(elo + REACH, v)));
  const low0 = Math.min(...ends), high0 = Math.max(...ends);
  const pad = Math.max((high0 - low0) * 0.04, 30);
  const low = low0 - pad, high = high0 + pad;
  const s: Scale = {
    low, high, pm, ticks: niceTicks(low0, high0, 5),
    x: (v: number) => `${(100 * Math.max(0, Math.min(1, (v - low) / (high - low)))).toFixed(2)}%`,
  };
  const common = { s, who, elo, onPick };
  return (
    <div className="fp">
      <p className="fp-lead">{forestSummary(rows)}</p>
      {controls}
      <div className="fp-head" aria-hidden="true">
        <span className="vs-key">
          <span><i className="fp-dot" />表现分</span>
          <span><i className="fp-ref" />总分 <b className="num">{plain(elo)}</b> ± {int(pm)}</span>
        </span>
        <span className="fp-axis">
          {s.ticks.map((t) => <span key={t} className="num" style={{ left: s.x(t) }}>{plain(t)}</span>)}
        </span>
        <span className="r">偏离</span>
      </div>
      <Swept title="全负" rows={rows.filter((r) => swept(r) && r.score === 0)} {...common} />
      <ul>{shown.map((r) => <Row key={r.id} r={r} {...common} />)}</ul>
      <Swept title="全胜" rows={rows.filter((r) => swept(r) && r.score === 1)} {...common} />
    </div>
  );
}
