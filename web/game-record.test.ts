import { expect, it } from "vitest";
import { gameStampText } from "./format";
import { gameRecord } from "./game-record";

const item = {
  game: "xiangqi",
  arm: "XQ_b6c512",
  milestone: 640,
  record: { game_id: "example", opponent: "Pikafish (nodes=500)", rule: "standard", result: "loss", tengen_color: "black", moves: [] },
};

it("names both sides and marks the engine that won a red-side loss", () => {
  expect(gameRecord(item)).toEqual({
    sides: [
      { side: "红方", name: "XQ_b6c512 · 第640轮", won: false },
      { side: "黑方", name: "Pikafish", budget: { value: "500", unit: "节点" }, won: true },
    ],
    result: "",
    rule: "",
  });
  expect(gameStampText("2026-12-04T08:19:00Z")).toBe("12月4日 16:19");
});

it("names an older checkpoint and marks a win from the second side", () => {
  expect(gameRecord({ ...item, record: { ...item.record, opponent: "Checkpoint r624", tengen_color: "white", result: "win" } }).sides)
    .toEqual([
      { side: "红方", name: "XQ_b6c512 · 第624轮", won: false },
      { side: "黑方", name: "XQ_b6c512 · 第640轮", won: true },
    ]);
});

it("shows a draw explicitly and preserves the rule for Gomoku and Go", () => {
  const record = { ...item.record, opponent: "Rapfi (nodes=1,024)", rule: "renju", result: "draw" };
  const gomoku = gameRecord({ ...item, game: "gomoku15_multirule", arm: "b6c512", record });
  expect(gomoku).toMatchObject({
    sides: [
      { side: "黑方", won: false },
      { side: "白方", name: "Rapfi", budget: { value: "1,024", unit: "节点" }, won: false },
    ],
    rule: "连珠禁手",
    result: "和棋",
  });
  expect(gameRecord({ ...item, game: "go9", record: { ...record, opponent: "KataGo (visits=128)", rule: "tromp_taylor" } }))
    .toMatchObject({
      rule: "数子",
      sides: [{ side: "黑方" }, { side: "白方", name: "KataGo", budget: { value: "128", unit: "次搜索" } }],
    });
});
