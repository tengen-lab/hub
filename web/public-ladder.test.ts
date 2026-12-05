import { describe, expect, it } from "vitest";
import { gameRecord } from "./game-record";
import { buildPublicBoard, limitText, rankText, thinkTime } from "./public-ladder";
import type { LadderPlayer, PublicLadder } from "./types";

const player = (id: string, over: Partial<LadderPlayer> = {}): LadderPlayer => ({
  id, engine: id.split("@")[0], name: id.split("@")[0], version: "1", search_limit: "nodes 1000", run_id: null, milestone: null,
  details: {}, created_at: "2026-12-04", ...over,
});
const net = (milestone: number) => player(`net${milestone}`, { engine: "run_a", name: "A", run_id: "run_a", milestone, search_limit: "evals 64" });
const p = (gap: number) => 1 / (1 + 10 ** (-gap / 400));

/** 按给定分数下满的循环赛；先手方每盘平均 10 毫秒，后手方 30 毫秒。 */
function ladder(elos: [LadderPlayer, number][], games = 2000, skip: (a: string, b: string) => boolean = () => false): PublicLadder {
  const pairs = elos.flatMap(([a, ea]) => elos.filter(([b]) => b.id !== a.id && !skip(a.id, b.id)).map(([b, eb]) => {
    const wins = games * p(ea - eb);
    return { first: a.id, second: b.id, wins, draws: 0, losses: games - wins, first_ms: 10 * games, second_ms: 30 * games };
  }));
  return { game: "xiangqi", updated_at: "2026-12-04T12:00:00Z", players: elos.map(([x]) => x), pairs,
    conditions: { cpu: "x", gpu: null, threads: 1, hash_mb: 64, openings: 50 } };
}

describe("public ladder", () => {
  it("recovers known strengths, groups an engine's budgets and keeps the zero player fixed", () => {
    const board = buildPublicBoard(ladder([
      [player("elephantfish@d2"), 0], [player("weak@n1"), -150], [player("strong@n1"), 200], [player("strong@n2"), 600], [net(16), 100], [net(32), 300],
    ]))!;
    expect(board.zero.id).toBe("elephantfish@d2");
    for (const [id, elo] of [["weak@n1", -150], ["strong@n1", 200], ["strong@n2", 600], ["net32", 300]] as const)
      expect(Math.abs(board.players.get(id)!.elo - elo)).toBeLessThan(3);
    expect(board.families.map((f) => [f.id, f.best.id, f.ours])).toEqual([
      ["strong", "strong@n2", false], ["run_a", "net32", true], ["elephantfish", "elephantfish@d2", false], ["weak", "weak@n1", false],
    ]);
    expect(board.families[1].past.map((x) => x.id)).toEqual(["net16"]);
    expect(board.families.map((f) => rankText(f.rank))).toEqual(["1", "2", "3", "4"]);
    expect(board.players.get("weak@n1")).toMatchObject({ ms: 20, games: 20_000, provisional: false });
  });

  it("tells a checkpoint's search budgets apart and keeps a budget still being placed out of the headline", () => {
    const deep = player("net32@e800", { engine: "run_a", name: "A", run_id: "run_a", milestone: 32, search_limit: "evals 800" });
    const data = ladder([[player("a@n1"), 0], [player("b@n1"), 100], [net(16), 50], [net(32), 60], [deep, 400]], 200);
    const few = data.pairs.map((x) => (x.first === deep.id || x.second === deep.id ? { ...x, wins: x.wins / 20, losses: x.losses / 20 } : x));
    const placing = buildPublicBoard({ ...data, pairs: few })!;
    const us = placing.families.find((f) => f.ours)!;
    expect([us.best.id, us.players.map((x) => x.id)]).toEqual(["net32", ["net32", deep.id]]);
    expect(["net16", "net32", deep.id].map((id) => placing.players.get(id)!.tag)).toEqual(["第16轮", "第32轮 · 每步 64 次评估", "第32轮 · 每步 800 次评估"]);
    expect(placing.players.get("a@n1")!.tag).toBe("每步 1,000 节点");
    expect(buildPublicBoard(data)!.families.find((f) => f.ours)!.best.id).toBe(deep.id);
  });

  it("shares a rank range until the results separate two engines", () => {
    const of = (games: number) => buildPublicBoard(ladder([[player("a@n1"), 30], [player("b@n1"), 0], [player("c@n1"), -800]], games))!;
    expect(of(40).families.map((f) => rankText(f.rank))).toEqual(["1–2", "1–2", "3"]);
    expect(of(40).families[0].best.pm).toBeGreaterThan(of(4000).families[0].best.pm * 5);
    expect(of(4000).families.map((f) => rankText(f.rank))).toEqual(["1", "2", "3"]);
  });

  it("stays finite on clean sweeps and leaves out players without a common opponent", () => {
    const data = ladder([[player("a@n1"), 5000], [player("b@n1"), 0], [player("c@n1"), 0]], 2, (a, b) => a === "c@n1" || b === "c@n1");
    const board = buildPublicBoard(data)!;
    expect(board.families.map((f) => f.id)).toEqual(["a", "b"]);
    expect([...board.players.values()].every((x) => Number.isFinite(x.elo) && x.pm > 0 && x.provisional)).toBe(true);
    expect(buildPublicBoard({ ...data, pairs: [] })).toBeNull();
  });

  it("keeps the last settled checkpoint as the headline while a newer one is being placed", () => {
    const data = ladder([[player("a@n1"), 0], [player("b@n1"), 100], [net(16), 50], [net(32), 60]], 200);
    const few = data.pairs.map((x) => (x.first === "net32" || x.second === "net32" ? { ...x, wins: x.wins / 20, losses: x.losses / 20 } : x));
    const us = (pairs: typeof few) => buildPublicBoard({ ...data, pairs })!.families.find((f) => f.ours)!;
    expect([us(few).best.id, us(few).entering.map((x) => x.id), us(few).past]).toEqual(["net16", ["net32"], []]);
    expect([us(data.pairs).best.id, us(data.pairs).entering, us(data.pairs).past.map((x) => x.id)]).toEqual(["net32", [], ["net16"]]);
  });

  it("handles a pool where everyone drew", () => {
    const board = buildPublicBoard(ladder([[player("a@n1"), 0], [player("b@n1"), 0]], 2))!;
    expect(board.high - board.low).toBeLessThan(1e-6);
    expect(board.families.map((f) => rankText(f.rank))).toEqual(["1–2", "1–2"]);
  });

  it("writes budgets and thinking time in plain units", () => {
    expect(["nodes 1000", "nodes 500000", "depth 4", "evals 64"].map(limitText)).toEqual(["每步 1,000 节点", "每步 50 万节点", "搜 4 层", "每步 64 次评估"]);
    expect([1234, 85.4, 0.72].map((x) => thinkTime(x).join(""))).toEqual(["1.2秒", "85毫秒", "0.7毫秒"]);
  });

  it("names both sides of a ladder game", () => {
    const record = { game_id: "x", opponent: "", rule: "standard", result: "loss", tengen_color: "black", moves: [1] };
    const { sides } = gameRecord({ game: "xiangqi", arm: "", milestone: 0, record, players: ["象眼", "悟空"] });
    expect(sides).toEqual([{ side: "红方", name: "象眼", won: false }, { side: "黑方", name: "悟空", won: true }]);
  });
});
