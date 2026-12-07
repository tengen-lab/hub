// 公开天梯：可信评测机通过租约领单并上传对局，页面读取汇总战绩、热表棋谱与 R2 不可变按月归档。
import type { Identity } from "./auth";
import { auditStatement } from "./audit";
import { fit, sigmoid, type Obs } from "./bradley-terry";
import { LADDER_MIN_GAMES, type LadderConditions, type LadderGame, type LadderLeaseItem, type LadderPair, type LadderPlayer, type LadderSpan, type PublicLadder } from "./domain";
import { GAME_CATALOG } from "./games";
import { ladderErrors, preciseEnough, ratedPairs, sameFamily } from "./ladder-rating";
import { issueBlobDownloadUrl } from "./storage";
import type { Env } from "./types";
import { xiangqiEnding } from "./xiangqi";

const MAX_PLAYERS = 100;
const MAX_GAMES = 100;
const MAX_MOVES = 2000;
export const MAX_LADDER_OPENINGS = 124; // openings_lo (0..61) + openings_hi (62..123)，全程非负无符号位冲突
const DEFAULT_LEASE_TTL_SEC = 1800;
const MAX_LEASE_TTL_SEC = 14400;
const MAX_LEASE_COUNT = 16;
/** 按目前的分数，一方预期得分超过这个比例，这对选手交过手后就不再安排对局。 */
const LADDER_DECIDED_SCORE = 0.97;

const isGame = (game: unknown): game is string => GAME_CATALOG.some((g) => g.game_id === game);
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const ms = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const bad = (error: string) => Response.json({ error }, { status: 400 });

const hasOpeningBit = (lo: bigint, hi: bigint, opening: number) => {
  if (opening < 0 || opening >= MAX_LADDER_OPENINGS) return false;
  return opening < 62
    ? ((lo >> BigInt(opening)) & 1n) !== 0n
    : ((hi >> BigInt(opening - 62)) & 1n) !== 0n;
};

/** 只收节点密钥，停用中的账号不行。 */
export const canRunLadder = ({ keyId, profile, allowedRoles }: Identity) =>
  Boolean(keyId) && !profile.verification_reason && allowedRoles.includes("evaluator");

export interface ActiveLadderNode {
  node_id: string;
  user_id: string;
  game: string;
  active_games: number;
  dedicated_games: number;
  last_leased_at: string;
}

const ladderPresenceKey = (userId: string, nodeId: string) => `${userId}\0${nodeId}`;

/** 当前持有未过期公开天梯租约的节点摘要，走 ladder_leases_expires 索引，只读不碰 worker_nodes。 */
export async function activeLadderNodes(
  db: D1Database,
  nowIso = new Date().toISOString(),
): Promise<Map<string, ActiveLadderNode>> {
  const { results } = await db.prepare(
    `SELECT node_id, user_id, MAX(game) AS game, MAX(leased_at) AS last_leased_at, COUNT(*) AS active_games,
            SUM(CASE WHEN idle_fill = 0 THEN 1 ELSE 0 END) AS dedicated_games
     FROM ladder_leases
     WHERE expires_at > ?1
     GROUP BY user_id, node_id`,
  ).bind(nowIso).all<ActiveLadderNode>();
  return new Map(
    (results ?? []).map((r) => [
      ladderPresenceKey(r.user_id, r.node_id),
      { ...r, active_games: Number(r.active_games ?? 0), dedicated_games: Number(r.dedicated_games ?? 0) },
    ]),
  );
}

/** 仅用于展示层合并公开天梯在线状态；不影响调度器读取的 worker_nodes 表。 */
export function applyLadderPresence<
  T extends {
    id: string;
    user_id?: string;
    status: string;
    current_role: string | null;
    current_run_id?: string | null;
    wait_reason?: string | null;
    last_seen_at: string;
  },
>(node: T, ladderByKey: Map<string, ActiveLadderNode>, userId = node.user_id ?? ""): T & {
  ladder_game: string | null;
  ladder_active_games: number;
} {
  const ladder = userId ? ladderByKey.get(ladderPresenceKey(userId, node.id)) : undefined;
  if (!ladder || node.status === "quarantined") {
    return { ...node, ladder_game: null, ladder_active_games: 0 };
  }
  const last_seen_at = ladder.last_leased_at > String(node.last_seen_at ?? "")
    ? ladder.last_leased_at
    : node.last_seen_at;
  if (node.status === "online") {
    return {
      ...node,
      last_seen_at,
      ladder_game: ladder.game,
      ladder_active_games: ladder.active_games,
    };
  }
  return {
    ...node,
    status: "online",
    current_role: "evaluator",
    ...(Object.prototype.hasOwnProperty.call(node, "current_run_id") ? { current_run_id: null } : {}),
    ...(Object.prototype.hasOwnProperty.call(node, "wait_reason") ? { wait_reason: null } : {}),
    last_seen_at,
    ladder_game: ladder.game,
    ladder_active_games: ladder.active_games,
  };
}

const presenceRank = (status: string) => (status === "online" ? 0 : status === "idle" ? 1 : 2);

export function compareNodePresence(
  a: { status: string; last_seen_at: string },
  b: { status: string; last_seen_at: string },
): number {
  const rankDiff = presenceRank(a.status) - presenceRank(b.status);
  if (rankDiff !== 0) return rankDiff;
  return String(b.last_seen_at ?? "").localeCompare(String(a.last_seen_at ?? ""));
}

