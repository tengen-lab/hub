import { describe, expect, it } from "vitest";
import { gameRecord } from "./game-record";
import {
  buildPublicBoard, exactInterval, expected, FOREST_ALPHA, type ForestRow, forestRows, forestSummary, flatRows, generations, limitText, outsidePoints, performance, rankText, RECENT_GENERATIONS,
  thinkTime,
} from "./public-ladder";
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

  it("keeps a superseded generation as the headline even if its error has since grown, never a tier still being placed", () => {
    const tier = (m: number, evals: number) => player(`n${m}@e${evals}`, { engine: "run_a", name: "A", run_id: "run_a", milestone: m, search_limit: `evals ${evals}` });
    // Few games per pair: every tier is past 100 games but none is within the error target.
    const data = ladder([[player("a@n1"), 0], [player("b@n1"), 300], [tier(16, 64), 100], [tier(16, 800), 250], [tier(32, 64), 150], [tier(32, 800), 400]], 26);
    const thin = data.pairs.map((x) => (x.first === "n32@e800" || x.second === "n32@e800" ? { ...x, wins: x.wins / 13, losses: x.losses / 13 } : x));
    const us = buildPublicBoard({ ...data, pairs: thin })!.families.find((f) => f.ours)!;
    expect(us.best.id).toBe("n16@e800");
    expect(us.entering.map((x) => x.id).sort()).toEqual(["n32@e64", "n32@e800"]);
  });

  it("tells a checkpoint's search budgets apart and keeps a generation out of the headline until all its budgets are rated", () => {
    const deep = player("net32@e800", { engine: "run_a", name: "A", run_id: "run_a", milestone: 32, search_limit: "evals 800" });
    const data = ladder([[player("a@n1"), 0], [player("b@n1"), 100], [net(16), 50], [net(32), 60], [deep, 400]], 200);
    const few = data.pairs.map((x) => (x.first === deep.id || x.second === deep.id ? { ...x, wins: x.wins / 20, losses: x.losses / 20 } : x));
    const placing = buildPublicBoard({ ...data, pairs: few })!;
    const us = placing.families.find((f) => f.ours)!;
    // net32's 64-eval tier has enough games but its 800-eval tier does not: the last fully rated generation stays the headline.
    expect([us.best.id, us.players.map((x) => x.id), us.entering.map((x) => x.id).sort()]).toEqual(["net16", ["net16"], [deep.id, "net32"].sort()]);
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
    expect(Math.abs(board.families[0].best.elo - board.families[1].best.elo)).toBeLessThan(1e-6);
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

  it("rates our weights on games against other engines only and leaves their games with each other off the board", () => {
    const a = player("a@n1"), b = player("b@n1"), c = player("c@n1");
    const data = ladder([[a, 0], [b, 200], [c, 400], [net(16), 100], [net(32), 300]], 200);
    const crushed = { first: "net32", second: "net16", wins: 80, draws: 0, losses: 0, first_ms: 1, second_ms: 1 };
    const fair = buildPublicBoard({ ...data, pairs: data.pairs.filter((x) => !(x.first.startsWith("net") && x.second.startsWith("net"))) })!;
    const board = buildPublicBoard({ ...data, pairs: [...data.pairs, crushed] })!;
    for (const id of ["net16", "net32"]) {
      expect(board.players.get(id)!.elo).toBeCloseTo(fair.players.get(id)!.elo, 6);
      expect(board.players.get(id)!.games).toBe(fair.players.get(id)!.games);
    }
    expect(board.players.get("net32")!.records.has("net16")).toBe(false);
    expect(board.games).toBe(fair.games);
  });

  it("hides old generations that were replaced before they were rated but keeps them in the fit", () => {
    const tier = (m: number, limit: string) => player(`net${m}@${limit}`, { engine: "run_a", name: "A", run_id: "run_a", milestone: m, search_limit: limit });
    const engines: [LadderPlayer, number][] = [[player("a@n1"), 0], [player("b@n1"), 300], [player("c@n1"), 600]];
    const nets: [LadderPlayer, number][] = [[tier(16, "evals 64"), 100], [tier(16, "evals 800"), 250], [tier(32, "evals 64"), 150], [tier(48, "evals 64"), 200], [tier(48, "evals 800"), 350]];
    const data = ladder([...engines, ...nets], 200);
    // 第16轮的 800 档、第32轮都只下了几盘就换代；第48轮是最新的一代，也还在定级。
    const short = new Set(["net16@evals 800", "net32@evals 64", "net48@evals 64", "net48@evals 800"]);
    const pairs = data.pairs.map((x) => (short.has(x.first) || short.has(x.second) ? { ...x, wins: x.wins / 20, losses: x.losses / 20 } : x));
    const board = buildPublicBoard({ ...data, pairs })!;
    const us = board.families.find((f) => f.ours)!;
    expect(["net16@evals 800", "net32@evals 64"].map((id) => board.players.get(id)!.retired)).toEqual([true, true]);
    expect([us.best.id, us.players.map((x) => x.id), us.past, us.entering.map((x) => x.id).sort()]).toEqual(["net16@evals 64", ["net16@evals 64"], [], ["net48@evals 64", "net48@evals 800"]]);
    expect(board.players.get("net16@evals 64")!.tag).toBe("第16轮");
    expect(flatRows(board).map((r) => r.p.id).filter((id) => id.startsWith("net")).sort()).toEqual(["net16@evals 64", "net48@evals 64", "net48@evals 800"]);
    // 换下的旧权重仍在算分里：其他选手的战绩里有它，外部引擎的盘数也算上它。
    expect(board.players.get("a@n1")!.records.has("net32@evals 64")).toBe(true);
    const without = buildPublicBoard({ ...data, players: data.players.filter((x) => x.id !== "net32@evals 64"), pairs: pairs.filter((x) => x.first !== "net32@evals 64" && x.second !== "net32@evals 64") })!;
    expect(board.players.get("a@n1")!.games).toBeGreaterThan(without.players.get("a@n1")!.games);
  });

  it("lists the most recent generations of a run and keeps the older ones apart", () => {
    const count = RECENT_GENERATIONS + 3;
    const engines: [LadderPlayer, number][] = [[player("a@n1"), 0], [player("b@n1"), 300], [player("c@n1"), 600]];
    const nets = Array.from({ length: count }, (_, i): [LadderPlayer, number] => [net(16 * (i + 1)), 50 + 20 * i]);
    const deep = player(`net${16 * count}@e800`, { engine: "run_a", name: "A", run_id: "run_a", milestone: 16 * count, search_limit: "evals 800" });
    const board = buildPublicBoard(ladder([...engines, ...nets, [deep, 500]], 400))!;
    const us = board.families.find((f) => f.ours)!;
    const rounds = (list: { milestone: number | null }[]) => [...new Set(list.map((x) => x.milestone))];
    expect(rounds(us.players)).toEqual([16 * count]);
    expect(rounds(us.past).length).toBe(RECENT_GENERATIONS - 1);
    expect(rounds(us.older).sort((a, b) => a! - b!)).toEqual([16, 32, 48]);
    const { recent, older, olderCount } = generations(us);
    expect([rounds(recent).length, olderCount, older.map((x) => x.milestone)]).toEqual([RECENT_GENERATIONS, 3, [48, 32, 16]]);
    expect(recent.map((x) => x.milestone)).toEqual([...recent.map((x) => x.milestone)].sort((a, b) => b! - a!));
    // 平铺：每档一行，按自己的分数排；更早的几代展开后才排进来。
    const flat = flatRows(board);
    expect(flat.length).toBe(3 + 1 + RECENT_GENERATIONS);
    expect(flat.map((r) => r.p.elo)).toEqual(flat.map((r) => r.p.elo).toSorted((a, b) => b - a));
    expect(flat.every((r, i) => r.rank[0] <= i + 1 && i + 1 <= r.rank[1] && r.rank[1] <= flat.length)).toBe(true);
    expect([rankText(flat[0].rank), flat[0].p.id]).toEqual(["1", "c@n1"]);
    const all = flatRows(board, new Set(["run_a"]));
    expect(all.length).toBe(flat.length + 3);
    expect(all.at(-1)!.rank).toEqual([all.length, all.length]);
  });

  it("puts the rated generations of a run on the internal scale, aligned at the earliest one", () => {
    const tier = (m: number, limit: string) => player(`net${m}@${limit}`, { engine: "run_a", name: "A", run_id: "run_a", milestone: m, search_limit: limit });
    const engines: [LadderPlayer, number][] = [[player("a@n1"), 0], [player("b@n1"), 300], [player("c@n1"), 600]];
    const board = buildPublicBoard(ladder([...engines, [tier(16, "evals 64"), 100], [tier(48, "evals 64"), 250], [tier(48, "evals 800"), 500]], 400))!;
    // A generation still being rated stays off the chart.
    const fresh = tier(64, "evals 64");
    board.players.set(fresh.id, { ...board.players.get("net16@evals 64")!, ...fresh, provisional: true });
    const inside = [{ milestone: 16, elo: 1000, budget: 64 }, { milestone: 32, elo: 1300, budget: 64 }, { milestone: 48, elo: 1600, budget: 64 }];
    const points = outsidePoints(board, "run_a", inside);
    expect(points.map((x) => x.milestone)).toEqual([16, 48]);
    expect(points[0].elo).toBeCloseTo(1000, 6);
    expect(points[1].elo - points[0].elo).toBeCloseTo(board.players.get("net48@evals 64")!.elo - board.players.get("net16@evals 64")!.elo, 6);
    expect(outsidePoints(board, "run_a", inside.map((p) => ({ ...p, budget: 800 }))).map((x) => x.milestone)).toEqual([48]);
    expect(outsidePoints(board, "run_b", inside)).toEqual([]);
    expect(outsidePoints(null, "run_a", inside)).toEqual([]);
  });

  it("bridges each search budget from the previous gap and separates budgets by field", () => {
    const tier = (m: number, limit: string) => player(`net${m}@${limit}`, { engine: "run_a", name: "A", run_id: "run_a", milestone: m, search_limit: limit });
    const engines: [LadderPlayer, number][] = [[player("a@n1"), 0], [player("b@n1"), 300], [player("c@n1"), 600]];
    const board = buildPublicBoard(ladder([...engines, [tier(16, "evals 64"), 100], [tier(48, "evals 64"), 250],
      [tier(80, "evals 129"), 400], [tier(96, "evals 129"), 450]], 400))!;
    // 内部分数在 m=16->48 从 1000 涨到 1600（+600），而同档公开分只涨了一部分，末尾拉开了一段虚胖差
    const inside = [
      { milestone: 16, elo: 1000, budget: 64 }, { milestone: 48, elo: 1600, budget: 64 },
      { milestone: 80, elo: 2000, budget: 129 }, { milestone: 96, elo: 2100, budget: 129 },
    ];
    const points = outsidePoints(board, "run_a", inside);
    expect(points.map((x) => [x.milestone, x.budget])).toEqual([[16, 64], [48, 64], [80, 129], [96, 129]]);
    expect(points[0].elo).toBeCloseTo(1000, 6);
    // 129 档和 64 档在公开榜没有共同轮次时，起点 m=80 承接上一段末尾 m=48 与黑线的差，而不是重新归零贴回 2000
    const priorGap = 1600 - points[1].elo;
    expect(priorGap).toBeGreaterThan(100);
    expect(2000 - points[2].elo).toBeCloseTo(priorGap, 6);
    expect(points[3].elo - points[2].elo).toBeCloseTo(board.players.get("net96@evals 129")!.elo - board.players.get("net80@evals 129")!.elo, 6);
  });

  it("bridges directly via shared public milestones when both budgets were rated on the same round", () => {
    const tier = (m: number, limit: string) => player(`net${m}@${limit}`, { engine: "run_a", name: "A", run_id: "run_a", milestone: m, search_limit: limit });
    const engines: [LadderPlayer, number][] = [[player("a@n1"), 0], [player("b@n1"), 300], [player("c@n1"), 600]];
    const board = buildPublicBoard(ladder([...engines, [tier(16, "evals 64"), 100], [tier(48, "evals 64"), 250],
      [tier(48, "evals 129"), 350], [tier(80, "evals 129"), 450]], 400))!;
    const inside = [
      { milestone: 16, elo: 1000, budget: 64 }, { milestone: 48, elo: 1600, budget: 64 },
      { milestone: 80, elo: 2000, budget: 129 },
    ];
    const points = outsidePoints(board, "run_a", inside);
    expect(points.map((x) => x.milestone)).toEqual([16, 48, 80]);
    expect(points[2].elo - points[1].elo).toBeCloseTo(
      board.players.get("net80@evals 129")!.elo - board.players.get("net48@evals 129")!.elo,
      6,
    );
  });
});

