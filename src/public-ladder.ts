// 公开天梯：可信评测机上传引擎之间的对局，页面读取汇总战绩和棋谱。
import type { Identity } from "./auth";
import type { LadderConditions, LadderGame, LadderPair, LadderPlayer, PublicLadder } from "./domain";
import { GAME_CATALOG } from "./games";
import { issueBlobDownloadUrl } from "./storage";
import type { Env } from "./types";
import { xiangqiEnding } from "./xiangqi";

const MAX_PLAYERS = 100;
const MAX_GAMES = 100;
const MAX_MOVES = 2000;

const isGame = (game: unknown): game is string => GAME_CATALOG.some((g) => g.game_id === game);
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const ms = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const bad = (error: string) => Response.json({ error }, { status: 400 });

/** 只收节点密钥，停用中的账号不行。 */
export const canRunLadder = ({ keyId, profile, allowedRoles }: Identity) =>
  Boolean(keyId) && !profile.verification_reason && allowedRoles.includes("evaluator");

export async function getPublicLadder(env: Env, game: string): Promise<PublicLadder | null> {
  const [pool, players, pairs] = await Promise.all([
    env.DB.prepare("SELECT conditions_json, updated_at FROM ladder_pools WHERE game=?").bind(game)
      .first<{ conditions_json: string; updated_at: string }>(),
    // 归档的训练线退出天梯，棋谱仍留在库里。
    env.DB.prepare(`SELECT id, engine, name, version, search_limit, run_id, milestone, details_json, created_at
      FROM ladder_players WHERE game=? AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM training_runs WHERE status='archived'))`).bind(game).all<Omit<LadderPlayer, "details"> & { details_json: string }>(),
    env.DB.prepare("SELECT first, second, wins, draws, losses, first_ms, second_ms FROM ladder_pairs WHERE game=?")
      .bind(game).all<LadderPair>(),
  ]);
  if (!pool) return null;
  return {
    game,
    conditions: JSON.parse(pool.conditions_json),
    updated_at: pool.updated_at,
    players: players.results.map(({ details_json, ...p }) => ({ ...p, details: JSON.parse(details_json) })),
    pairs: pairs.results,
  };
}

/** 两名选手之间的全部棋谱，含双方互换先后手。 */
export async function getLadderGames(env: Env, a: string, b: string): Promise<LadderGame[]> {
  const { results } = await env.DB.prepare(
    `SELECT first, second, opening, first_score, ending, moves_json, first_ms, second_ms, played_at FROM ladder_games
     WHERE (first=?1 AND second=?2) OR (first=?2 AND second=?1) ORDER BY opening, first LIMIT 400`,
  ).bind(a, b).all<Omit<LadderGame, "moves"> & { moves_json: string }>();
  return results.map(({ moves_json, ...g }) => ({ ...g, moves: JSON.parse(moves_json) }));
}

/** 每条在练的线最近一个评测完成、文件还在的权重，供天梯机下载参赛；archived 是已归档、不再安排对局的线。 */
export async function ladderCheckpoints(env: Env, origin: string, game: string) {
  const archived = await env.DB.prepare("SELECT id FROM training_runs WHERE game=? AND status='archived'").bind(game).all<{ id: string }>();
  const { results } = await env.DB.prepare(
    `SELECT r.id AS run_id, COALESCE(NULLIF(substr(trim(r.title),1,80),''),r.arm) AS title, r.arm, r.seed, e.milestone, e.completed_at, e.checkpoint_key, e.checkpoint_sha256 AS sha256
     FROM training_runs r JOIN eval_results e ON e.id=(
       SELECT x.id FROM eval_results x JOIN uploads u ON u.id=x.checkpoint_key
       WHERE x.run_id=r.id AND x.status='completed' AND u.status='committed' AND u.deleting=0 AND u.invalidated=0
       ORDER BY x.milestone DESC LIMIT 1)
     WHERE r.game=? AND r.status='active'`,
  ).bind(game).all<{ run_id: string; title: string; arm: string; seed: number; milestone: number; completed_at: string; checkpoint_key: string; sha256: string }>();
  return {
    archived: archived.results.map((r) => r.id),
    checkpoints: await Promise.all(results.map(async ({ checkpoint_key, ...c }) => ({
      ...c, download: await issueBlobDownloadUrl(env, origin, checkpoint_key),
    }))),
  };
}

