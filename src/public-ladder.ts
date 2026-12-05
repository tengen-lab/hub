// 公开天梯：可信评测机通过租约领单并上传对局，页面读取汇总战绩、热表棋谱与 R2 月度归档。
import type { Identity } from "./auth";
import { fit, sigmoid, type Obs } from "./bradley-terry";
import type { LadderConditions, LadderGame, LadderLeaseItem, LadderPair, LadderPlayer, PublicLadder } from "./domain";
import { GAME_CATALOG } from "./games";
import { issueBlobDownloadUrl } from "./storage";
import type { Env } from "./types";
import { xiangqiEnding } from "./xiangqi";

const MAX_PLAYERS = 100;
const MAX_GAMES = 100;
const MAX_MOVES = 2000;
const ACTIVE_CHECKPOINTS_PER_RUN = 2;
const DEFAULT_LEASE_TTL_SEC = 1800;
const MAX_LEASE_COUNT = 16;

const isGame = (game: unknown): game is string => GAME_CATALOG.some((g) => g.game_id === game);
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const ms = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const bad = (error: string) => Response.json({ error }, { status: 400 });

const hasOpeningBit = (mask: bigint, opening: number) =>
  opening >= 0 && opening < 63 && ((mask >> BigInt(opening)) & 1n) !== 0n;

/** 只收节点密钥，停用中的账号不行。 */
export const canRunLadder = ({ keyId, profile, allowedRoles }: Identity) =>
  Boolean(keyId) && !profile.verification_reason && allowedRoles.includes("evaluator");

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

/** 重复上传同一盘不会重复计数（含已归档进 R2 并从热表清理的历史盘），天梯机断线后可以整批重传。任何一项不合格，整批都不写。 */
export async function saveLadderResults(env: Env, body: Record<string, unknown>): Promise<Response> {
  const { game, conditions, players, games } = body as {
    game: unknown; conditions: LadderConditions; players: LadderPlayer[]; games: LadderGame[];
  };
  if (!isGame(game)) return bad("unknown_game");
  if (!object(conditions) || !text(conditions.cpu, 80) || !(conditions.gpu === null || text(conditions.gpu, 80)) ||
      ![conditions.threads, conditions.hash_mb, conditions.openings].every(count)) return bad("invalid_conditions");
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
  for (const g of games) {
    if (!object(g) || !text(g.first, 120) || !text(g.second, 120) || g.first === g.second || !count(g.opening) ||
        ![0, 0.5, 1].includes(g.first_score) || !text(g.ending, 40) || !Array.isArray(g.moves) || !g.moves.length || g.moves.length > MAX_MOVES || !g.moves.every((m) => count(m) && m < actions) || g.opening >= openings ||
        !ms(g.first_ms) || !ms(g.second_ms) || !text(g.played_at, 40) || Number.isNaN(Date.parse(g.played_at))) return bad("invalid_game");
  }
  const db = env.DB;
  const key = (g: Pick<LadderGame, "first" | "second" | "opening">) => JSON.stringify([g.first, g.second, g.opening]);
  const pairKey = (first: string, second: string) => `${first}\0${second}`;
  if (new Set(games.map(key)).size !== games.length) return bad("duplicate_game");

  const uniquePairs = [...new Map(games.map((g) => [pairKey(g.first, g.second), [g.first, g.second]])).values()];
  const [known, stored, pairMasks] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT id, game, engine, version, search_limit, run_id, milestone FROM ladder_players
      WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...players.map((p) => p.id), ...games.flatMap((g) => [g.first, g.second])])),
    db.prepare(`SELECT l.first, l.second, l.opening, l.first_score, l.moves_json FROM json_each(?) j
      JOIN ladder_games l ON l.first=j.value->>0 AND l.second=j.value->>1 AND l.opening=j.value->>2`).bind(JSON.stringify(games.map((g) => [g.first, g.second, g.opening]))),
    db.prepare(`SELECT p.first, p.second, CAST(p.openings_mask AS TEXT) AS openings_mask FROM json_each(?2) j
      JOIN ladder_pairs p ON p.game=?1 AND p.first=j.value->>0 AND p.second=j.value->>1`).bind(game, JSON.stringify(uniquePairs)),
  ]);
  // 编号一旦用过，它代表的引擎、版本和计算量就不能变，否则旧战绩会记到新选手头上。
  const old = new Map(known.results.map((p) => [p.id, p]));
  if (known.results.some((p) => p.game !== game) || players.some((p) => old.has(p.id) && playerIdentity(game, old.get(p.id)!) !== playerIdentity(game, { ...p })))
    return Response.json({ error: "player_changed" }, { status: 409 });
  const ids = new Set([...old.keys(), ...players.map((p) => p.id)]);
  if (games.some((g) => !ids.has(g.first) || !ids.has(g.second))) return bad("unknown_player");

  const saved = new Map(stored.results.map((g) => [key(g as never), g]));
  const masks = new Map<string, bigint>(
    pairMasks.results.map((r) => [pairKey(String(r.first), String(r.second)), BigInt(String(r.openings_mask ?? "0"))]),
  );
  if (games.some((g) => saved.has(key(g)) && (saved.get(key(g))!.moves_json !== JSON.stringify(g.moves) || saved.get(key(g))!.first_score !== g.first_score)))
    return Response.json({ error: "game_changed" }, { status: 409 });

  const fresh = games.filter((g) => {
    if (saved.has(key(g))) return false;
    const mask = masks.get(pairKey(g.first, g.second)) ?? 0n;
    return !hasOpeningBit(mask, g.opening);
  });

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
    ...games.map((g) => db.prepare(
      "DELETE FROM ladder_leases WHERE game = ?1 AND first = ?2 AND second = ?3 AND opening = ?4",
    ).bind(game, g.first, g.second, g.opening)),
    db.prepare(`INSERT INTO ladder_pools (game, conditions_json, updated_at) VALUES (?,?,?)
      ON CONFLICT (game) DO UPDATE SET conditions_json=excluded.conditions_json, updated_at=excluded.updated_at`)
      .bind(game, JSON.stringify(savedConditions), now),
  ]);
  return Response.json({ ok: true, added: fresh.length });
}

