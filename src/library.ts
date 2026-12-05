// 棋谱库：天元对其他引擎的对局（公开天梯，以及早先评测留下的样局），和历代权重之间的样局。
import type { GameLibrary, LibraryGame } from "./domain";
import { IDLE_OPPONENT } from "./strength";
import type { Env } from "./types";

export const LIBRARY_PAGE = 24;
/** 在棋盘上分出胜负的：将死和困毙。不含认输、长将长捉这类判负 */
const ON_BOARD = "('mate','stalemate')";
const SCORE: Record<string, number> = { win: 1, draw: 0.5, loss: 0 };

/** 每盘都从天元（历代内战从较新的权重）一侧记分；first 表示这一侧先手。 */
const ladderSide = (us: "first" | "second") => {
  const them = us === "first" ? "second" : "first";
  return `SELECT l.first||'|'||l.second||'|'||l.opening AS id, us.run_id, us.milestone, them.name AS opponent, them.search_limit,
      ${us === "first" ? "1 AS first, l.first_score" : "0 AS first, 1-l.first_score"} AS score, l.ending, l.opening, 'standard' AS rule,
      l.moves_json AS moves, l.played_at AS at
    FROM ladder_players us JOIN ladder_games l ON l.${us}=us.id JOIN ladder_players them ON them.id=l.${them}
      JOIN training_runs r ON r.id=us.run_id AND r.status<>'archived'
    WHERE us.game=?1 AND them.run_id IS NULL`;
};
const samples = (internal: boolean) => `SELECT g.value->>'$.game_id' AS id, e.run_id, e.milestone,
    CASE instr(g.value->>'$.opponent',' (') WHEN 0 THEN g.value->>'$.opponent' ELSE substr(g.value->>'$.opponent',1,instr(g.value->>'$.opponent',' (')-1) END AS opponent,
    CASE instr(g.value->>'$.opponent',' (') WHEN 0 THEN NULL ELSE replace(rtrim(substr(g.value->>'$.opponent',instr(g.value->>'$.opponent',' (')+2),')'),'=',' ') END AS search_limit,
    g.value->>'$.tengen_color'<>'white' AS first, CASE g.value->>'$.result' WHEN 'win' THEN 1 WHEN 'draw' THEN 0.5 ELSE 0 END AS score,
    COALESCE(g.value->>'$.ending','rules') AS ending, NULL AS opening, g.value->>'$.rule' AS rule, g.value->>'$.moves' AS moves, e.completed_at AS at
  FROM training_runs r JOIN eval_results e ON e.run_id=r.id JOIN json_each(e.sample_games_json) g
  WHERE r.game=?1 AND r.status<>'archived' AND e.status='completed' AND g.value->>'$.result' IN ('win','draw','loss')
    AND g.value->>'$.opponent'<>'${IDLE_OPPONENT}' AND g.value->>'$.opponent' ${internal ? "" : "NOT "}LIKE 'Checkpoint r%'`;
const SOURCE: Record<string, string> = {
  rivals: [ladderSide("first"), ladderSide("second"), samples(false)].join("\nUNION ALL\n"),
  checkpoints: samples(true),
};

/** 对 rivals + ending=all，对手总胜平负从完整汇总表 ladder_pairs + 早先评测样局统计，不受热表归档裁剪影响。 */
const RIVALS_ALL_TALLY = `SELECT opponent, SUM(wins) AS wins, SUM(draws) AS draws, SUM(losses) AS losses FROM (
  SELECT them.name AS opponent, p.wins AS wins, p.draws AS draws, p.losses AS losses
    FROM ladder_players us JOIN ladder_pairs p ON p.game=us.game AND p.first=us.id
      JOIN ladder_players them ON them.id=p.second
      JOIN training_runs r ON r.id=us.run_id AND r.status<>'archived'
    WHERE us.game=?1 AND them.run_id IS NULL
  UNION ALL
  SELECT them.name AS opponent, p.losses AS wins, p.draws AS draws, p.wins AS losses
    FROM ladder_players us JOIN ladder_pairs p ON p.game=us.game AND p.second=us.id
      JOIN ladder_players them ON them.id=p.first
      JOIN training_runs r ON r.id=us.run_id AND r.status<>'archived'
    WHERE us.game=?1 AND them.run_id IS NULL
  UNION ALL
  SELECT opponent, score=1 AS wins, score=0.5 AS draws, score=0 AS losses FROM (${samples(false)})
) GROUP BY opponent ORDER BY SUM(wins+draws+losses) DESC, opponent`;

/** 条件都在路径里：公开接口的缓存不看查询参数。 */
export async function getLibrary(env: Env, p: { game: string; kind: string; result: string; ending: string; opponent: string; page: string }): Promise<GameLibrary | null> {
  const all = SOURCE[p.kind];
  const page = Number(p.page);
  if (!all || !["all", "board"].includes(p.ending) || (p.result !== "all" && !(p.result in SCORE)) || !Number.isInteger(page) || page < 1 || page > 1000) return null;
  const source = p.ending === "board" ? `SELECT * FROM (${all}) WHERE ending IN ${ON_BOARD}` : all;
  const tallySql = p.kind === "rivals" && p.ending === "all"
    ? RIVALS_ALL_TALLY
    : `SELECT opponent, SUM(score=1) AS wins, SUM(score=0.5) AS draws, SUM(score=0) AS losses
      FROM (${source}) GROUP BY opponent ORDER BY COUNT(*) DESC, opponent`;
  const [tally, games, available] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(tallySql).bind(p.game),
    env.DB.prepare(`SELECT g.*, r.arm FROM (${source}) g LEFT JOIN training_runs r ON r.id=g.run_id
      WHERE (?2 IS NULL OR g.score=?2) AND (?3='all' OR g.opponent=?3) ORDER BY g.at DESC, g.id LIMIT ${LIBRARY_PAGE} OFFSET ?4`)
      .bind(p.game, SCORE[p.result] ?? null, p.opponent, (page - 1) * LIBRARY_PAGE),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM (${source}) g
      WHERE (?2 IS NULL OR g.score=?2) AND (?3='all' OR g.opponent=?3)`)
      .bind(p.game, SCORE[p.result] ?? null, p.opponent),
  ]);
  return {
    page_size: LIBRARY_PAGE,
    available_games: Number(available.results[0]?.n ?? 0),
    tally: tally.results as unknown as GameLibrary["tally"],
    games: games.results.map((g) => ({ ...g, first: Boolean(g.first), moves: JSON.parse(String(g.moves)) })) as unknown as LibraryGame[],
  };
}
