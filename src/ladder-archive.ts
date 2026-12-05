// 公开天梯月度棋谱 R2 不可变分片归档与 D1 热表瘦身：
// 全量历史棋谱按 (game, YYYY-MM) 写为不可变 .jsonl.gz 分片落入 R2，D1 只保留近 14 天热窗与每对含天元最多 6 盘代表局。
import type { LadderArchive } from "./domain";
import { issueBlobDownloadUrl } from "./storage";
import type { Env } from "./types";

const DAY_MS = 86_400_000;
const LOCK_TTL_MS = 10 * 60_000;
const JSON_CHUNK = 200;
export const LADDER_HOT_DAYS = 14;
export const LADDER_ARCHIVE_BATCH_LIMIT = 500;
const PIN_PER_RESULT = 2; // 胜、和、负各最多保留 2 盘，每对含天元选手合计最多 6 盘代表局

interface RawArchiveRow {
  game: string;
  first: string;
  second: string;
  opening: number;
  first_score: number;
  ending: string;
  moves_json: string;
  first_ms: number;
  second_ms: number;
  played_at: string;
  pinned: number;
  first_run_id: string | null;
  first_milestone: number | null;
  second_run_id: string | null;
  second_milestone: number | null;
}

export interface ArchivedLadderRecord {
  game: string;
  first: string;
  second: string;
  opening: number;
  first_score: number;
  ending: string;
  moves: number[];
  first_ms: number;
  second_ms: number;
  played_at: string;
}

export interface ArchiveRunSummary {
  archived_games: number;
  pruned_games: number;
  pinned_games: number;
  skipped_locked: boolean;
  chunks: { game: string; month: string; object_key: string; game_count: number; size_bytes: number }[];
}

const gameKey = (first: string, second: string, opening: number) => JSON.stringify([first, second, opening]);
const unorderedPairKey = (a: string, b: string) => JSON.stringify(a < b ? [a, b] : [b, a]);

async function streamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export async function gzipBytes(input: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("gzip"));
  return streamToBytes(stream);
}