export async function getPublicLadder(env: Env, game: string): Promise<PublicLadder | null> {
  const [pool, players, pairs] = await Promise.all([
    env.DB.prepare("SELECT conditions_json, updated_at FROM ladder_pools WHERE game=?").bind(game)
      .first<{ conditions_json: string; updated_at: string }>(),
    // 归档的训练线退出天梯，棋谱仍留在库里/R2 归档中。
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

/** 两名选手之间的热表棋谱，含双方互换先后手（历史全量棋谱见 R2 月度归档）。 */
export async function getLadderGames(env: Env, a: string, b: string): Promise<LadderGame[]> {
  const { results } = await env.DB.prepare(
    `SELECT first, second, opening, first_score, ending, moves_json, first_ms, second_ms, played_at FROM ladder_games
     WHERE (first=?1 AND second=?2) OR (first=?2 AND second=?1) ORDER BY opening, first LIMIT 400`,
  ).bind(a, b).all<Omit<LadderGame, "moves"> & { moves_json: string }>();
  return results.map(({ moves_json, ...g }) => ({ ...g, moves: JSON.parse(moves_json) }));
}

/** 天梯上的一代最多占这么久。某一档一直没人下，或分数已在榜首、榜尾、误差缩不下去时，到时也换下一代。 */
const LADDER_HOLD_MS = 12 * 3600_000;

/**
 * 天元每一代在公开天梯上下哪几档（每步评估次数），存在 ladder_tiers 表里，由管理接口追加，最新一行生效。改档位立即生效：
 * 改之前进榜、还没定级的那一代马上让位（分数保留），最近评测完的一代按新档位进榜。天梯机照 hub 给每一代的档位下，
 * 不在其中的档不派对局、不算进定级。
 */
type TierRule = { since: string; evals: number[] };

async function readTierRules(db: D1Database, game: string): Promise<TierRule[]> {
  const { results } = await db.prepare("SELECT since, evals_json FROM ladder_tiers WHERE game=?1 ORDER BY since").bind(game)
    .all<{ since: string; evals_json: string }>();
  return results.map((r) => ({ since: r.since, evals: JSON.parse(r.evals_json) as number[] }));
}

const MAX_TIERS = 8;
const MAX_TIER_EVALS = 100_000;

export async function getLadderTiers(env: Env, game: string) {
  const { results } = await env.DB.prepare("SELECT since, evals_json, created_by FROM ladder_tiers WHERE game=?1 ORDER BY since").bind(game)
    .all<{ since: string; evals_json: string; created_by: string | null }>();
  const history = results.map((r) => ({ since: r.since, evals: JSON.parse(r.evals_json) as number[], created_by: r.created_by }));
  return { game, current: history.at(-1)?.evals ?? null, history };
}

/** 设置天元下哪几档，立即生效。 */
export async function setLadderTiers(env: Env, admin: Identity, game: string, body: unknown, now = Date.now()) {
  const evals = (body as { evals?: unknown } | null)?.evals;
  if (!Array.isArray(evals) || evals.length < 1 || evals.length > MAX_TIERS ||
    !evals.every((e) => Number.isSafeInteger(e) && (e as number) >= 1 && (e as number) <= MAX_TIER_EVALS) || new Set(evals).size !== evals.length) {
    return Response.json({ error: `evals must be 1–${MAX_TIERS} distinct integers between 1 and ${MAX_TIER_EVALS}` }, { status: 400 });
  }
  const sorted = [...(evals as number[])].sort((a, b) => a - b);
  const since = new Date(now).toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO ladder_tiers (game, since, evals_json, created_by) VALUES (?1, ?2, ?3, ?4)").bind(game, since, JSON.stringify(sorted), admin.id),
    auditStatement(env.DB, admin, "admin.ladder.tiers", "ladder", game, { evals: sorted, since }),
  ]);
  return Response.json(await getLadderTiers(env, game));
}

/** `evals 129` 这种计算量里的评估次数；其他写法返回 null。 */
export function limitEvals(limit: string): number | null {
  const m = /^evals (\d+)$/.exec(limit);
  return m ? Number(m[1]) : null;
}

type RatingPool = { players: Pick<LadderPlayer, "id" | "run_id" | "milestone" | "search_limit">[]; pairs: Pick<LadderPair, "first" | "second" | "wins" | "draws" | "losses">[] };

type LadderCheckpointRow = { run_id: string; title: string; arm: string; seed: number; milestone: number; completed_at: string; checkpoint_key: string; sha256: string };

/**
 * 每条在练的线给天梯机一份权重：已经上榜的最新一代还有哪一档没定级（不到 LADDER_MIN_GAMES 盘，
 * 或误差没缩到目标，见 preciseEnough），就继续给它；都定级了，或文件已失效，或上榜超过 LADDER_HOLD_MS，
 * 才换成最近一个评测完成、文件还在的权重。误差和网页用同一种算法，pool 是调用方已读出的选手和战绩。
 * 里程碑每 16 轮评测一次，来一个换一个的话每一代都定不了级。archived 是已归档、不再安排对局的线。
 */
export async function ladderCheckpoints(env: Env, origin: string, game: string, now = Date.now(), pool?: RatingPool) {
  const columns = `r.id AS run_id, COALESCE(NULLIF(substr(trim(r.title),1,80),''),r.arm) AS title, r.arm, r.seed,
    e.milestone, e.completed_at, e.checkpoint_key, e.checkpoint_sha256 AS sha256`;
  const usable = `SELECT x.id FROM eval_results x JOIN uploads u ON u.id=x.checkpoint_key
    WHERE x.run_id=r.id AND x.status='completed' AND u.status='committed' AND u.deleting=0 AND u.invalidated=0`;
  const db = env.DB;
  const [archived, newest, onLadder] = await db.batch([
    db.prepare("SELECT id FROM training_runs WHERE game=?1 AND status='archived'").bind(game),
    db.prepare(`SELECT ${columns} FROM training_runs r JOIN eval_results e ON e.id=(${usable} ORDER BY x.milestone DESC LIMIT 1)
      WHERE r.game=?1 AND r.status='active'`).bind(game),
    // 每条线已上榜的最高一代，和它最早一档的上榜时间。
    db.prepare(`WITH top AS (
        SELECT run_id, MAX(milestone) AS milestone FROM ladder_players
        WHERE game=?1 AND run_id IS NOT NULL AND milestone IS NOT NULL GROUP BY run_id)
      SELECT ${columns},
        (SELECT MIN(p.created_at) FROM ladder_players p WHERE p.game=?1 AND p.run_id=t.run_id AND p.milestone=t.milestone) AS entered_at
      FROM top t
      JOIN training_runs r ON r.id=t.run_id AND r.game=?1 AND r.status='active'
      JOIN eval_results e ON e.id=(${usable} AND x.milestone=t.milestone ORDER BY x.id DESC LIMIT 1)`).bind(game),
  ]);
  const held = new Map((onLadder.results as (LadderCheckpointRow & { entered_at: string })[]).map((h) => [h.run_id, h]));
  let errors: ReturnType<typeof ladderErrors> | undefined;
  let games: Map<string, number> | undefined;
  const offers: (LadderCheckpointRow & { evals?: number[] })[] = [];
  // 每一代下哪几档按现在的设置（ladder_tiers 最新一行），改设置立即生效：设置之前进榜、还没定级的那一代马上让位，
  // 已下的盘和分数保留、不再加盘，换上最近评测完的一代。没设过时沿用这一代已有的档位，新一代不带档位（天梯机用自己的参数）。
  const rules = await readTierRules(db, game);
  const current = rules.at(-1) ?? null;
  const generationEvals = async (row: LadderCheckpointRow, enteredAt: string | null) => {
    if (current) return [...current.evals];
    if (enteredAt === null) return null;
    pool ??= await readRatingPool(db, game);
    const own = pool.players.filter((p) => p.run_id === row.run_id && p.milestone === row.milestone).map((p) => limitEvals(p.search_limit));
    return own.length && own.every((e) => e !== null) ? [...new Set(own as number[])].sort((a, b) => a - b) : null;
  };
  const offer = async (row: LadderCheckpointRow, enteredAt: string | null) => {
    const evals = await generationEvals(row, enteredAt);
    offers.push(evals ? { ...row, evals } : row);
  };
  for (const latest of newest.results as LadderCheckpointRow[]) {
    const h = held.get(latest.run_id);
    const stale = h !== undefined && current !== null && Date.parse(h.entered_at) < Date.parse(current.since);
    if (!h || h.milestone >= latest.milestone || stale || !(now - Date.parse(h.entered_at) < LADDER_HOLD_MS)) {
      await offer(latest, h && h.milestone === latest.milestone ? h.entered_at : null);
      continue;
    }
    pool ??= await readRatingPool(db, game);
    if (!games) {
      games = new Map();
      // 天元权重之间的对局不算分，也不算进定级要的盘数。
      for (const p of ratedPairs(pool.players, pool.pairs)) for (const id of [p.first, p.second]) games.set(id, (games.get(id) ?? 0) + p.wins + p.draws + p.losses);
    }
    // 设过档位时只看这些档：它们都得有人下过、都定级了才换代；其他档（没升级的天梯机按旧参数登记的）不算。
    const fixed = current ? current.evals : null;
    const tiers = pool.players.filter((p) => p.run_id === h.run_id && p.milestone === h.milestone &&
      (!fixed || fixed.includes(limitEvals(p.search_limit) ?? -1)));
    const counted = tiers.length > 0 && tiers.length >= (fixed?.length ?? 0) && tiers.every((p) => (games!.get(p.id) ?? 0) >= LADDER_MIN_GAMES);
    errors ??= counted ? ladderErrors(pool.players, pool.pairs) : undefined;
    const rated = counted && tiers.every((p) => preciseEnough(errors!.get(p.id)));
    const { entered_at: enteredAt, ...row } = h;
    if (rated) await offer(latest, null);
    else await offer(row, enteredAt);
  }
  return {
    archived: (archived.results as { id: string }[]).map((r) => r.id),
    checkpoints: await Promise.all(offers.map(async ({ checkpoint_key, ...c }) => ({
      ...c, download: await issueBlobDownloadUrl(env, origin, checkpoint_key),
    }))),
  };
}

async function readRatingPool(db: D1Database, game: string): Promise<RatingPool> {
  const [players, pairs] = await db.batch([
    db.prepare(`SELECT id, run_id, milestone, search_limit FROM ladder_players
      WHERE game=?1 AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM training_runs WHERE status='archived'))`).bind(game),
    db.prepare("SELECT first, second, wins, draws, losses FROM ladder_pairs WHERE game=?1").bind(game),
  ]);
  return { players: players.results as RatingPool["players"], pairs: pairs.results as RatingPool["pairs"] };
}

function validatePlayer(p: unknown): p is LadderPlayer {
  if (!object(p)) return false;
  return (
    text(p.id, 120) &&
    text(p.engine, 80) &&
    text(p.name, 80) &&
    text(p.version, 80) &&
    text(p.search_limit, 40) &&
    (p.run_id == null || text(p.run_id, 80)) &&
    (p.milestone == null || count(p.milestone)) &&
    object(p.details) &&
    JSON.stringify(p.details).length <= 2000
  );
}

const playerIdentity = (game: string, p: Record<string, unknown>) =>
  JSON.stringify([game, p.engine, p.version, p.search_limit, p.run_id ?? null, p.milestone ?? null]);

/**
 * 重复上传同一盘不会重复计数（含已归档进 R2 并从热表清理的历史盘，原子条件写入杜绝并发双计）。
 * 默认对热表内同槽位不同棋谱返回 409 game_changed；分布式多节点可传 ignore_conflicts=true 按先到先得跳过。
 */
export async function saveLadderResults(env: Env, body: Record<string, unknown>): Promise<Response> {
  const { game, conditions, players, games, ignore_conflicts = false } = body as {
    game: unknown;
    conditions: LadderConditions;
    players: LadderPlayer[];
    games: LadderGame[];
    ignore_conflicts?: unknown;
  };
  if (!isGame(game)) return bad("unknown_game");
  if (typeof ignore_conflicts !== "boolean") return bad("invalid_ignore_conflicts");
  if (!object(conditions) || !text(conditions.cpu, 80) || !(conditions.gpu === null || text(conditions.gpu, 80)) ||
      ![conditions.threads, conditions.hash_mb, conditions.openings].every(count) ||
      conditions.openings > MAX_LADDER_OPENINGS) return bad("invalid_conditions");
  const { cpu, gpu, threads, hash_mb, openings } = conditions;
  const savedConditions: LadderConditions = { cpu, gpu, threads, hash_mb, openings };
  if (typeof conditions.precision === "string" && conditions.precision.length > 0 && conditions.precision.length <= 20) {
    savedConditions.precision = conditions.precision;
  }
  if (typeof conditions.symmetry_cache === "boolean") {
    savedConditions.symmetry_cache = conditions.symmetry_cache;
  }

  const actions = GAME_CATALOG.find((g) => g.game_id === game)!.n_actions;
  if (!Array.isArray(players) || players.length > MAX_PLAYERS || !Array.isArray(games) || games.length > MAX_GAMES) return bad("too_many_items");
  for (const p of players) {
    if (!validatePlayer(p)) return bad("invalid_player");
  }
  const normalizedGames: LadderGame[] = [];
  for (const g of games) {
    if (!object(g) || !text(g.first, 120) || !text(g.second, 120) || g.first === g.second || !count(g.opening) ||
        ![0, 0.5, 1].includes(g.first_score) || !text(g.ending, 40) || !Array.isArray(g.moves) || !g.moves.length || g.moves.length > MAX_MOVES || !g.moves.every((m) => count(m) && m < actions) || g.opening >= openings ||
        !ms(g.first_ms) || !ms(g.second_ms) || !text(g.played_at, 40)) return bad("invalid_game");
    const parsedMs = Date.parse(g.played_at);
    if (Number.isNaN(parsedMs)) return bad("invalid_game");
    // 统一归一化为标准 UTC ISO-8601，保证索引范围扫描和月份截取永远一致。
    normalizedGames.push({ ...g, played_at: new Date(parsedMs).toISOString() });
  }
  const db = env.DB;
  const key = (g: Pick<LadderGame, "first" | "second" | "opening">) => JSON.stringify([g.first, g.second, g.opening]);
  const pairKey = (first: string, second: string) => JSON.stringify([first, second]);
  if (new Set(normalizedGames.map(key)).size !== normalizedGames.length) return bad("duplicate_game");

  const uniquePairs = [...new Map(normalizedGames.map((g) => [pairKey(g.first, g.second), [g.first, g.second]])).values()];
  const [known, stored, pairMasks] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT id, game, engine, version, search_limit, run_id, milestone FROM ladder_players
      WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...players.map((p) => p.id), ...normalizedGames.flatMap((g) => [g.first, g.second])])),
    db.prepare(`SELECT l.first, l.second, l.opening, l.first_score, l.moves_json FROM json_each(?) j
      JOIN ladder_games l ON l.first=j.value->>0 AND l.second=j.value->>1 AND l.opening=j.value->>2`).bind(JSON.stringify(normalizedGames.map((g) => [g.first, g.second, g.opening]))),
    db.prepare(`SELECT p.first, p.second, CAST(p.openings_lo AS TEXT) AS openings_lo, CAST(p.openings_hi AS TEXT) AS openings_hi
      FROM json_each(?2) j
      JOIN ladder_pairs p ON p.game=?1 AND p.first=j.value->>0 AND p.second=j.value->>1`).bind(game, JSON.stringify(uniquePairs)),
  ]);
  // 编号一旦用过，它代表的引擎、版本和计算量就不能变，否则旧战绩会记到新选手头上。
  const old = new Map(known.results.map((p) => [p.id, p]));
  if (known.results.some((p) => p.game !== game) || players.some((p) => old.has(p.id) && playerIdentity(game, old.get(p.id)!) !== playerIdentity(game, { ...p })))
    return Response.json({ error: "player_changed" }, { status: 409 });
  const ids = new Set([...old.keys(), ...players.map((p) => p.id)]);
  if (normalizedGames.some((g) => !ids.has(g.first) || !ids.has(g.second))) return bad("unknown_player");

  const saved = new Map(stored.results.map((g) => [key(g as never), g]));
  const masks = new Map<string, { lo: bigint; hi: bigint }>(
    pairMasks.results.map((r) => [
      pairKey(String(r.first), String(r.second)),
      { lo: BigInt(String(r.openings_lo ?? "0")), hi: BigInt(String(r.openings_hi ?? "0")) },
    ]),
  );
  if (
    !ignore_conflicts &&
    normalizedGames.some(
      (g) => saved.has(key(g)) && (saved.get(key(g))!.moves_json !== JSON.stringify(g.moves) || saved.get(key(g))!.first_score !== g.first_score),
    )
  ) {
    return Response.json({ error: "game_changed" }, { status: 409 });
  }

  const candidates = normalizedGames.filter((g) => {
    if (saved.has(key(g))) return false;
    const m = masks.get(pairKey(g.first, g.second));
    return !m || !hasOpeningBit(m.lo, m.hi, g.opening);
  });

  const now = new Date().toISOString();
  const insertOffset = players.length;
  const results = await db.batch([
    ...players.map((p) => db.prepare(
      `INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET name=excluded.name, details_json=excluded.details_json`,
    ).bind(p.id, game, p.engine, p.name, p.version, p.search_limit, p.run_id ?? null, p.milestone ?? null, JSON.stringify(p.details), now)),
    // 原子守卫：即使两份并发请求同时读到未完成（或期间已归档裁剪），只有先执行的写入会生效并触发 ladder_pairs 累加。
    ...candidates.map((g) => db.prepare(
      `INSERT INTO ladder_games (first, second, opening, first_score, ending, moves_json, first_ms, second_ms, played_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
       WHERE NOT EXISTS (
         SELECT 1 FROM ladder_games WHERE first = ?1 AND second = ?2 AND opening = ?3
       ) AND NOT EXISTS (
         SELECT 1 FROM ladder_pairs p
         WHERE p.game = ?10 AND p.first = ?1 AND p.second = ?2
           AND ((?3 < 62 AND (p.openings_lo & (1 << ?3)) <> 0)
             OR (?3 >= 62 AND (p.openings_hi & (1 << (?3 - 62))) <> 0))
       )`,
    ).bind(
      g.first,
      g.second,
      g.opening,
      g.first_score,
      g.ending === "rules" && game === "xiangqi" ? xiangqiEnding(g.moves, g.first_score) : g.ending,
      JSON.stringify(g.moves),
      g.first_ms,
      g.second_ms,
      g.played_at,
      game,
    )),
    ...normalizedGames.map((g) => db.prepare(
      "DELETE FROM ladder_leases WHERE game = ?1 AND first = ?2 AND second = ?3 AND opening = ?4",
    ).bind(game, g.first, g.second, g.opening)),
    db.prepare(`INSERT INTO ladder_pools (game, conditions_json, updated_at) VALUES (?,?,?)
      ON CONFLICT (game) DO UPDATE SET conditions_json=excluded.conditions_json, updated_at=excluded.updated_at`)
      .bind(game, JSON.stringify(savedConditions), now),
  ]);

  let added = 0;
  for (let i = 0; i < candidates.length; i++) {
    // 写入成功时会连带触发 ladder_game_added 触发器（meta.changes >= 2），按单局是否写入记 1。
    if ((results[insertOffset + i].meta.changes ?? 0) > 0) added += 1;
  }
  return Response.json({ ok: true, added });
}