/** 清理已过期的公开天梯租约，走 ladder_leases_expires 索引。 */
export async function sweepExpiredLadderLeases(db: D1Database, now = Date.now()): Promise<number> {
  const res = await db.prepare("DELETE FROM ladder_leases WHERE expires_at <= ?1")
    .bind(new Date(now).toISOString())
    .run();
  return res.meta.changes ?? 0;
}

interface PairRowWithMask extends LadderPair {
  openings_mask: string;
}

interface ActiveLeaseRow {
  first: string;
  second: string;
  opening: number;
}

function retiredCheckpoints(players: LadderPlayer[]): Set<string> {
  const byRun = new Map<string, Set<number>>();
  for (const p of players) {
    if (!p.run_id || p.milestone == null) continue;
    let set = byRun.get(p.run_id);
    if (!set) {
      set = new Set();
      byRun.set(p.run_id, set);
    }
    set.add(p.milestone);
  }
  const retired = new Set<string>();
  for (const p of players) {
    if (!p.run_id || p.milestone == null) continue;
    const milestones = [...(byRun.get(p.run_id) ?? [])].sort((a, b) => b - a);
    const active = new Set(milestones.slice(0, ACTIVE_CHECKPOINTS_PER_RUN));
    if (!active.has(p.milestone)) retired.add(p.id);
  }
  return retired;
}

