import { describe, expect, it } from "vitest";
import { normalizeMatches } from "../src/strength";
import games from "../test/fixtures/worker_games.json";
import { XQ_FACE, buildTimeline, decodeXiangqi, goPlay, xiangqiMoveTable } from "./boards";
import { GLYPHS } from "./glyphs";
import { DEMO_GAMES } from "./demo-games";
import { nodeHardware } from "./format";
import { demoData } from "./demo";
import { buildLadder, ladderPools, type NetEntry } from "./ladder";
import { currentGroups, eloText, groupRatings, rate, splitLossIsSynthetic, summarize, wilson } from "./strength";
import type { EvalMatch, RatedRun, Rating } from "./types";

it("shows the registered inference backend beside the GPU when available", () => {
  expect(nodeHardware({gpu_name:"NVIDIA L4", actor_backend:"native-cuda"})).toBe("NVIDIA L4 · native-cuda");
  expect(nodeHardware({gpu_name:"NVIDIA L4", actor_backend:null})).toBe("NVIDIA L4");
  expect(nodeHardware({gpu_name:null, actor_backend:"ort-webgpu"})).toBe("ort-webgpu");
});

const match = (over: Partial<EvalMatch>): EvalMatch => ({
  anchor: "Rapfi",
  kind: "external",
  our_budget: 64,
  anchor_budget: 1024,
  rule: null,
  games: 100,
  wins: 50,
  draws: 0,
  losses: 50,
  score: 0.5,
  ...over,
});
const rating = (milestone: number, ...matches: EvalMatch[]): Rating => ({
  milestone,
  status: "completed",
  completed_at: null,
  matches,
});

describe("board replay follows engine/crates/tengen-games", () => {
  it("rebuilds the 2062-entry xiangqi move table", () => {
    expect(xiangqiMoveTable().src).toHaveLength(2062);
  });

  it("replays real tengen-worker games of every kind to the last move", () => {
    expect(games.map((g) => g.game)).toEqual(["xiangqi", "gomoku15_multirule", "othello8", "go9"]);
    for (const g of games) {
      const tl = buildTimeline(g.game, g)!;
      expect(tl.broken, g.game).toBeNull();
      expect(tl.frames, g.game).toHaveLength(g.moves.length + 1);
    }
  });

  it("decodes xiangqi from actions even when moves_uci is unrotated or just action numbers", () => {
    const { moves, moves_uci } = DEMO_GAMES.xqR;
    const truth = decodeXiangqi({ moves_uci }); // 示例里的 UCI 是真实坐标
    expect(truth).toHaveLength(moves.length);
    expect(decodeXiangqi({ moves, moves_uci: moves.map(String) })).toEqual(truth);
    const rot = (u: string) =>
      [0, 2]
        .map((i) => String.fromCharCode(97 + 8 - (u.charCodeAt(i) - 97)) + (9 - Number(u[i + 1])))
        .join("");
    const unrotated = moves_uci.map((u, i) => (i % 2 ? rot(u) : u));
    expect(decodeXiangqi({ moves_uci: unrotated })).toEqual(truth);
  });

  it("writes Chinese notation", () => {
    const opening = buildTimeline("xiangqi", { moves_uci: ["h2e2", "h9g7", "h0g2", "i9h9"] })!;
    expect(opening.labels).toEqual(["炮二平五", "马8进7", "马二进三", "车9平8"]);
  });

  it("captures go groups and allows multi-stone suicide", () => {
    // engine 的 go9 测试：黑 B9 被提
    const ko = buildTimeline("go9", { moves: [1, 2, 9, 10, 79, 0] })!;
    expect(ko.frames.at(-1)!.cells[1]).toBe(0);
    expect(ko.labels[0]).toBe("B9");
    const cells = new Array<number>(81).fill(0);
    cells[0] = 1;
    for (const s of [2, 9, 10]) cells[s] = 2;
    expect(goPlay(cells, 1, 1, 9, 9)).toEqual([2, 0]);
    expect(cells[0] + cells[1]).toBe(0);
  });

  it("stops at an unreadable move instead of inventing positions", () => {
    const tl = buildTimeline("go9", { moves: [40, 41, 40, 42] })!;
    expect(tl.broken).toBe(3);
    expect(tl.frames).toHaveLength(3);
    expect(buildTimeline("xiangqi", { moves: [0, 0, 999999] })!.broken).not.toBeNull();
  });

  it("ships demo games that replay completely", () => {
    const { details, games } = demoData();
    for (const d of Object.values(details)) {
      expect(d.run.id.startsWith("demo-")).toBe(true);
      for (const e of games[d.run.id].rounds) {
        for (const g of e.games) {
          expect(buildTimeline(d.run.game, g)!.broken).toBeNull();
        }
      }
    }
    expect(Object.values(games).flatMap((g) => g.rounds.flatMap((r) => r.games)).length).toBeGreaterThan(0);
  });
});

