import { describe, expect, it } from "vitest";
import { normalizeMatches } from "../src/strength";
import games from "../test/fixtures/worker_games.json";
import { buildTimeline, decodeXiangqi, goPlay, xiangqiMoveTable } from "./boards";
import { DEMO_GAMES } from "./demo-games";
import { demoData } from "./demo";
import { caveats, eloText, rate, splitLossIsSynthetic, summarize, wilson } from "./strength";
import type { EvalMatch, Rating } from "./types";
import { esc } from "./util";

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
    const { details } = demoData();
    for (const d of Object.values(details)) {
      expect(d.run.id.startsWith("demo-")).toBe(true);
      for (const e of d.evals) {
        for (const g of JSON.parse(e.sample_games_json ?? "[]")) {
          expect(buildTimeline(d.run.game, g)!.broken).toBeNull();
        }
      }
    }
  });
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
    expect(caveats(s.latest)[0]).toContain("随机落子");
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
});

it("escapes both quote styles", () => {
  expect(esc(`<a b='"'>&`)).toBe("&lt;a b=&#39;&quot;&#39;&gt;&amp;");
});
