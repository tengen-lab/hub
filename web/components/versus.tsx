// 一名选手对多名对手的两种看法：逐个对手的得分率和误差，以及两两对阵表。
import { type CSSProperties, type ReactNode, useState } from "react";
import { pct } from "../format";
import { scoreOf, type Tally, tallyText } from "../public-ladder";
import { wilson } from "../strength";

/** 少于这么多盘时误差太大，点画成空心 */
const FEW = 10;

export interface Versus {
  id: string;
  name: ReactNode;
  /** 读屏用的对手名 */
  label: string;
  t: Tally;
  /** 按双方分数预计的得分率 */
  expected: number;
  onPick?(): void;
}

/** 每行一个对手：点是实际得分率，横线是约 95% 的误差范围，竖线是按分数预计的得分率。 */
export function VersusList({ rows, action, head = true }: { rows: Versus[]; action: string; head?: boolean }) {
  return (
    <div className="vs">
      {head && (
        <div className="vs-head" aria-hidden="true">
          <span>对手</span>
          <span className="vs-axis num"><i>0%</i><i>50%</i><i>100%</i></span>
          <span className="r">得分率</span>
          <span className="r">战绩</span>
        </div>
      )}
      <ul>
        {rows.map(({ id, name, label, t, expected, onPick }) => {
          const score = scoreOf(t);
          const [lo, hi] = wilson(score, t.games);
          const text = `对${label}，得分率 ${pct(score, 0)}，误差范围 ${pct(lo, 0)} 到 ${pct(hi, 0)}，预计 ${pct(expected, 0)}，${tallyText(t)}`;
          const cells = (
            <>
              <span className="vs-name">{name}</span>
              <span className="vs-track" aria-hidden="true">
                <i className="vs-ci" style={{ left: pct(lo), right: pct(1 - hi) }} />
                <i className="vs-exp" style={{ left: pct(expected) }} />
                <i className={t.games < FEW ? "vs-dot few" : "vs-dot"} style={{ left: pct(score) }} />
              </span>
              <b className="num r">{pct(score, 0)}</b>
              <span className="num r vs-tally">{tallyText(t)}</span>
            </>
          );
          return (
            <li key={id}>
              {onPick ? <button type="button" title={text} aria-label={`${action}${text}`} onClick={onPick}>{cells}</button> : <div title={text}>{cells}</div>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export const VersusKey = () => (
  <p className="vs-key">
    <span><i className="vs-dot" />实际得分率</span>
    <span><i className="vs-dot few" />不到 {FEW} 盘，仅供参考</span>
    <span><i className="vs-ci" />约 95% 误差范围</span>
    <span><i className="vs-exp" />按分数预计</span>
  </p>
);

export interface CrossItem {
  id: string;
  name: string;
  /** 列头的短名 */
  short: string;
  ours?: boolean;
}

/** 横行对竖列的得分率：蓝色是横行占优，橙色是竖列占优，盘数越少颜色越浅。 */
export function CrossTable({ items, tally, onPick, compact }: {
  items: CrossItem[];
  tally(row: CrossItem, column: CrossItem): Tally | undefined;
  onPick?(row: CrossItem, column: CrossItem): void;
  compact?: boolean;
}) {
  const [hover, setHover] = useState<[number, number] | null>(null);
  return (
    <div className="cross-wrap" tabIndex={0} role="region" aria-label="对阵表，可横向滚动">
      <table className={compact ? "cross compact" : "cross"} onPointerLeave={() => setHover(null)}>
        <thead>
          <tr>
            <td />
            {items.map((f, j) => (
              <th key={f.id} scope="col" className={hover?.[1] === j ? "on" : undefined}><span className="num" aria-hidden="true">{f.short}</span><span className="sr">{f.name}</span></th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((f, i) => (
            <tr key={f.id} className={f.ours ? "ours" : undefined}>
              <th scope="row" className={hover?.[0] === i ? "on" : undefined}>{!compact && <span className="num">{f.short}</span>} {f.name}</th>
              {items.map((g, j) => {
                if (i === j) return <td key={g.id} className="self" />;
                const t = tally(f, g);
                if (!t?.games) return <td key={g.id} className="none" title="没有对局">·</td>;
                const score = scoreOf(t);
                const strength = Math.abs(score - 0.5) * 2 * Math.min(1, 0.35 + t.games / 20);
                const style = { "--tone": score >= 0.5 ? "var(--s1)" : "var(--s2)", "--depth": `${Math.round(strength * 58)}%` } as CSSProperties;
                const text = `${f.name} 对 ${g.name}：得分率 ${pct(score, 0)}，${tallyText(t)}`;
                const cell = <><b className="num">{Math.round(score * 100)}</b><small className="num">{t.games}盘</small></>;
                return (
                  <td key={g.id} onPointerEnter={() => setHover([i, j])}>
                    {onPick
                      ? <button type="button" style={style} title={text} aria-label={text} onClick={() => onPick(f, g)}>{cell}</button>
                      : <div style={style} title={text}>{cell}</div>}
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