it("has a drawn glyph for every xiangqi piece and the river", () => {
  expect([...Object.values(XQ_FACE), ..."楚河漢界"].filter((char) => !GLYPHS[char])).toEqual([]);
});

describe("strength reading", () => {
  it("never reports a finite Elo for a clean sweep", () => {
    expect(wilson(1, 20)[1]).toBe(1);
    const r = rate(match({ games: 20, wins: 20, losses: 0, score: 1 }));
    expect(r.pm).toBeNull();
    expect(eloText(r)).toMatch(/^≥ \+\d+$/);
    expect(eloText(rate(match({ games: 20, wins: 0, losses: 20, score: 0 })))).toMatch(/^≤ −\d+$/);
  });

  it("keeps a lucky small sample from becoming the strongest rating", () => {
    const s = summarize([rating(8, match({ score: 0.6 })), rating(16, match({ games: 10, score: 0.9 }))]);
    expect(s.latest?.milestone).toBe(16);
    expect(s.strongest?.milestone).toBe(8);
  });

  it("does not mix opponents, and prefers external anchors over internal ones", () => {
    const s = summarize([
      rating(8, match({ anchor: "untrained_init", kind: "internal", score: 1 }), match({ score: 0.2 })),
    ]);
    expect(s.groups).toHaveLength(2);
    expect(s.group?.match.anchor).toBe("Rapfi");
  });

  it("treats random-move smoke evaluations as no evidence of strength", () => {
    const s = summarize([rating(2, match({ anchor: "rust_rollout_baseline", kind: "smoke", games: 500 }))]);
    expect(s.strongest).toBeNull();
  });

  describe("drops external anchors that are no longer measured", () => {
    const pika = (budget: number) => match({ anchor: "Pikafish", anchor_budget: budget });
    const inner = (m: number) => match({ anchor: `Checkpoint r${m}`, kind: "internal", opponent_milestone: m });
    const listed = (ratings: Rating[]) =>
      currentGroups(groupRatings(ratings), ratings).map((g) => g.match.anchor_budget);

    it("hides anchors last measured long before the newest evaluations", () => {
      // 线上 run_9d7d2fc2ac 的样子：1872 之后的评测只和历代权重下
      const ratings = [
        rating(1824, pika(10), pika(100), pika(500)),
        rating(1872, pika(10), pika(100), pika(500), pika(2000)),
        ...[1920, 1968, 2000, 2016, 2032].map((m) => rating(m, inner(m - 16))),
        { ...rating(2048), status: "running" },
      ];
      expect(groupRatings(ratings)).toHaveLength(4);
      expect(listed(ratings)).toEqual([]);
    });

    it("keeps anchors measured every evaluation or every other one", () => {
      const ratings = [8, 16, 24, 32, 40].map((m) =>
        rating(m, pika(100), ...(m % 16 === 0 ? [pika(500)] : [])),
      );
      expect(listed(ratings).sort()).toEqual([100, 500]);
    });

    it("hides only the anchor that stopped", () => {
      const ratings = [8, 16, 24, 32, 40].map((m) => rating(m, pika(100), ...(m <= 16 ? [pika(2000)] : [])));
      expect(listed(ratings)).toEqual([100]);
    });

    it("does not count unfinished evaluations, and keeps everything while there are few", () => {
      const ratings = [
        rating(8, pika(100), pika(500)),
        rating(16, pika(500)),
        rating(24, pika(500)),
        ...[32, 40, 48].map((m) => ({ ...rating(m), status: "running" })),
      ];
      expect(listed(ratings).sort()).toEqual([100, 500]);
      expect(listed(ratings.slice(1, 3)).sort()).toEqual([500]);
      expect(listed([rating(8, pika(100)), rating(16), rating(24)])).toEqual([100]);
    });

    it("keeps internal and smoke opponents", () => {
      const ratings = [
        rating(8, match({ anchor: "untrained_init", kind: "internal" }), match({ anchor: "rust_rollout_baseline", kind: "smoke" })),
        ...[16, 24, 32].map((m) => rating(m, inner(m - 8))),
      ];
      expect(currentGroups(groupRatings(ratings), ratings)).toHaveLength(2);
    });

    it("keeps every opponent of the demo runs", () => {
      for (const d of Object.values(demoData().details)) {
        const groups = groupRatings(d.evals);
        expect(currentGroups(groups, d.evals), d.run.id).toEqual(groups);
      }
    });
  });

  it("flags policy/value losses that are just a fixed split", () => {
    const row = (t: number, p: number) => ({
      ...demoData().details["demo-go9"].metrics[0],
      loss_total: t,
      loss_policy: p,
      loss_value: t - p,
    });
    expect(splitLossIsSynthetic([row(2, 1.4), row(1, 0.7)])).toBe(true);
    expect(splitLossIsSynthetic([row(2, 1.4), row(1, 0.6)])).toBe(false);
  });
});