export async function gunzipBytes(input: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
  return streamToBytes(stream);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function parsePlayedAt(playedAt: string): { ms: number; iso: string; month: string } | null {
  const parsed = Date.parse(playedAt);
  if (Number.isNaN(parsed)) return null;
  const iso = new Date(parsed).toISOString();
  return { ms: parsed, iso, month: iso.slice(0, 7) };
}

function ourScoreOf(row: {
  first: string;
  second: string;
  first_score: number;
  first_run_id: string | null;
  first_milestone: number | null;
  second_run_id: string | null;
  second_milestone: number | null;
}): number | null {
  const fOurs = row.first_run_id !== null;
  const sOurs = row.second_run_id !== null;
  if (!fOurs && !sOurs) return null;
  if (fOurs && !sOurs) return row.first_score;
  if (!fOurs && sOurs) return 1 - row.first_score;
  const fm = row.first_milestone ?? -1;
  const sm = row.second_milestone ?? -1;
  const firstIsNewer = fm !== sm ? fm > sm : row.first > row.second;
  return firstIsNewer ? row.first_score : 1 - row.first_score;
}

const isOnBoardEnding = (ending: string) => ending === "mate" || ending === "stalemate";

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 对一组含天元选手的候选棋谱挑出代表局：胜/和/负各最多 2 盘，优先将死/困毙，其次最新。 */
export function selectPinnedKeys(candidates: RawArchiveRow[]): Set<string> {
  const buckets = new Map<number, RawArchiveRow[]>([
    [1, []],
    [0.5, []],
    [0, []],
  ]);
  for (const row of candidates) {
    const score = ourScoreOf(row);
    if (score === null) continue;
    buckets.get(score)?.push(row);
  }
  const keep = new Set<string>();
  for (const list of buckets.values()) {
    list.sort((a, b) => {
      const boardDiff = Number(isOnBoardEnding(b.ending)) - Number(isOnBoardEnding(a.ending));
      if (boardDiff !== 0) return boardDiff;
      const aMs = Date.parse(a.played_at) || 0;
      const bMs = Date.parse(b.played_at) || 0;
      if (aMs !== bMs) return bMs - aMs;
      if (a.opening !== b.opening) return a.opening - b.opening;
      return a.first < b.first ? -1 : a.first > b.first ? 1 : a.second < b.second ? -1 : a.second > b.second ? 1 : 0;
    });
    for (const chosen of list.slice(0, PIN_PER_RESULT)) {
      keep.add(gameKey(chosen.first, chosen.second, chosen.opening));
    }
  }
  return keep;
}

async function acquireArchiveLock(db: D1Database, game: string, owner: string, now: number): Promise<boolean> {
  const nowIso = new Date(now).toISOString();
  const expIso = new Date(now + LOCK_TTL_MS).toISOString();
  const [, insertRes] = await db.batch([
    db.prepare("DELETE FROM ladder_archive_locks WHERE game = ?1 AND expires_at <= ?2").bind(game, nowIso),
    db.prepare("INSERT OR IGNORE INTO ladder_archive_locks (game, owner, expires_at) VALUES (?1, ?2, ?3)").bind(game, owner, expIso),
  ]);
  return (insertRes.meta.changes ?? 0) === 1;
}

async function releaseArchiveLock(db: D1Database, game: string, owner: string): Promise<void> {
  await db.prepare("DELETE FROM ladder_archive_locks WHERE game = ?1 AND owner = ?2").bind(game, owner).run();
}

async function fetchPendingRows(
  db: D1Database,
  cutoffIso: string,
  cutoffMs: number,
  game: string | null,
  limit: number,
): Promise<RawArchiveRow[]> {
  const { results } = await db.prepare(
    `SELECT p1.game, l.first, l.second, l.opening, l.first_score, l.ending, l.moves_json,
            l.first_ms, l.second_ms, l.played_at, l.pinned,
            p1.run_id AS first_run_id, p1.milestone AS first_milestone,
            p2.run_id AS second_run_id, p2.milestone AS second_milestone
     FROM ladder_games l
     JOIN ladder_players p1 ON p1.id = l.first
     JOIN ladder_players p2 ON p2.id = l.second
     WHERE l.archived_month IS NULL AND l.played_at < ?1 AND (?2 IS NULL OR p1.game = ?2)
     ORDER BY l.played_at ASC
     LIMIT ?3`,
  )
    .bind(cutoffIso, game, limit)
    .all<RawArchiveRow>();
  // 二次校验时间戳，防止历史非 ISO 格式字符串因字典序误提前归档。
  return results.filter((r) => {
    const parsed = parsePlayedAt(r.played_at);
    return parsed !== null && parsed.ms < cutoffMs;
  });
}

/** 将超过热窗（默认 14 天）的未归档天梯棋谱按月写为不可变 .jsonl.gz 分片落入 R2，并清理非精选的 D1 热表行。 */
export async function archiveLadderGames(
  env: Env,
  opts: { now?: number; game?: string; retentionDays?: number; maxGames?: number } = {},
): Promise<ArchiveRunSummary> {
  const now = opts.now ?? Date.now();
  const retentionDays = opts.retentionDays ?? LADDER_HOT_DAYS;
  const maxGames = Math.min(LADDER_ARCHIVE_BATCH_LIMIT, Math.max(1, opts.maxGames ?? LADDER_ARCHIVE_BATCH_LIMIT));
  const cutoffMs = now - retentionDays * DAY_MS;
  const cutoffIso = new Date(cutoffMs).toISOString();

  // 稳态快速路径：直接走 ladder_games_archive_scan 覆盖索引，无待归档行时 0 写、不触碰锁表。
  const probe = await fetchPendingRows(env.DB, cutoffIso, cutoffMs, opts.game ?? null, maxGames);
  if (!probe.length) {
    return { archived_games: 0, pruned_games: 0, pinned_games: 0, skipped_locked: false, chunks: [] };
  }

  const targetGames = [...new Set(probe.map((r) => r.game))];
  const nowIso = new Date(now).toISOString();
  const summary: ArchiveRunSummary = {
    archived_games: 0,
    pruned_games: 0,
    pinned_games: 0,
    skipped_locked: false,
    chunks: [],
  };
  let remaining = maxGames;

  for (const game of targetGames) {
    if (remaining <= 0) break;
    const owner = `arch_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const locked = await acquireArchiveLock(env.DB, game, owner, now);
    if (!locked) {
      summary.skipped_locked = true;
      continue;
    }
    try {
      // 持锁后重查一次，确保不会重复归档刚被前一任务处理完的行。
      const rows = await fetchPendingRows(env.DB, cutoffIso, cutoffMs, game, remaining);
      if (!rows.length) continue;
      remaining -= rows.length;

      const byMonth = new Map<string, RawArchiveRow[]>();
      for (const row of rows) {
        const parsed = parsePlayedAt(row.played_at);
        if (!parsed) continue;
        let list = byMonth.get(parsed.month);
        if (!list) {
          list = [];
          byMonth.set(parsed.month, list);
        }
        list.push(row);
      }

      for (const [month, monthRows] of byMonth.entries()) {
        const records: ArchivedLadderRecord[] = monthRows
          .map((r) => ({
            game,
            first: r.first,
            second: r.second,
            opening: r.opening,
            first_score: r.first_score,
            ending: r.ending,
            moves: JSON.parse(r.moves_json) as number[],
            first_ms: r.first_ms,
            second_ms: r.second_ms,
            played_at: parsePlayedAt(r.played_at)?.iso ?? r.played_at,
          }))
          .sort((a, b) => {
            if (a.played_at !== b.played_at) return a.played_at < b.played_at ? -1 : 1;
            if (a.first !== b.first) return a.first < b.first ? -1 : 1;
            if (a.second !== b.second) return a.second < b.second ? -1 : 1;
            return a.opening - b.opening;
          });

        const ndjson = records.map((rec) => JSON.stringify(rec)).join("\n") + "\n";
        const gz = await gzipBytes(new TextEncoder().encode(ndjson));
        const digest = await sha256Hex(gz);
        const chunkId = `${now.toString(36)}-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const objectKey = `ladder/archives/${game}/${month}/${chunkId}.jsonl.gz`;

        // 不可变写入：永不读取或覆写旧月文件，内存恒定仅与本批上限相关，彻底杜绝并发覆盖与孤儿覆写。
        const putRes = await env.ARTIFACT_BUCKET.put(objectKey, gz, {
          onlyIf: { etagDoesNotMatch: "*" },
          httpMetadata: { contentType: "application/gzip" },
          customMetadata: {
            sha256: digest,
            game,
            month,
            game_count: String(records.length),
          },
        });
        if (!putRes) {
          throw new Error(`archive_object_exists:${objectKey}`);
        }

        // 为本批涉及天元的每一对选手重新筛选代表局（合并已固定的旧代表局与本批新归档对局）。
        const pairBuckets = new Map<string, { a: string; b: string; rows: RawArchiveRow[] }>();
        for (const r of monthRows) {
          if (r.first_run_id === null && r.second_run_id === null) continue;
          const pk = unorderedPairKey(r.first, r.second);
          let entry = pairBuckets.get(pk);
          if (!entry) {
            const [a, b] = r.first < r.second ? [r.first, r.second] : [r.second, r.first];
            entry = { a, b, rows: [] };
            pairBuckets.set(pk, entry);
          }
          entry.rows.push(r);
        }

        const pinKeys = new Set<string>();
        const unpinDeletes: [string, string, number][] = [];

        if (pairBuckets.size > 0) {
          const dirPairs: [string, string][] = [];
          for (const { a, b } of pairBuckets.values()) {
            dirPairs.push([a, b], [b, a]);
          }
          const prevPinnedByPair = new Map<string, RawArchiveRow[]>();
          for (const pairSlice of chunkArray(dirPairs, JSON_CHUNK)) {
            const { results: prevRows } = await env.DB.prepare(
              `SELECT p1.game, l.first, l.second, l.opening, l.first_score, l.ending, l.moves_json,
                      l.first_ms, l.second_ms, l.played_at, l.pinned,
                      p1.run_id AS first_run_id, p1.milestone AS first_milestone,
                      p2.run_id AS second_run_id, p2.milestone AS second_milestone
               FROM ladder_games l
               JOIN ladder_players p1 ON p1.id = l.first
               JOIN ladder_players p2 ON p2.id = l.second
               WHERE l.pinned = 1 AND (l.first, l.second) IN (
                 SELECT j.value->>'$[0]', j.value->>'$[1]' FROM json_each(?1) j
               )`,
            )
              .bind(JSON.stringify(pairSlice))
              .all<RawArchiveRow>();
            for (const pr of prevRows) {
              const pk = unorderedPairKey(pr.first, pr.second);
              let list = prevPinnedByPair.get(pk);
              if (!list) {
                list = [];
                prevPinnedByPair.set(pk, list);
              }
              list.push(pr);
            }
          }

          for (const [pk, { rows: newPairRows }] of pairBuckets.entries()) {
            const prevPinned = prevPinnedByPair.get(pk) ?? [];
            const combined = new Map<string, RawArchiveRow>();
            for (const r of prevPinned) combined.set(gameKey(r.first, r.second, r.opening), r);
            for (const r of newPairRows) combined.set(gameKey(r.first, r.second, r.opening), r);
            const keep = selectPinnedKeys([...combined.values()]);
            for (const k of keep) pinKeys.add(k);
            for (const prev of prevPinned) {
              if (!keep.has(gameKey(prev.first, prev.second, prev.opening))) {
                unpinDeletes.push([prev.first, prev.second, prev.opening]);
              }
            }
          }
        }

        const pinTuples: [string, string, number][] = [];
        const pruneTuples: [string, string, number][] = [];
        for (const r of monthRows) {
          const k = gameKey(r.first, r.second, r.opening);
          if (pinKeys.has(k)) pinTuples.push([r.first, r.second, r.opening]);
          else pruneTuples.push([r.first, r.second, r.opening]);
        }

        // 所有 D1 变更通过 json_each 打包为极少语句并在同一个 batch 内原子提交，并校验归档锁仍由本任务持有。
        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(
            `INSERT INTO ladder_archives (object_key, game, month, sha256, size_bytes, game_count, created_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
             WHERE EXISTS (SELECT 1 FROM ladder_archive_locks WHERE game = ?2 AND owner = ?8)`,
          ).bind(objectKey, game, month, digest, gz.byteLength, records.length, nowIso, owner),
        ];

        for (const slice of chunkArray(pinTuples, JSON_CHUNK)) {
          stmts.push(
            env.DB.prepare(
              `UPDATE ladder_games SET archived_month = ?1, pinned = 1
               WHERE archived_month IS NULL
                 AND EXISTS (SELECT 1 FROM ladder_archive_locks WHERE game = ?2 AND owner = ?3)
                 AND (first, second, opening) IN (
                   SELECT j.value->>'$[0]', j.value->>'$[1]', CAST(j.value->>'$[2]' AS INTEGER) FROM json_each(?4) j
                 )`,
            ).bind(month, game, owner, JSON.stringify(slice)),
          );
        }
        for (const slice of chunkArray(pruneTuples, JSON_CHUNK)) {
          stmts.push(
            env.DB.prepare(
              `DELETE FROM ladder_games
               WHERE archived_month IS NULL
                 AND EXISTS (SELECT 1 FROM ladder_archive_locks WHERE game = ?1 AND owner = ?2)
                 AND (first, second, opening) IN (
                   SELECT j.value->>'$[0]', j.value->>'$[1]', CAST(j.value->>'$[2]' AS INTEGER) FROM json_each(?3) j
                 )`,
            ).bind(game, owner, JSON.stringify(slice)),
          );
        }
        for (const slice of chunkArray(unpinDeletes, JSON_CHUNK)) {
          stmts.push(
            env.DB.prepare(
              `DELETE FROM ladder_games
               WHERE archived_month IS NOT NULL
                 AND EXISTS (SELECT 1 FROM ladder_archive_locks WHERE game = ?1 AND owner = ?2)
                 AND (first, second, opening) IN (
                   SELECT j.value->>'$[0]', j.value->>'$[1]', CAST(j.value->>'$[2]' AS INTEGER) FROM json_each(?3) j
                 )`,
            ).bind(game, owner, JSON.stringify(slice)),
          );
        }

        const batchRes = await env.DB.batch(stmts);
        if ((batchRes[0].meta.changes ?? 0) === 0) {
          summary.skipped_locked = true;
          break;
        }

        summary.archived_games += records.length;
        summary.pinned_games += pinTuples.length;
        summary.pruned_games += pruneTuples.length + unpinDeletes.length;
        summary.chunks.push({
          game,
          month,
          object_key: objectKey,
          game_count: records.length,
          size_bytes: gz.byteLength,
        });
      }
    } finally {
      await releaseArchiveLock(env.DB, game, owner).catch(() => {});
    }
  }

  return summary;
}

export async function listLadderArchives(env: Env, origin: string, game: string): Promise<LadderArchive[]> {
  const { results } = await env.DB.prepare(
    `SELECT game, month, object_key, sha256, size_bytes, game_count, created_at
     FROM ladder_archives WHERE game = ?1 ORDER BY month DESC, created_at DESC LIMIT 500`,
  )
    .bind(game)
    .all<LadderArchive>();
  return Promise.all(
    results.map(async (row) => ({
      ...row,
      download: await issueBlobDownloadUrl(env, origin, row.object_key),
    })),
  );
}