/** 清理已过期的公开天梯租约，走 ladder_leases_expires 索引。按 RETURNING 计数：meta.changes 还含 ladder_activity_end 触发器的写入。 */
export async function sweepExpiredLadderLeases(db: D1Database, now = Date.now()): Promise<number> {
  const { results } = await db.prepare("DELETE FROM ladder_leases WHERE expires_at <= ?1 RETURNING id")
    .bind(new Date(now).toISOString())
    .all();
  return results.length;
}

/** 机器泳道只画最近半小时；结束超过一小时的天梯时段由每小时的定时任务删掉。 */
export const LADDER_ACTIVITY_KEEP_MS = 60 * 60_000;

export async function pruneLadderActivity(db: D1Database, now = Date.now()): Promise<number> {
  const res = await db.prepare("DELETE FROM ladder_activity WHERE ended_at < ?1")
    .bind(new Date(now - LADDER_ACTIVITY_KEEP_MS).toISOString())
    .run();
  return res.meta.changes ?? 0;
}

/**
 * 最近半小时各台机器下天梯的时段（ladder_activity，触发器维护，只留最近一小时，几十行）。
 * 不按训练线筛：按线找机器要扫 task_leases，比这张小表贵得多；网页只画在已有泳道的机器上。
 *
 * 一段的结束时间只在删租约时写入，过期租约要等清理才删。所以“实际结束时间”在这里统一定义一次，
 * 窗口筛选和返回值都用它：库里记了结束就用记的；没记、但节点主人手上已没有未过期的租约，就是最后一份租约到期的时刻；
 * 否则还在下（null）。盘数只数节点主人自己未过期的租约。
 */