describe("ladder", () => {
  const run = (id: string, ratings: Rating[], over: Partial<RatedRun> = {}) =>
    ({ id, title: id, game: "xiangqi", status: "active", ratings, ...over }) as RatedRun;
  const p = (elo: number) => 1 / (1 + 10 ** (-elo / 400));
  const vs = (elo: number, anchorElo: number, budget: number, games = 4000) =>
    match({ anchor: "Pikafish", anchor_budget: budget, games, score: p(elo - anchorElo) });
  const only = (runs: RatedRun[]) => {
    const pools = ladderPools(runs);
    expect(pools).toHaveLength(1);
    return buildLadder(pools[0]);
  };
  const elo = (l: ReturnType<typeof buildLadder>, id: string) => l.entries.find((e) => e.id.startsWith(id))!.elo;

  it("recovers known ratings through shared opponents and pins the weakest rung at 0", () => {
    // a 只见过 100 和 500 两档，b 只见过 500 和 2000 两档，靠 500 这一档连起来
    const l = only([
      run("a", [rating(8, vs(150, 0, 100), vs(150, 300, 500))]),
      run("b", [rating(8, vs(450, 300, 500), vs(450, 620, 2000))]),
    ]);
    expect(elo(l, "Pikafish|100")).toBe(0);
    for (const [id, want] of [["Pikafish|500", 300], ["Pikafish|2000", 620], ["a", 150], ["b", 450]] as const)
      expect(Math.abs(elo(l, id) - want)).toBeLessThan(3);
    expect(l.entries.map((e) => e.id.split("|").slice(0, 2).join("|"))).toEqual([
      "Pikafish|2000",
      "b|8",
      "Pikafish|500",
      "a|8",
      "Pikafish|100",
    ]);
    expect(l.unlinked).toBe(0);
  });

  it("matches the analytic error for a single pairing and shrinks with more games", () => {
    const pm = (games: number) => (only([run("a", [rating(8, vs(0, 0, 100, games))])]).entries[0] as NetEntry).pm;
    const net = (games: number) => only([run("a", [rating(8, vs(0, 0, 100, games))])]).entries.find((e) => e.kind === "net")!.pm;
    // 五五开时标准差 = 2 / √n（自然对数），两倍标准差换算成 Elo
    expect(net(400)).toBeCloseTo((2 * 2 * 400) / Math.LN10 / Math.sqrt(401), 6);
    expect(net(1600)).toBeLessThan(net(400) * 0.51);
    expect(Number.isFinite(pm(400))).toBe(true);
  });

  it("rates checkpoints by their own matches once they have any, with the earliest at 0", () => {
    const through = match({ kind: "internal", anchor: "Checkpoint r8", opponent_milestone: 8,
      our_budget: 64, anchor_budget: 64, games: 8, wins: 4, draws: 2, losses: 2, score: 5 / 8 });
    const external = match({ anchor: "Pikafish", anchor_budget: 10, our_budget: 64, games: 8, wins: 2, losses: 6, score: 2 / 8 });
    const l = only([run("a", [rating(8, external), rating(16, through, external)])]);
    const [later, earlier] = l.entries;
    expect(l.entries.map((e) => e.id)).toEqual(["a|16|64", "a|8|64"]);
    expect(earlier.elo).toBe(0);
    expect(later.elo).toBeCloseTo(400 * Math.log10(6 / 4), 6);
    // 两个权重平分它们之间的误差
    expect(later.pm).toBeCloseTo((400 / Math.LN10) / Math.sqrt(10 * 0.6 * 0.4), 6);
    expect(earlier.pm).toBeCloseTo(later.pm, 6);
    expect(earlier.records.find(r => r.opponent === later.id)).toMatchObject({ score: 3 / 8, wins: 2, draws: 2, losses: 4 });
    expect(only([run("a", [rating(8, external)])]).entries.map((e) => e.kind)).toEqual(["anchor", "net"]);
  });

  it("gives each run with its own matches a separate board and keeps the others together", () => {
    const own = match({ kind: "internal", anchor: "Checkpoint r8", opponent_milestone: 8, our_budget: 64, anchor_budget: 64, games: 40, wins: 25, losses: 15, score: 25 / 40 });
    const pools = ladderPools([
      run("a", [rating(8, vs(0, 0, 100)), rating(16, own, vs(50, 0, 100))]),
      run("b", [rating(8, vs(0, 0, 100)), rating(16, own)]),
      run("c", [rating(8, vs(0, 0, 100))]),
      run("d", [rating(8, vs(80, 0, 100))]),
    ]);
    expect(pools.map((p) => [p.key, p.run?.id ?? null, p.matches.length])).toEqual([
      ["xiangqi||a", "a", 1], ["xiangqi||b", "b", 1], ["xiangqi|", null, 2],
    ]);
  });

  it("keeps the fit finite for hundreds of checkpoint ratings", () => {
    const ratings = Array.from({ length: 400 }, (_, i) => {
      const budget = 1 + i % 24;
      const matches = [vs(i, budget * 16, budget, 80)];
      for (const step of [1, 4]) if (i >= step) {
        matches.push(match({ kind: "internal", anchor: `Checkpoint r${i + 1 - step}`,
          opponent_milestone: i + 1 - step, anchor_budget: matches[0].our_budget, games: 40, score: 0.55 }));
      }
      return rating(i + 1, ...matches);
    });
    const l = only([run("long", ratings)]);
    expect(l.entries).toHaveLength(400);
    expect(l.unlinked).toBe(0);
    expect(l.entries.every(e => Number.isFinite(e.elo) && Number.isFinite(e.pm))).toBe(true);
  });

  it("stays finite on clean sweeps and does not call a tiny sample the best", () => {
    const l = only([
      run("a", [
        rating(8, vs(100, 0, 100, 200)),
        rating(16, match({ anchor: "Pikafish", anchor_budget: 100, games: 6, score: 1, wins: 6, losses: 0 })),
      ]),
    ]);
    const nets = l.entries.filter((e): e is NetEntry => e.kind === "net");
    expect(nets.every((e) => Number.isFinite(e.elo) && Number.isFinite(e.pm))).toBe(true);
    expect(nets.find((e) => e.latest)?.milestone).toBe(16);
    expect(nets.find((e) => e.best)?.milestone).toBe(8);
  });

  it("keeps games, gomoku rules, internal opponents and archived runs apart", () => {
    const gm = (rule: string) => match({ rule });
    const pools = ladderPools([
      run("g", [rating(8, gm("renju"), gm("freestyle"))], { game: "gomoku15_multirule" }),
      run("x", [rating(8, vs(0, 0, 100), match({ anchor: "untrained_init", kind: "internal" }))]),
      run("old", [rating(8, vs(0, 0, 100))], { status: "archived" }),
    ]);
    expect(pools.map((x) => [x.key, x.matches.length])).toEqual([
      ["gomoku15_multirule|renju", 1],
      ["gomoku15_multirule|freestyle", 1],
      ["xiangqi|", 1],
    ]);
  });

  it("leaves out nets without a common opponent instead of inventing a comparison", () => {
    const l = only([
      run("a", [rating(8, vs(0, 0, 100)), rating(16, vs(50, 0, 100))]),
      run("b", [rating(8, vs(0, 0, 9999))]),
    ]);
    expect(l.unlinked).toBe(1);
    expect(l.entries.some((e) => e.id.startsWith("b|"))).toBe(false);
  });
});

