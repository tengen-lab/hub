// 棋谱的双方、胜负和规则，各个入口共用同一套写法。
import { gameSpec, ruleLabel, sideName } from "./boards";
import { int } from "./format";
import type { ReplayItem } from "./types";

const OPPONENT: Record<string, string> = {
  rust_rollout_baseline: "随机落子（流程测试）",
  untrained_init: "未训练的初始模型",
};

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
    result: record.result === "draw" ? "和棋" : win === null ? "结果未注明" : "",
    rule: gameSpec(game)?.kind === "xiangqi" ? "" : ruleLabel(game, record.rule),
  };
}
