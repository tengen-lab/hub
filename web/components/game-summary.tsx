import { gameStampText, utcText } from "../format";
import { gameRecord } from "../game-record";
import type { ReplayItem } from "../types";
import { Measure } from "../ui";

export function GameSummary({ item, moves }: { item: Omit<ReplayItem, "demo">; moves: number }) {
  const { sides, result, rule } = gameRecord(item);
  return (
    <div className="game-summary">
      <dl>
        {sides.map(({ side, name, budget, won }) => (
          <div key={side}>
            <dt>{side}</dt>
            <dd>
              {name}{budget && <> · 每步<Measure value={budget.value} unit={budget.unit} /></>}
              {won && <strong className="game-win">胜</strong>}
            </dd>
          </div>
        ))}
      </dl>
      <p className="game-meta">
        {[result, rule].filter(Boolean).map((text) => <span key={text}>{text} · </span>)}
        <Measure value={String(moves)} unit="手" />
        {item.at && <> · <time dateTime={item.at} title={utcText(item.at)}>{gameStampText(item.at)}</time></>}
      </p>
    </div>
  );
}
