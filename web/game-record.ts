// 棋谱的双方、胜负和规则，各个入口共用同一套写法。
import { gameSpec, ruleLabel, sideName } from "./boards";
import { int } from "./format";
import type { ReplayItem } from "./types";

const OPPONENT: Record<string, string> = {
  rust_rollout_baseline: "随机落子（流程测试）",
  untrained_init: "未训练的初始模型",
};

/** 在棋盘上分出胜负的结束方式，其余是判负 */
export const ON_BOARD = new Set(["mate", "stalemate"]);

/** 分出胜负的棋怎么结束的。loser 是判负的一方，怎么称呼由所在的页面决定。 */
/** 结束方式分三类上色：棋盘上分出胜负、判负、认输 */
export function endingKind(ending: string | undefined): "board" | "foul" | "resign" | null {
  if (!ending) return null;
  if (ON_BOARD.has(ending)) return "board";
  return ending === "resign" ? "resign" : "foul";
}

export function endingText(ending: string | undefined, loser: string): string {
  if (ending === "mate") return "将死";
  if (ending === "stalemate") return "困毙";
  const foul: Record<string, string> = { perpetual_check: "长将判负", perpetual_chase: "长捉判负", illegal_move: "违规判负", resign: "认输" };
  return ending && foul[ending] ? loser + foul[ending] : "";
}

export function gameRecord({ game, record, arm, milestone, players }: Pick<ReplayItem, "game" | "record" | "arm" | "milestone" | "players">) {
  const round = (n: number) => `${arm} · 第${n}轮`;
  const name = record.opponent?.trim() ?? "";
  const checkpoint = /^Checkpoint r(\d+)$/i.exec(name);
  const engine = /^(.+?)\s*\(\s*(nodes|visits|depth)\s*=\s*(\d+(?:,\d{3})*)\s*\)$/i.exec(name);
  const budget = { nodes: "节点", visits: "次搜索", depth: "层" };
  const opponent = checkpoint
    ? { name: round(Number(checkpoint[1])) }
    : engine
      ? {
          name: engine[1],
          budget: {
            value: int(Number(engine[3].replaceAll(",", ""))),
            unit: budget[engine[2].toLowerCase() as keyof typeof budget],
          },
        }
      : { name: (OPPONENT[name] ?? name) || "未注明" };
  // 象棋旧记录也用 black / white 表示先手 / 后手。
  const tengenFirst = !["white", "后手", "黑方"].includes(record.tengen_color?.toLowerCase() ?? "");
  const win = record.result === "win" ? tengenFirst : record.result === "loss" ? !tengenFirst : null;
  return {
    sides: [true, false].map((first): { side: string; name: string; budget?: { value: string; unit: string }; won: boolean } => ({
      side: sideName(game, first),
      ...(players ? { name: players[first ? 0 : 1] } : first === tengenFirst ? { name: round(milestone) } : opponent),
      won: first === win,
    })),
    result: record.result === "draw" ? "和棋" : win === null ? "结果未注明" : endingText(record.ending, sideName(game, !win)),
    rule: gameSpec(game)?.kind === "xiangqi" ? "" : ruleLabel(game, record.rule),
  };
}