export async function ladderSpans(db: D1Database, since: string, nowIso: string): Promise<LadderSpan[]> {
  const { results } = await db.prepare(
    `WITH held AS (
       SELECT a.node_id, a.started_at, a.ended_at AS recorded,
              (SELECT COUNT(*) FROM ladder_leases l WHERE l.node_id = a.node_id AND l.user_id = n.user_id AND l.expires_at > ?2) AS live,
              (SELECT MAX(l.expires_at) FROM ladder_leases l WHERE l.node_id = a.node_id AND l.user_id = n.user_id) AS last_expiry
       FROM ladder_activity a JOIN worker_nodes n ON n.id = a.node_id
     ), spans AS (
       SELECT node_id, started_at, live,
              CASE WHEN recorded IS NOT NULL THEN recorded WHEN live > 0 THEN NULL ELSE last_expiry END AS ended_at
       FROM held
     )
     SELECT node_id, started_at, ended_at, CASE WHEN ended_at IS NULL THEN live ELSE 0 END AS games
     FROM spans
     WHERE ended_at IS NULL OR ended_at > ?1
     ORDER BY node_id, started_at`,
  ).bind(since, nowIso).all<LadderSpan>();
  return results.map((s) => ({ ...s, games: Number(s.games ?? 0) }));
}