/** 分布式公开天梯发牌租约：基于 D1 的 ladder_pairs.openings_mask 与在途租约，多机并行不重复、换机无缝续跑。 */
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
    allow_networks = true,
    evals,
    lease_ttl_sec = DEFAULT_LEASE_TTL_SEC,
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
  };

  if (!isGame(game)) return bad("unknown_game");
  if (!text(node_id, 80)) return bad("invalid_node_id");
  if (!Number.isInteger(reqCount) || (reqCount as number) < 1 || (reqCount as number) > MAX_LEASE_COUNT) return bad("invalid_count");
  if (!Number.isInteger(max_openings) || (max_openings as number) < 1 || (max_openings as number) > 63) return bad("invalid_max_openings");
  if (typeof allow_networks !== "boolean") return bad("invalid_allow_networks");
  if (!Number.isInteger(lease_ttl_sec) || (lease_ttl_sec as number) < 60 || (lease_ttl_sec as number) > 7200) return bad("invalid_lease_ttl");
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
  const expiresIso = new Date(now + (lease_ttl_sec as number) * 1000).toISOString();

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

  const [playersRes, pairsRes, activeLeasesRes, ckpts] = await Promise.all([
    db.prepare(
      `SELECT id, engine, name, version, search_limit, run_id, milestone, details_json, created_at
       FROM ladder_players
       WHERE game = ?1 AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM training_runs WHERE status = 'archived'))
       ORDER BY id`,
    ).bind(game).all<Omit<LadderPlayer, "details"> & { details_json: string }>(),
    db.prepare(
      `SELECT first, second, wins, draws, losses, first_ms, second_ms, CAST(openings_mask AS TEXT) AS openings_mask
       FROM ladder_pairs WHERE game = ?1`,
    ).bind(game).all<PairRowWithMask>(),
    db.prepare(
      `SELECT first, second, opening FROM ladder_leases WHERE game = ?1 AND expires_at > ?2`,
    ).bind(game, nowIso).all<ActiveLeaseRow>(),
    ladderCheckpoints(env, origin, game),
  ]);

  const allPlayers: LadderPlayer[] = playersRes.results.map(({ details_json, ...p }) => ({
    ...p,
    details: JSON.parse(details_json),
  }));
  const retired = retiredCheckpoints(allPlayers);
  const eligibleIds = new Set(
    allPlayers
      .filter((p) => {
        if (retired.has(p.id)) return false;
        if (p.run_id === null) return engineAllow === null || engineAllow.has(p.engine);
        if (!allow_networks) return false;
        return evalAllow === null || evalAllow.has(p.search_limit);
      })
      .map((p) => p.id),
  );

  const dirKey = (a: string, b: string) => `${a}\0${b}`;
  const maskMap = new Map<string, bigint>();
  const undirectedTotals = new Map<string, { score: number; games: number }>();
  const uKey = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);

  for (const row of pairsRes.results) {
    maskMap.set(dirKey(row.first, row.second), BigInt(row.openings_mask || "0"));
    const uk = uKey(row.first, row.second);
    const cur = undirectedTotals.get(uk) ?? { score: 0, games: 0 };
    const n = row.wins + row.draws + row.losses;
    const scoreFirst = row.wins + row.draws * 0.5;
    const firstIsA = row.first < row.second;
    cur.score += firstIsA ? scoreFirst : n - scoreFirst;
    cur.games += n;
    undirectedTotals.set(uk, cur);
  }

  const leasedSet = new Set<string>(
    activeLeasesRes.results.map((l) => `${l.first}\0${l.second}\0${l.opening}`),
  );
  const leasedCountByPair = new Map<string, number>();
  for (const l of activeLeasesRes.results) {
    const uk = uKey(l.first, l.second);
    leasedCountByPair.set(uk, (leasedCountByPair.get(uk) ?? 0) + 1);
  }

  // 仅对最大连通分量拟合 Bradley-Terry，避免孤立子图导致 Cholesky 奇异；跨分量配对直接优先连通。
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
  const compIndex = new Map(mainComp.map((id, idx) => [id, idx]));
  const btObs: Obs[] = [];
  for (let i = 0; i < mainComp.length; i++) {
    for (let j = i + 1; j < mainComp.length; j++) {
      const uk = uKey(mainComp[i], mainComp[j]);
      const played = undirectedTotals.get(uk);
      const pending = leasedCountByPair.get(uk) ?? 0;
      const games = (played?.games ?? 0) + pending;
      if (games > 0) {
        const score = ((played?.score ?? 0) + pending * 0.5) / games;
        btObs.push({ first: i, second: j, games, score });
      }
    }
  }
  const bt = mainComp.length >= 2 && btObs.length > 0 ? fit(mainComp.length, mainComp.length, btObs, 0) : null;

  const findNextOpening = (a: string, b: string): { opening: number; sides: [string, string][] } | null => {
    const maskAB = maskMap.get(dirKey(a, b)) ?? 0n;
    const maskBA = maskMap.get(dirKey(b, a)) ?? 0n;
    for (let o = 0; o < (max_openings as number); o++) {
      const abDone = hasOpeningBit(maskAB, o) || leasedSet.has(`${a}\0${b}\0${o}`);
      const baDone = hasOpeningBit(maskBA, o) || leasedSet.has(`${b}\0${a}\0${o}`);
      if (!abDone || !baDone) {
        const sides: [string, string][] = [];
        if (!abDone) sides.push([a, b]);
        if (!baDone) sides.push([b, a]);
        return { opening: o, sides };
      }
    }
    return null;
  };

  const chosenLeases: LadderLeaseItem[] = [];
  const chosenPairs = new Set<string>();
  const targetGroups = reqCount as number;

  for (let round = 0; round < targetGroups; round++) {
    const candidates: { a: string; b: string; total: number; gain: number }[] = [];
    const eligibleList = playerIds.filter((id) => eligibleIds.has(id));
    for (let i = 0; i < eligibleList.length; i++) {
      for (let j = i + 1; j < eligibleList.length; j++) {
        const a = eligibleList[i];
        const b = eligibleList[j];
        const next = findNextOpening(a, b);
        if (!next) continue;
        const uk = uKey(a, b);
        const total = (undirectedTotals.get(uk)?.games ?? 0) + (leasedCountByPair.get(uk) ?? 0);
        let gain = 1;
        if (bt && total > 0) {
          const ia = compIndex.get(a);
          const ib = compIndex.get(b);
          if (ia !== undefined && ib !== undefined) {
            const p = sigmoid(bt.scores[ia] - bt.scores[ib]);
            gain = p * (1 - p) * bt.variance(ia, ib);
          } else {
            gain = 1e6;
          }
        }
        candidates.push({ a, b, total, gain });
      }
    }
    if (!candidates.length) break;
    const unmet = candidates.filter((c) => c.total === 0);
    const best = unmet.length
      ? unmet[0]
      : candidates.reduce((acc, cur) => (cur.gain > acc.gain ? cur : acc));

    const next = findNextOpening(best.a, best.b);
    if (!next) break;

    const batchInsert: { lease_id: string; first: string; second: string; opening: number }[] = [];
    for (const [first, second] of next.sides) {
      const leaseId = `ll_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
      batchInsert.push({ lease_id: leaseId, first, second, opening: next.opening });
      leasedSet.add(`${first}\0${second}\0${next.opening}`);
      const uk = uKey(first, second);
      leasedCountByPair.set(uk, (leasedCountByPair.get(uk) ?? 0) + 1);
    }
    chosenPairs.add(uKey(best.a, best.b));

    const results = await db.batch(
      batchInsert.map((item) =>
        db.prepare(
          `INSERT OR IGNORE INTO ladder_leases (id, game, first, second, opening, node_id, user_id, leased_at, expires_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
        ).bind(item.lease_id, game, item.first, item.second, item.opening, node_id, identity.id, nowIso, expiresIso),
      ),
    );
    results.forEach((r, idx) => {
      if ((r.meta.changes ?? 0) > 0) {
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
  }

  return Response.json({
    game,
    leases: chosenLeases,
    checkpoints: ckpts.checkpoints,
    archived: ckpts.archived,
  });
}
