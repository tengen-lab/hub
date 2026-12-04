import { gameStampText, utcText } from "../format";
import { gameRecord } from "../game-record";
import type { ReplayItem } from "../types";

export function GameSummary({ item, moves }: { item: Omit<ReplayItem, "demo">; moves: number }) {
  const { sides, result, rule } = gameRecord(item);
  return (
    <div className="game-summary">
      <dl>
        {sides.map(({ side, name, won }) => (
          <div key={side}>
            <dt>{side}</dt>
            <dd>{name}{won && <strong className="game-win">胜</strong>}</dd>
          </div>
        ))}
      </dl>
      <p className="game-meta">
        {[result, rule, `${moves}手`].filter(Boolean).join(" · ")}
        {item.at && <> · <time dateTime={item.at} title={utcText(item.at)}>{gameStampText(item.at)}</time></>}
      </p>
    </div>
  );
}
