// 执哪一方的记号：象棋是一枚缩小的帥或將，其他棋是一颗黑子或白子。棋谱卡片、回放、首页的对局摘要共用。
import { gameSpec, sideName } from "../boards";

export function SideMark({ game, first }: { game: string; first: boolean }) {
  const name = sideName(game, first);
  const xiangqi = gameSpec(game)?.kind === "xiangqi";
  const tone = xiangqi ? (first ? "red" : "black") : first ? "black" : "white";
  return (
    <i className={`side-mark ${xiangqi ? "piece" : "stone"} ${tone}`} role="img" aria-label={name} title={name}>
      {xiangqi && (first ? "帥" : "將")}
    </i>
  );
}