/** 续租仍有效且归属当前节点的公开天梯对局租约，防止长批次计算中途过期重发。 */
export async function renewLadderLeases(
  env: Env,
  identity: Identity,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<Response> {
  const { node_id, lease_ids, lease_ttl_sec = DEFAULT_LEASE_TTL_SEC } = body as {
    node_id: unknown;
    lease_ids: unknown;
    lease_ttl_sec?: unknown;
  };
  if (!text(node_id, 80)) return bad("invalid_node_id");
  if (!Array.isArray(lease_ids) || !lease_ids.length || lease_ids.length > MAX_LEASE_COUNT * 2 || !lease_ids.every((id) => text(id, 40))) {
    return bad("invalid_lease_ids");
  }
  if (!Number.isInteger(lease_ttl_sec) || (lease_ttl_sec as number) < 60 || (lease_ttl_sec as number) > MAX_LEASE_TTL_SEC) {
    return bad("invalid_lease_ttl");
  }
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + (lease_ttl_sec as number) * 1000).toISOString();
  const { results } = await env.DB.prepare(
    `UPDATE ladder_leases SET expires_at = CASE WHEN expires_at > ?1 THEN expires_at ELSE ?1 END
     WHERE node_id = ?2 AND user_id = ?3 AND expires_at > ?4
       AND id IN (SELECT value FROM json_each(?5))
     RETURNING id`,
  )
    .bind(expiresIso, node_id, identity.id, nowIso, JSON.stringify(lease_ids))
    .all<{ id: string }>();
  const renewedIds = results.map((r) => r.id);
  return Response.json({ ok: true, renewed: renewedIds.length, renewed_ids: renewedIds, expires_at: expiresIso });
}

/** 主动归还本节点尚未下完的公开天梯租约，让训练闲时补位结束或被抢占时其他对局机可立刻接盘。 */
export async function releaseLadderLeases(
  env: Env,
  identity: Identity,
  body: Record<string, unknown>,
): Promise<Response> {
  const { node_id, lease_ids } = body as { node_id: unknown; lease_ids?: unknown };
  if (!text(node_id, 80)) return bad("invalid_node_id");
  if (
    lease_ids !== undefined &&
    (!Array.isArray(lease_ids) || lease_ids.length === 0 || lease_ids.length > 64 || !lease_ids.every((id) => text(id, 40)))
  ) {
    return bad("invalid_lease_ids");
  }
  // 按 RETURNING 计数：meta.changes 还含 ladder_activity_end 触发器的写入。
  const { results } = lease_ids !== undefined
    ? await env.DB.prepare(
        `DELETE FROM ladder_leases
         WHERE node_id = ?1 AND user_id = ?2
           AND id IN (SELECT value FROM json_each(?3))
         RETURNING id`,
      ).bind(node_id, identity.id, JSON.stringify(lease_ids)).all()
    : await env.DB.prepare(
        `DELETE FROM ladder_leases WHERE node_id = ?1 AND user_id = ?2 RETURNING id`,
      ).bind(node_id, identity.id).all();
  return Response.json({ ok: true, released: results.length });
}

