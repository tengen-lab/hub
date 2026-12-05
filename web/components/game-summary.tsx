import { utcText, stampText } from "../format";
import { endingKind, gameRecord } from "../game-record";
import type { ReplayItem } from "../types";
import { EndingTag, Measure } from "../ui";
import { SideMark } from "./side-mark";

/** “XQ_b6c512 · 第2176轮”：训练线淡写，轮次是主角 */
function Who({ name }: { name: string }) {
  const cut = name.lastIndexOf(" · ");
  if (cut < 0) return <>{name}</>;
  return (
    <>
      <span className="gs-arm">{name.slice(0, cut)}</span>
      <span className="gs-sep" aria-hidden="true">·</span>
      <b className="gs-round">{name.slice(cut + 3)}</b>
    </>
  );
}

export function GameSummary({ item, moves }: { item: Omit<ReplayItem, "demo">; moves: number }) {
  const { sides, result, rule } = gameRecord(item);
  const kind = item.record.result === "draw" ? "draw" : endingKind(item.record.ending);
  const parts = [
    kind && result ? <EndingTag key="end" kind={kind} text={result} /> : result ? <span key="end">{result}</span> : null,
    rule ? <span key="rule">{rule}</span> : null,
    <Measure key="moves" value={String(moves)} unit="手" />,
    item.at ? <time key="at" className="num" dateTime={item.at} title={utcText(item.at)}>{stampText(item.at)}</time> : null,
  ].filter(Boolean);
  return (
    <div className="game-summary">
      <dl>
        {sides.map(({ side, name, budget, won }, i) => (
          <div key={side}>
            <dt><SideMark game={item.game} first={i === 0} /></dt>
            <dd>
              <Who name={name} />
              {budget && <><span className="gs-sep" aria-hidden="true">·</span><span className="gs-arm">每步<Measure value={budget.value} unit={budget.unit} /></span></>}
              {won && <i className="lib-result win">胜</i>}
            </dd>
          </div>
        ))}
      </dl>
      <p className="game-meta">
        {parts.map((p, i) => <span key={i} className="gm-part">{i > 0 && <span className="gm-dot" aria-hidden="true">·</span>}{p}</span>)}
      </p>
    </div>
  );
}