describe("eval report normalisation", () => {
  it("reads per-opponent rows from scale reports", () => {
    const out = normalizeMatches({
      win_rate: 0.5,
      games_played: 0,
      summary: {
        rapfi_rows: [
          {
            rule_name: "renju",
            our_evals: 64,
            rapfi_max_node: 1024,
            games: 100,
            wins: 40,
            draws: 10,
            losses: 50,
            score: 0.45,
          },
        ],
      },
    });
    expect(out).toEqual([
      {
        anchor: "Rapfi",
        kind: "external",
        our_budget: 64,
        anchor_budget: 1024,
        rule: "renju",
        games: 100,
        wins: 40,
        draws: 10,
        losses: 50,
        score: 0.45,
      },
    ]);
  });

  it("drops the driver's 0.5 placeholder when no games were played", () => {
    expect(normalizeMatches({ win_rate: 0.5, games_played: 0, summary: {} })).toEqual([]);
  });

  it("preserves checkpoint rounds and separates gomoku rules using the replay records", () => {
    const rows = normalizeMatches({ win_rate: 0, games_played: 8,
      summary: {
        rapfi_rows: [{ rule_name: "renju", our_evals: 64, rapfi_max_node: 10, games: 8, wins: 0, draws: 0, losses: 8 }],
        internal_rows: [{ opponent_milestone: 624, our_evals: 64, opponent_evals: 64, games: 4, wins: 2, draws: 1, losses: 1 }],
      },
      internal_games: [
        { rule: "renju", result: "win" }, { rule: "renju", result: "draw" },
        { rule: "standard", result: "win" }, { rule: "standard", result: "loss" },
      ],
    });
    expect(rows).toMatchObject([
      { kind: "external", anchor_budget: 10, games: 8, score: 0 },
      { kind: "internal", anchor: "Checkpoint r624", opponent_milestone: 624, rule: "renju", games: 2, score: 0.75 },
      { kind: "internal", anchor: "Checkpoint r624", opponent_milestone: 624, rule: "standard", games: 2, score: 0.5 },
    ]);
  });
});
