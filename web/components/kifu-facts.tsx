// 棋谱卡片标题下的几行：左边一列短标签，右边是值，两种卡片（训练线棋谱、棋谱库）共用，行与行对齐。
// 卡片整个是按钮，里面只能放行内元素，所以用 span 排成两列网格。
import { roundName } from "../format";
import { Stamp } from "../ui";
import { SideMark } from "./side-mark";
import { sideName } from "../boards";

const Sep = () => <span className="kf-sep" aria-hidden="true">·</span>;

export function KifuFacts({ game, first, round, arm, moves, opening, rule, at }: {
  game: string;
  /** 天元是不是先手 */
  first: boolean;
  round?: number;
  arm?: string | null;
  moves: number;
  opening?: number | null;
  rule?: string;
  at?: string | null;
}) {
  return (
    <span className="kifu-facts">
      <span className="kf-k">天元</span>
      <span className="kf-v">
        <SideMark game={game} first={first} />
        <span>执{sideName(game, first).replace("方", "")}</span>
        {round !== undefined && <><Sep /><b>{roundName(round)}</b></>}
        {arm && <small>{arm}</small>}
      </span>
      <span className="kf-k">对局</span>
      <span className="kf-v">
        <span><b>{moves}</b> 手</span>
        {opening != null && <><Sep /><span>开局 <b>{opening + 1}</b></span></>}
        {rule && <><Sep /><span>{rule}</span></>}
      </span>
      {at && (
        <>
          <span className="kf-k">时间</span>
          <span className="kf-v"><Stamp t={at} /></span>
        </>
      )}
    </span>
  );
}