/** 重复上传同一盘不会重复计数，天梯机断线后可以整批重传。任何一项不合格，整批都不写。 */
export async function saveLadderResults(env: Env, body: Record<string, unknown>): Promise<Response> {
  const { game, conditions, players, games } = body as {
    game: unknown; conditions: LadderConditions; players: LadderPlayer[]; games: LadderGame[];
  };
  if (!isGame(game)) return bad("unknown_game");
  if (!object(conditions) || !text(conditions.cpu, 80) || !(conditions.gpu === null || text(conditions.gpu, 80)) ||
      ![conditions.threads, conditions.hash_mb, conditions.openings].every(count)) return bad("invalid_conditions");
  const { cpu, gpu, threads, hash_mb, openings } = conditions;
  const actions = GAME_CATALOG.find((g) => g.game_id === game)!.n_actions;
  if (!Array.isArray(players) || players.length > MAX_PLAYERS || !Array.isArray(games) || games.length > MAX_GAMES) return bad("too_many_items");
  for (const p of players) {
    if (!object(p) || !text(p.id, 120) || !text(p.engine, 80) || !text(p.name, 80) || !text(p.version, 80) || !text(p.search_limit, 40) ||
        !(p.run_id == null || text(p.run_id, 80)) || !(p.milestone == null || count(p.milestone)) ||
        !object(p.details) || JSON.stringify(p.details).length > 2000) return bad("invalid_player");
  }
  for (const g of games) {
    if (!object(g) || !text(g.first, 120) || !text(g.second, 120) || g.first === g.second || !count(g.opening) ||
        ![0, 0.5, 1].includes(g.first_score) || !text(g.ending, 40) || !Array.isArray(g.moves) || !g.moves.length || g.moves.length > MAX_MOVES || !g.moves.every((m) => count(m) && m < actions) || g.opening >= openings ||
        !ms(g.first_ms) || !ms(g.second_ms) || !text(g.played_at, 40) || Number.isNaN(Date.parse(g.played_at))) return bad("invalid_game");
  }
  const db = env.DB;
  const key = (g: Pick<LadderGame, "first" | "second" | "opening">) => JSON.stringify([g.first, g.second, g.opening]);
  if (new Set(games.map(key)).size !== games.length) return bad("duplicate_game");
  const [known, stored] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT id, game, engine, version, search_limit, run_id, milestone FROM ladder_players
      WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...players.map((p) => p.id), ...games.flatMap((g) => [g.first, g.second])])),
    db.prepare(`SELECT l.first, l.second, l.opening, l.first_score, l.moves_json FROM json_each(?) j
      JOIN ladder_games l ON l.first=j.value->>0 AND l.second=j.value->>1 AND l.opening=j.value->>2`).bind(JSON.stringify(games.map((g) => [g.first, g.second, g.opening]))),
  ]);
  // 编号一旦用过，它代表的引擎、版本和计算量就不能变，否则旧战绩会记到新选手头上。
  const identity = (p: Record<string, unknown>) => JSON.stringify([game, p.engine, p.version, p.search_limit, p.run_id ?? null, p.milestone ?? null]);
  const old = new Map(known.results.map((p) => [p.id, p]));
  if (known.results.some((p) => p.game !== game) || players.some((p) => old.has(p.id) && identity(old.get(p.id)!) !== identity({ ...p })))
    return Response.json({ error: "player_changed" }, { status: 409 });
  const ids = new Set([...old.keys(), ...players.map((p) => p.id)]);
  if (games.some((g) => !ids.has(g.first) || !ids.has(g.second))) return bad("unknown_player");
  const saved = new Map(stored.results.map((g) => [key(g as never), g]));
  const fresh = games.filter((g) => !saved.has(key(g)));
  if (games.some((g) => saved.has(key(g)) && (saved.get(key(g))!.moves_json !== JSON.stringify(g.moves) || saved.get(key(g))!.first_score !== g.first_score)))
    return Response.json({ error: "game_changed" }, { status: 409 });

  const now = new Date().toISOString();
  await db.batch([
    ...players.map((p) => db.prepare(
      `INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET name=excluded.name, details_json=excluded.details_json`,
    ).bind(p.id, game, p.engine, p.name, p.version, p.search_limit, p.run_id ?? null, p.milestone ?? null, JSON.stringify(p.details), now)),
    ...fresh.map((g) => db.prepare(
      `INSERT INTO ladder_games (first, second, opening, first_score, ending, moves_json, first_ms, second_ms, played_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).bind(g.first, g.second, g.opening, g.first_score, g.ending === "rules" && game === "xiangqi" ? xiangqiEnding(g.moves, g.first_score) : g.ending, JSON.stringify(g.moves), g.first_ms, g.second_ms, g.played_at)),
    db.prepare(`INSERT INTO ladder_pools (game, conditions_json, updated_at) VALUES (?,?,?)
      ON CONFLICT (game) DO UPDATE SET conditions_json=excluded.conditions_json, updated_at=excluded.updated_at`)
      .bind(game, JSON.stringify({ cpu, gpu, threads, hash_mb, openings }), now),
  ]);
  return Response.json({ ok: true, added: fresh.length });
}
