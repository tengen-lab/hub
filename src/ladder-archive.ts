// 公开天梯月度棋谱 R2 归档与 D1 热表瘦身：全量历史棋谱以 .jsonl.gz 落 R2，D1 只保留近 14 天热窗与每对含天元最多 6 盘代表局。
import type { LadderArchive } from "./domain";
import { issueBlobDownloadUrl } from "./storage";
import type { Env } from "./types";

const DAY_MS = 86_400_000;
export const LADDER_HOT_DAYS = 14;
export const LADDER_ARCHIVE_BATCH_LIMIT = 1000;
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
  months: { game: string; month: string; object_key: string; game_count: number; size_bytes: number }[];
}

const gameKey = (first: string, second: string, opening: number) => `${first}|${second}|${opening}`;
const unorderedPairKey = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);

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
      if (a.played_at !== b.played_at) return a.played_at < b.played_at ? 1 : -1;
      if (a.opening !== b.opening) return a.opening - b.opening;
      return a.first < b.first ? -1 : a.first > b.first ? 1 : 0;
    });
    for (const chosen of list.slice(0, PIN_PER_RESULT)) {
      keep.add(gameKey(chosen.first, chosen.second, chosen.opening));
    }
  }
  return keep;
}

/** 将超过热窗（默认 14 天）的未归档天梯棋谱按月压缩为 .jsonl.gz 落入 R2，并清理非精选的 D1 热表行。 */
export async function archiveLadderGames(
  env: Env,
  opts: { now?: number; game?: string; hotDays?: number; maxGames?: number } = {},
): Promise<ArchiveRunSummary> {
  const now = opts.now ?? Date.now();
  const hotDays = opts.hotDays ?? LADDER_HOT_DAYS;
  const maxGames = Math.min(2000, Math.max(1, opts.maxGames ?? LADDER_ARCHIVE_BATCH_LIMIT));
  const cutoff = new Date(now - hotDays * DAY_MS).toISOString();

  const { results: rows } = await env.DB.prepare(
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
    .bind(cutoff, opts.game ?? null, maxGames)
    .all<RawArchiveRow>();

  if (!rows.length) {
    return { archived_games: 0, pruned_games: 0, pinned_games: 0, months: [] };
  }

  const groups = new Map<string, { game: string; month: string; rows: RawArchiveRow[] }>();
  for (const row of rows) {
    const month = row.played_at.slice(0, 7);
    const k = `${row.game}:${month}`;
    let g = groups.get(k);
    if (!g) {
      g = { game: row.game, month, rows: [] };
      groups.set(k, g);
    }
    g.rows.push(row);
  }

  const nowIso = new Date(now).toISOString();
  const summary: ArchiveRunSummary = { archived_games: 0, pruned_games: 0, pinned_games: 0, months: [] };

  for (const { game, month, rows: monthRows } of groups.values()) {
    const objectKey = `ladder/archives/${game}/${month}.jsonl.gz`;
    const merged = new Map<string, ArchivedLadderRecord>();

    // 若该月已有归档（例如有迟到的历史对局补传），先解压合并再原子覆盖，绝不丢盘。
    const existing = await env.ARTIFACT_BUCKET.get(objectKey);
    if (existing) {
      const rawBytes = new Uint8Array(await existing.arrayBuffer());
      const text = new TextDecoder().decode(await gunzipBytes(rawBytes));
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line) as ArchivedLadderRecord;
        merged.set(gameKey(rec.first, rec.second, rec.opening), rec);
      }
    }

    for (const r of monthRows) {
      merged.set(gameKey(r.first, r.second, r.opening), {
        game,
        first: r.first,
        second: r.second,
        opening: r.opening,
        first_score: r.first_score,
        ending: r.ending,
        moves: JSON.parse(r.moves_json) as number[],
        first_ms: r.first_ms,
        second_ms: r.second_ms,
        played_at: r.played_at,
      });
    }

    const sorted = [...merged.values()].sort((a, b) => {
      if (a.played_at !== b.played_at) return a.played_at < b.played_at ? -1 : 1;
      if (a.first !== b.first) return a.first < b.first ? -1 : 1;
      if (a.second !== b.second) return a.second < b.second ? -1 : 1;
      return a.opening - b.opening;
    });
    const ndjson = sorted.map((rec) => JSON.stringify(rec)).join("\n") + "\n";
    const gz = await gzipBytes(new TextEncoder().encode(ndjson));
    const digest = await sha256Hex(gz);

    await env.ARTIFACT_BUCKET.put(objectKey, gz, {
      httpMetadata: { contentType: "application/gzip" },
      customMetadata: {
        sha256: digest,
        game,
        month,
        game_count: String(sorted.length),
      },
    });

    // 为本批涉及天元的每一对选手重新筛选代表局（合并已固定的旧代表局与本批新归档对局）。
    const pairBuckets = new Map<string, { a: string; b: string; rows: RawArchiveRow[] }>();
    for (const r of monthRows) {
      if (r.first_run_id === null && r.second_run_id === null) {
        continue;
      }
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
    const unpinDeletes: { first: string; second: string; opening: number }[] = [];

    if (pairBuckets.size > 0) {
      const pairsList = [...pairBuckets.values()];
      const existingPinnedResults = await env.DB.batch<RawArchiveRow>(
        pairsList.map(({ a, b }) =>
          env.DB.prepare(
            `SELECT p1.game, l.first, l.second, l.opening, l.first_score, l.ending, l.moves_json,
                    l.first_ms, l.second_ms, l.played_at, l.pinned,
                    p1.run_id AS first_run_id, p1.milestone AS first_milestone,
                    p2.run_id AS second_run_id, p2.milestone AS second_milestone
             FROM ladder_games l
             JOIN ladder_players p1 ON p1.id = l.first
             JOIN ladder_players p2 ON p2.id = l.second
             WHERE l.pinned = 1 AND ((l.first = ?1 AND l.second = ?2) OR (l.first = ?2 AND l.second = ?1))`,
          ).bind(a, b),
        ),
      );
      pairsList.forEach(({ rows: newPairRows }, idx) => {
        const prevPinned = existingPinnedResults[idx].results;
        const combined = new Map<string, RawArchiveRow>();
        for (const r of prevPinned) combined.set(gameKey(r.first, r.second, r.opening), r);
        for (const r of newPairRows) combined.set(gameKey(r.first, r.second, r.opening), r);
        const keep = selectPinnedKeys([...combined.values()]);
        for (const k of keep) pinKeys.add(k);
        // 旧固定对局如果被更优的代表局（如将死局）顶掉且已归档，一并从 D1 清理。
        for (const prev of prevPinned) {
          const pk = gameKey(prev.first, prev.second, prev.opening);
          if (!keep.has(pk)) {
            unpinDeletes.push({ first: prev.first, second: prev.second, opening: prev.opening });
          }
        }
      });
    }

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO ladder_archives (game, month, object_key, sha256, size_bytes, game_count, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (game, month) DO UPDATE SET
           sha256 = excluded.sha256,
           size_bytes = excluded.size_bytes,
           game_count = excluded.game_count,
           updated_at = excluded.updated_at`,
      ).bind(game, month, objectKey, digest, gz.byteLength, sorted.length, nowIso),
    ];

    let monthPinned = 0;
    let monthPruned = 0;
    for (const r of monthRows) {
      const k = gameKey(r.first, r.second, r.opening);
      if (pinKeys.has(k)) {
        monthPinned += 1;
        stmts.push(
          env.DB.prepare(
            "UPDATE ladder_games SET archived_month = ?1, pinned = 1 WHERE first = ?2 AND second = ?3 AND opening = ?4",
          ).bind(month, r.first, r.second, r.opening),
        );
      } else {
        monthPruned += 1;
        stmts.push(
          env.DB.prepare("DELETE FROM ladder_games WHERE first = ?1 AND second = ?2 AND opening = ?3").bind(
            r.first,
            r.second,
            r.opening,
          ),
        );
      }
    }
    for (const old of unpinDeletes) {
      monthPruned += 1;
      stmts.push(
        env.DB.prepare("DELETE FROM ladder_games WHERE first = ?1 AND second = ?2 AND opening = ?3 AND archived_month IS NOT NULL").bind(
          old.first,
          old.second,
          old.opening,
        ),
      );
    }

    // D1 batch 按 250 条分片提交，避免超大单批触及上限。
    for (let i = 0; i < stmts.length; i += 250) {
      await env.DB.batch(stmts.slice(i, i + 250));
    }

    summary.archived_games += monthRows.length;
    summary.pinned_games += monthPinned;
    summary.pruned_games += monthPruned;
    summary.months.push({ game, month, object_key: objectKey, game_count: sorted.length, size_bytes: gz.byteLength });
  }

  return summary;
}

export async function listLadderArchives(env: Env, origin: string, game: string): Promise<LadderArchive[]> {
  const { results } = await env.DB.prepare(
    `SELECT game, month, object_key, sha256, size_bytes, game_count, updated_at
     FROM ladder_archives WHERE game = ?1 ORDER BY month DESC`,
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
