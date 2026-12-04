import { expect, it } from "vitest";
import { xiangqiEnding } from "../src/xiangqi";

// 公开天梯上每种结局最短的一盘，结局和引擎的规则程序逐盘核对过。
const GAMES: Record<string, [firstScore: number, moves: number[]]> = {
  mate: [0, [10, 586, 421, 1438, 512, 1355, 31, 29, 1367, 421]],
  stalemate: [0, [54, 416, 31, 773, 1, 574, 160, 457, 673, 991, 506, 1317, 455, 160, 559, 214, 177, 299, 918, 556, 966, 1456, 419, 54, 578, 28, 163, 269, 792, 725, 552, 1134, 876, 1276, 72, 673, 41, 177, 728, 167, 454, 8, 1363, 114, 895, 292, 1730, 1652, 1344, 72, 1558, 193, 1314, 268, 1761, 93, 82, 285]],
  perpetual_check: [0, [421, 160, 31, 179, 0, 377, 160, 773, 35, 323, 512, 1601, 1355, 1525, 1289, 114, 1361, 279, 1289, 114, 1361, 279]],
  perpetual_chase: [0, [10, 586, 423, 31, 31, 160, 773, 177, 991, 773, 1205, 435, 1419, 1908, 179, 1721, 371, 1908, 179, 1721, 371]],
};

it.each(Object.entries(GAMES))("recognises a game that ended by %s", (ending, [score, moves]) => {
  expect(xiangqiEnding(moves, score)).toBe(ending);
  // 和棋，或者棋还没下完就记了胜负（比如认输），盘面上都看不出原因
  expect(xiangqiEnding(moves, 0.5)).toBe("rules");
  expect(xiangqiEnding(moves.slice(0, -1), score)).toBe("rules");
});

it("gives up on moves that do not fit the board", () => {
  expect(xiangqiEnding([999999], 1)).toBe("rules");
  expect(xiangqiEnding([0], 1)).toBe("rules");
});