describe("performance against each opponent", () => {
  it("turns a score into a rating with the score's error, one-sided on a clean sweep", () => {
    const even = performance(500, 0.5, 2);
    expect(even.perf).toBeCloseTo(500, 9);
    expect(even.hi! - 500).toBeCloseTo(500 - even.lo!, 6);
    // exact 95% interval of 1 out of 2 is about 1.3%–98.7%, so two games say almost nothing
    expect(even.hi! - 500).toBeGreaterThan(740);
    expect(even.hi! - 500).toBeLessThan(775);
    // 64% is about +100 over the opponent
    expect(performance(0, 0.64, 1000).perf).toBeCloseTo(100, -1);
    const lost = performance(500, 0, 20);
    expect([lost.perf, lost.lo]).toEqual([null, null]);
    const top = 1 - 0.025 ** (1 / 20); // exact upper end at 0 of 20
    expect(lost.hi! - 500).toBeCloseTo(400 * Math.log10(top / (1 - top)), 4);
    const won = performance(500, 1, 20);
    expect([won.perf, won.hi]).toEqual([null, null]);
    expect(won.lo! - 500).toBeCloseTo(-(lost.hi! - 500), 6);
  });

  it("lists a player's outside opponents strongest first and flags only results outside their error", () => {
    const tier = (m: number): [LadderPlayer, number] => [player(`net${m}`, { engine: "run_a", name: "A", run_id: "run_a", milestone: m, search_limit: "evals 64" }), 300];
    const data = ladder([[player("a@n1"), -600], [player("b@n1"), 0], [player("c@n1"), 900], [player("d@n1"), 300], tier(8), tier(16), tier(32)], 400);
    const hit = (x: { first: string; second: string }, a: string, b: string) => (x.first === a && x.second === b) || (x.first === b && x.second === a);
    const pairs = data.pairs
      // 第8轮只下了几盘就换代
      .map((x) => (x.first === "net8" || x.second === "net8" ? { ...x, wins: x.wins / 200, losses: x.losses / 200 } : x))
      .filter((x) => !hit(x, "net32", "a@n1") && !hit(x, "net32", "c@n1"));
    pairs.push(
      // 输光了一个弱得多的对手：上限都在总分下面，明显偏弱
      { first: "net32", second: "a@n1", wins: 0, draws: 0, losses: 20, first_ms: 1, second_ms: 1 },
      // 输给强得多的对手两盘：上限在总分上面，和总分一致
      { first: "net32", second: "c@n1", wins: 0, draws: 0, losses: 2, first_ms: 1, second_ms: 1 },
    );
    const board = buildPublicBoard({ ...data, pairs })!;
    expect(board.players.get("net8")!.retired).toBe(true);
    const me = board.players.get("net32")!;
    const rows = forestRows(board, me);
    expect(rows.map((r) => r.id)).toEqual(["c@n1", "d@n1", "b@n1", "a@n1"]);
    const [c, d, , a] = rows;
    expect(a).toMatchObject({ name: "a 每步 1,000 节点", perf: null, lo: null, deviation: null, side: -1, significant: true, score: 0 });
    expect(a.hi!).toBeLessThan(me.elo);
    expect(a.devHi).toBeCloseTo(a.hi! - me.elo, 9);
    expect(c).toMatchObject({ perf: null, lo: null, side: 0, significant: false });
    expect(c.hi!).toBeGreaterThan(me.elo);
    expect(d.significant).toBe(false);
    expect(d.lo!).toBeLessThan(me.elo);
    expect(d.hi!).toBeGreaterThan(me.elo);
    expect(d.deviation).toBeCloseTo(d.perf! - me.elo, 9);
    expect(d.expected).toBeCloseTo(expected(me.elo - d.p.elo), 9);
    expect(forestSummary(rows)).toMatch(/^对 4 个对手，3 个和总分一致；对a 每步 1,000 节点全负，至少弱 \d+0 分。$/);
    // 外部引擎的对手里有天元各档，但没有换下的旧权重，也没有自家的其他档
    const theirs = forestRows(board, board.players.get("b@n1")!).map((r) => r.id);
    expect(theirs).toContain("net32");
    expect(theirs).not.toContain("net8");
    expect(theirs).not.toContain("b@n1");
  });

  it("does not flag a split pair of games against a far stronger or weaker opponent", () => {
    const data = ladder([[player("a@n1"), 0], [player("b@n1"), 300], [player("strong@n1"), 1000], [player("weak@n1"), -400],
      [player("net@e64", { engine: "run_a", name: "A", run_id: "run_a", milestone: 8, search_limit: "evals 64" }), 300]], 400);
    const pairs = data.pairs.filter((x) => !["strong@n1", "weak@n1"].some((o) => [x.first, x.second].includes(o) && [x.first, x.second].includes("net@e64")));
    pairs.push({ first: "net@e64", second: "strong@n1", wins: 1, draws: 0, losses: 1, first_ms: 1, second_ms: 1 },
      { first: "net@e64", second: "weak@n1", wins: 1, draws: 0, losses: 1, first_ms: 1, second_ms: 1 });
    const board = buildPublicBoard({ ...data, pairs })!;
    const rows = forestRows(board, board.players.get("net@e64")!);
    expect(rows.filter((r) => ["strong@n1", "weak@n1"].includes(r.id)).map((r) => r.significant)).toEqual([false, false]);
    expect(exactInterval(0.5, 2, FOREST_ALPHA)[0]).toBeLessThan(0.001);
  });

  it("sums up in one sentence, naming at most the two largest deviations", () => {
    const row = (name: string, deviation: number, pm: number, side: -1 | 0 | 1): ForestRow => ({
      p: {} as ForestRow["p"], id: name, name, t: { games: 100, wins: 50, draws: 0, losses: 50 }, score: 0.5, expected: 0.5,
      perf: 1000 + deviation, lo: 1000 + deviation - pm, hi: 1000 + deviation + pm, deviation, devLo: deviation - pm, devHi: deviation + pm, side, significant: side !== 0,
    });
    expect(forestSummary([row("甲", 10, 50, 0), row("乙", -20, 60, 0)])).toBe("对每个对手的表现都和总分一致。");
    expect(forestSummary([])).toBe("");
    const mixed = [row("甲", 10, 50, 0), row("乙", -118, 61, -1), row("丙", 300, 120, 1), row("丁", 90, 70, 1)];
    expect(forestSummary(mixed)).toBe("对 4 个对手，1 个和总分一致；对丙明显偏强，约强 300 分（±120）；对乙明显偏弱，约弱 120 分（±60）；另有 1 个也明显偏离。");
  });
});