interface PairRowWithMask extends LadderPair {
  openings_lo: string;
  openings_hi: string;
}

interface ActiveLeaseRow {
  first: string;
  second: string;
  opening: number;
}

/** 分布式公开天梯发牌租约：基于 D1 的 124-bit 开局掩码与在途租约，多机并行不重复、换机无缝续跑。 */
export async function leaseLadderPairs(
  env: Env,
  origin: string,
  identity: Identity,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<Response> {
  const {
    game,
    node_id,
    count: reqCount = 4,
    max_openings = 50,
    players = [],
    available_engines,
    allow_networks = false,
    evals,
    lease_ttl_sec,
    idle_fill = false,
  } = body as {
    game: unknown;
    node_id: unknown;
    count?: unknown;
    max_openings?: unknown;
    players?: unknown;
    available_engines?: unknown;
    allow_networks?: unknown;
    evals?: unknown;
    lease_ttl_sec?: unknown;
    idle_fill?: unknown;
  };

  if (!isGame(game)) return bad("unknown_game");
  if (!text(node_id, 80)) return bad("invalid_node_id");
  if (!Number.isInteger(reqCount) || (reqCount as number) < 1 || (reqCount as number) > MAX_LEASE_COUNT) return bad("invalid_count");
  if (!Number.isInteger(max_openings) || (max_openings as number) < 1 || (max_openings as number) > MAX_LADDER_OPENINGS) return bad("invalid_max_openings");
  if (typeof allow_networks !== "boolean") return bad("invalid_allow_networks");
  if (typeof idle_fill !== "boolean") return bad("invalid_idle_fill");
  const resolvedTtl = lease_ttl_sec === undefined
    ? Math.min(MAX_LEASE_TTL_SEC, Math.max(DEFAULT_LEASE_TTL_SEC, (reqCount as number) * 600))
    : lease_ttl_sec;
  if (!Number.isInteger(resolvedTtl) || (resolvedTtl as number) < 60 || (resolvedTtl as number) > MAX_LEASE_TTL_SEC) return bad("invalid_lease_ttl");
  if (!Array.isArray(players) || players.length > MAX_PLAYERS) return bad("too_many_items");
  for (const p of players) {
    if (!validatePlayer(p)) return bad("invalid_player");
  }
  let engineAllow: Set<string> | null = null;
  if (available_engines !== undefined) {
    if (!Array.isArray(available_engines) || available_engines.length > MAX_PLAYERS || !available_engines.every((e) => text(e, 80))) {
      return bad("invalid_available_engines");
    }
    engineAllow = new Set(available_engines);
  }
  let evalAllow: Set<string> | null = null;
  if (evals !== undefined) {
    if (!Array.isArray(evals) || evals.length > 16 || !evals.every((n) => Number.isInteger(n) && (n as number) >= 1)) {
      return bad("invalid_evals");
    }
    evalAllow = new Set((evals as number[]).map((n) => `evals ${n}`));
  }

  const db = env.DB;
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + (resolvedTtl as number) * 1000).toISOString();

  // 可选：同步注册节点新带来的选手定义（同样校验编号不可变）。
  if (players.length > 0) {
    const known = await db.prepare(
      `SELECT id, game, engine, version, search_limit, run_id, milestone FROM ladder_players
       WHERE id IN (SELECT value FROM json_each(?))`,
    ).bind(JSON.stringify(players.map((p) => p.id))).all<Record<string, unknown>>();
    const old = new Map(known.results.map((p) => [p.id, p]));
    if (known.results.some((p) => p.game !== game) || players.some((p) => old.has(p.id) && playerIdentity(game, old.get(p.id)!) !== playerIdentity(game, { ...p }))) {
      return Response.json({ error: "player_changed" }, { status: 409 });
    }
    await db.batch(
      players.map((p) => db.prepare(
        `INSERT INTO ladder_players (id, game, engine, name, version, search_limit, run_id, milestone, details_json, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET name=excluded.name, details_json=excluded.details_json`,
      ).bind(p.id, game, p.engine, p.name, p.version, p.search_limit, p.run_id ?? null, p.milestone ?? null, JSON.stringify(p.details), nowIso)),
    );
  }

  await sweepExpiredLadderLeases(db, now);

  const [playersRes, pairsRes, activeLeasesRes, nodeRow] = await Promise.all([
    db.prepare(
      `SELECT id, engine, name, version, search_limit, run_id, milestone, details_json, created_at
       FROM ladder_players
       WHERE game = ?1 AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM training_runs WHERE status = 'archived'))
       ORDER BY id`,
    ).bind(game).all<Omit<LadderPlayer, "details"> & { details_json: string }>(),
    db.prepare(
      `SELECT first, second, wins, draws, losses, first_ms, second_ms,
              CAST(openings_lo AS TEXT) AS openings_lo, CAST(openings_hi AS TEXT) AS openings_hi
       FROM ladder_pairs WHERE game = ?1`,
    ).bind(game).all<PairRowWithMask>(),
    db.prepare(
      `SELECT first, second, opening FROM ladder_leases WHERE game = ?1 AND expires_at > ?2`,
    ).bind(game, nowIso).all<ActiveLeaseRow>(),
    db.prepare(
      `SELECT status, admin_roles_json FROM worker_nodes WHERE id = ?1`,
    ).bind(node_id).first<{ status: string; admin_roles_json: string | null }>(),
  ]);

  if (nodeRow?.status === "quarantined") {
    return Response.json({ game, leases: [], checkpoints: [], archived: [] });
  }
  if (idle_fill && nodeRow?.admin_roles_json !== null && nodeRow?.admin_roles_json !== undefined) {
    let adminRoles: unknown = null;
    try {
      adminRoles = JSON.parse(nodeRow.admin_roles_json);
    } catch {
      adminRoles = null;
    }
    if (Array.isArray(adminRoles) && !adminRoles.includes("evaluator")) {
      return Response.json({ game, leases: [], checkpoints: [], archived: [] });
    }
  }

  const allPlayers: LadderPlayer[] = playersRes.results.map(({ details_json, ...p }) => ({
    ...p,
    details: JSON.parse(details_json),
  }));
  const ckpts = await ladderCheckpoints(env, origin, game, now, { players: allPlayers, pairs: pairsRes.results });
  // 同一台机器（同一个节点编号）正在做里程碑评测、复核或分片抽检时，内部评测优先：先不派新对局，手上的下完即停，
  // 评测交回后再接着下。参赛权重照常返回，对局机据此同步缓存。
  const evaluating = await db.prepare(
    `SELECT 1 FROM task_leases WHERE node_id = ?1 AND status = 'leased' AND expires_at > ?2
       AND task_kind IN ('eval_milestone', 'verify_eval', 'verify_shards') LIMIT 1`,
  ).bind(node_id, nowIso).first();
  if (evaluating) return Response.json({ game, leases: [], checkpoints: ckpts.checkpoints, archived: ckpts.archived });
  // 只有当前可下载的最新已完成里程碑权重允许参赛，保证派发的神经网络租约一定有对应下载链接。
  const activeCkptKeys = new Set(ckpts.checkpoints.map((c) => `${c.run_id}:${c.milestone}`));
  // 每一代只派 hub 给它定下的档位；旧天梯机按自己参数登记的其他档不下棋。
  const ckptEvals = new Map(ckpts.checkpoints.map((c) => [`${c.run_id}:${c.milestone}`, c.evals ?? null]));
  const eligibleIds = new Set(
    allPlayers
      .filter((p) => {
        if (p.run_id === null) return engineAllow === null || engineAllow.has(p.engine);
        if (!allow_networks) return false;
        if (p.milestone == null || !activeCkptKeys.has(`${p.run_id}:${p.milestone}`)) return false;
        const fixed = ckptEvals.get(`${p.run_id}:${p.milestone}`);
        if (fixed && !fixed.includes(limitEvals(p.search_limit) ?? -1)) return false;
        return evalAllow === null || evalAllow.has(p.search_limit);
      })
      .map((p) => p.id),
  );

  // 天元权重之间不安排对局，已有的也不拿来估分，和网页、换代判断一致。
  const ours = sameFamily(allPlayers);
  const dirKey = (a: string, b: string) => JSON.stringify([a, b]);
  const uKey = (a: string, b: string) => JSON.stringify(a < b ? [a, b] : [b, a]);
  const maskMap = new Map<string, { lo: bigint; hi: bigint }>();
  // undirectedTotals.score 始终记字典序较小者 (a < b) 的总分。
  const undirectedTotals = new Map<string, { score: number; games: number }>();

  for (const row of pairsRes.results) {
    maskMap.set(dirKey(row.first, row.second), {
      lo: BigInt(row.openings_lo || "0"),
      hi: BigInt(row.openings_hi || "0"),
    });
    if (ours(row.first, row.second)) continue;
    const uk = uKey(row.first, row.second);
    const cur = undirectedTotals.get(uk) ?? { score: 0, games: 0 };
    const n = row.wins + row.draws + row.losses;
    const scoreFirst = row.wins + row.draws * 0.5;
    cur.score += row.first < row.second ? scoreFirst : n - scoreFirst;
    cur.games += n;
    undirectedTotals.set(uk, cur);
  }

  const leasedSet = new Set<string>(
    activeLeasesRes.results.map((l) => JSON.stringify([l.first, l.second, l.opening])),
  );
  const leasedCountByPair = new Map<string, number>();
  for (const l of activeLeasesRes.results) {
    if (ours(l.first, l.second)) continue;
    const uk = uKey(l.first, l.second);
    leasedCountByPair.set(uk, (leasedCountByPair.get(uk) ?? 0) + 1);
  }

  // 仅对最大连通分量拟合 Bradley-Terry，避免孤立子图导致 Cholesky 奇异。
  const playerIds = allPlayers.map((p) => p.id);
  const adj = new Map<string, string[]>(playerIds.map((id) => [id, []]));
  for (let i = 0; i < playerIds.length; i++) {
    for (let j = i + 1; j < playerIds.length; j++) {
      const uk = uKey(playerIds[i], playerIds[j]);
      if ((undirectedTotals.get(uk)?.games ?? 0) + (leasedCountByPair.get(uk) ?? 0) > 0) {
        adj.get(playerIds[i])!.push(playerIds[j]);
        adj.get(playerIds[j])!.push(playerIds[i]);
      }
    }
  }
  let mainComp: string[] = [];
  const visited = new Set<string>();
  for (const id of playerIds) {
    if (visited.has(id) || !adj.get(id)!.length) continue;
    const comp: string[] = [];
    const stack = [id];
    visited.add(id);
    while (stack.length) {
      const cur = stack.pop()!;
      comp.push(cur);
      for (const nxt of adj.get(cur)!) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          stack.push(nxt);
        }
      }
    }
    if (comp.length > mainComp.length) mainComp = comp;
  }
  mainComp.sort();
  const compIndex = new Map(mainComp.map((id, idx) => [id, idx]));
  const btObs: Obs[] = [];
  for (let i = 0; i < mainComp.length; i++) {
    for (let j = i + 1; j < mainComp.length; j++) {
      const u = mainComp[i];
      const v = mainComp[j];
      const uk = uKey(u, v);
      const played = undirectedTotals.get(uk);
      const pending = leasedCountByPair.get(uk) ?? 0;
      const games = (played?.games ?? 0) + pending;
      if (games > 0) {
        const scoreU = played ? (u < v ? played.score : played.games - played.score) : 0;
        btObs.push({ first: i, second: j, games, score: (scoreU + pending * 0.5) / games });
      }
    }
  }
  const bt = mainComp.length >= 2 && btObs.length > 0 ? fit(mainComp.length, mainComp.length, btObs, 0) : null;

  const findNextOpening = (a: string, b: string): { opening: number; sides: [string, string][] } | null => {
    const maskAB = maskMap.get(dirKey(a, b));
    const maskBA = maskMap.get(dirKey(b, a));
    for (let o = 0; o < (max_openings as number); o++) {
      const abDone = (maskAB ? hasOpeningBit(maskAB.lo, maskAB.hi, o) : false) || leasedSet.has(JSON.stringify([a, b, o]));
      const baDone = (maskBA ? hasOpeningBit(maskBA.lo, maskBA.hi, o) : false) || leasedSet.has(JSON.stringify([b, a, o]));
      if (!abDone || !baDone) {
        const sides: [string, string][] = [];
        if (!abDone) sides.push([a, b]);
        if (!baDone) sides.push([b, a]);
        return { opening: o, sides };
      }
    }
    return null;
  };

  // 一次性预计算各候选配对的初始 Fisher 信息增益，避免在循环内重复求方差。
  const eligibleList = playerIds.filter((id) => eligibleIds.has(id));
  const pool: { a: string; b: string; total: number; gain: number }[] = [];
  for (let i = 0; i < eligibleList.length; i++) {
    for (let j = i + 1; j < eligibleList.length; j++) {
      const a = eligibleList[i];
      const b = eligibleList[j];
      if (ours(a, b) || !findNextOpening(a, b)) continue;
      const uk = uKey(a, b);
      const total = (undirectedTotals.get(uk)?.games ?? 0) + (leasedCountByPair.get(uk) ?? 0);
      let gain = 1;
      if (bt && total > 0) {
        const ia = compIndex.get(a);
        const ib = compIndex.get(b);
        if (ia !== undefined && ib !== undefined) {
          const p = sigmoid(bt.scores[ia] - bt.scores[ib]);
          // 交过手、结果几乎没有悬念的一对不再下：每盘的信息量 p(1−p) 不到势均力敌时的八分之一，还很占对局机。
          if (Math.max(p, 1 - p) > LADDER_DECIDED_SCORE) continue;
          gain = p * (1 - p) * bt.variance(ia, ib);
        } else {
          // 非主分量内部配对不抢占主分量高信息增益；真正跨分量的配对 total=0，会先被 unmet 选中。
          gain = 0.01 / (total + 1);
        }
      }
      pool.push({ a, b, total, gain });
    }
  }

  const chosenLeases: LadderLeaseItem[] = [];
  const targetGroups = reqCount as number;
  let leasedGroups = 0;
  const maxAttempts = targetGroups * 8 + 16;

  for (let attempt = 0; attempt < maxAttempts && leasedGroups < targetGroups; attempt++) {
    let bestIdx = -1;
    let bestUnmet = false;
    let bestGain = -1;
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      const isUnmet = c.total === 0;
      if (bestIdx === -1 || (isUnmet && !bestUnmet) || (isUnmet === bestUnmet && c.gain > bestGain)) {
        bestIdx = i;
        bestUnmet = isUnmet;
        bestGain = c.gain;
      }
    }
    if (bestIdx === -1) break;
    const best = pool[bestIdx];
    const next = findNextOpening(best.a, best.b);
    if (!next) {
      pool.splice(bestIdx, 1);
      continue;
    }

    const batchInsert: { lease_id: string; first: string; second: string; opening: number }[] = [];
    for (const [first, second] of next.sides) {
      const leaseId = `ll_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
      batchInsert.push({ lease_id: leaseId, first, second, opening: next.opening });
      leasedSet.add(JSON.stringify([first, second, next.opening]));
    }

    // 原子抢锁 + 守卫：若读与写之间该盘已入库或已被它节点抢走，则跳过并继续顺延尝试下一候选。
    const results = await db.batch(
      batchInsert.map((item) =>
        db.prepare(
          `INSERT OR IGNORE INTO ladder_leases (id, game, first, second, opening, node_id, user_id, leased_at, expires_at, idle_fill)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
           WHERE NOT EXISTS (
             SELECT 1 FROM ladder_games WHERE first = ?3 AND second = ?4 AND opening = ?5
           ) AND NOT EXISTS (
             SELECT 1 FROM ladder_pairs p
             WHERE p.game = ?2 AND p.first = ?3 AND p.second = ?4
               AND ((?5 < 62 AND (p.openings_lo & (1 << ?5)) <> 0)
                 OR (?5 >= 62 AND (p.openings_hi & (1 << (?5 - 62))) <> 0))
           )`,
        ).bind(item.lease_id, game, item.first, item.second, item.opening, node_id, identity.id, nowIso, expiresIso, idle_fill ? 1 : 0),
      ),
    );

    let claimedCount = 0;
    results.forEach((r, idx) => {
      if ((r.meta.changes ?? 0) > 0) {
        claimedCount += 1;
        const item = batchInsert[idx];
        chosenLeases.push({
          lease_id: item.lease_id,
          first: item.first,
          second: item.second,
          opening: item.opening,
          expires_at: expiresIso,
        });
      }
    });

    const prevTotal = best.total;
    best.total += next.sides.length;
    if (prevTotal > 0) {
      best.gain *= prevTotal / best.total;
    } else if (bt) {
      // 从 unmet 变为已有在途对局后降为常规增益，让其他 unmet 配对先被覆盖。
      const ia = compIndex.get(best.a);
      const ib = compIndex.get(best.b);
      if (ia !== undefined && ib !== undefined) {
        const p = sigmoid(bt.scores[ia] - bt.scores[ib]);
        best.gain = p * (1 - p) * bt.variance(ia, ib);
      } else {
        best.gain = 0.01 / (best.total + 1);
      }
    }

    if (claimedCount > 0) {
      leasedGroups += 1;
    }
  }

  return Response.json({
    game,
    leases: chosenLeases,
    checkpoints: ckpts.checkpoints,
    archived: ckpts.archived,
  });
}
