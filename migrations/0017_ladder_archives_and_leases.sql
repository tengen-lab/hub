-- 公开天梯：124-bit 无符号安全开局位图、R2 不可变按月分片归档、归档互斥锁与分布式租约发牌。

-- 1. ladder_pairs 增设两段 62-bit 非负开局位图（openings_lo: 0..61，openings_hi: 62..123），
--    彻底避开 SQLite 64 位有符号整型符号位，归档清理 ladder_games 后仍可 O(1) 去重与发牌。
ALTER TABLE ladder_pairs ADD COLUMN openings_lo INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ladder_pairs ADD COLUMN openings_hi INTEGER NOT NULL DEFAULT 0;

-- (first, second, opening) 为主键，开局编号严格互异且每段至多 62 位，SUM(1 << k) 恒在 [0, 2^62 - 1] 内，精确等价于按位 OR。
UPDATE ladder_pairs
SET
  openings_lo = COALESCE((
    SELECT SUM(1 << g.opening)
    FROM ladder_games g
    WHERE g.first = ladder_pairs.first AND g.second = ladder_pairs.second AND g.opening >= 0 AND g.opening < 62
  ), 0),
  openings_hi = COALESCE((
    SELECT SUM(1 << (g.opening - 62))
    FROM ladder_games g
    WHERE g.first = ladder_pairs.first AND g.second = ladder_pairs.second AND g.opening >= 62 AND g.opening < 124
  ), 0);

DROP TRIGGER ladder_game_added;
CREATE TRIGGER ladder_game_added AFTER INSERT ON ladder_games
BEGIN
  INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms, openings_lo, openings_hi)
  VALUES (
    (SELECT game FROM ladder_players WHERE id = NEW.first), NEW.first, NEW.second,
    NEW.first_score = 1, NEW.first_score = 0.5, NEW.first_score = 0, NEW.first_ms, NEW.second_ms,
    CASE WHEN NEW.opening >= 0 AND NEW.opening < 62 THEN (1 << NEW.opening) ELSE 0 END,
    CASE WHEN NEW.opening >= 62 AND NEW.opening < 124 THEN (1 << (NEW.opening - 62)) ELSE 0 END
  )
  ON CONFLICT (game, first, second) DO UPDATE SET
    wins = wins + excluded.wins,
    draws = draws + excluded.draws,
    losses = losses + excluded.losses,
    first_ms = first_ms + excluded.first_ms,
    second_ms = second_ms + excluded.second_ms,
    openings_lo = openings_lo | excluded.openings_lo,
    openings_hi = openings_hi | excluded.openings_hi;
END;

-- 2. ladder_games 增设归档月份与精选固定标记；未归档旧局走索引扫描，稳态每小时 0 行读取。
ALTER TABLE ladder_games ADD COLUMN archived_month TEXT;
ALTER TABLE ladder_games ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
CREATE INDEX ladder_games_archive_scan ON ladder_games (archived_month, played_at);

-- 3. 不可变月度分片 R2 归档登记表（每次归档生成全新 .jsonl.gz，永不覆写旧对象，豁免 R2 孤儿盘点）。
CREATE TABLE ladder_archives (
  object_key TEXT PRIMARY KEY,
  game TEXT NOT NULL,
  month TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  game_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX ladder_archives_game_month ON ladder_archives (game, month DESC, created_at DESC);

-- 4. 归档单棋种互斥锁表，避免定时任务与手动管理调用并发归档同一批棋谱。
CREATE TABLE ladder_archive_locks (
  game TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at TEXT NOT NULL
) WITHOUT ROWID;

-- 5. 分布式公开天梯对局租约表，支持多台评测机并行下棋且换机无缝续跑。
CREATE TABLE ladder_leases (
  id TEXT PRIMARY KEY,
  game TEXT NOT NULL,
  first TEXT NOT NULL,
  second TEXT NOT NULL,
  opening INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  leased_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (game, first, second, opening)
);
CREATE INDEX ladder_leases_expires ON ladder_leases (expires_at);
CREATE INDEX ladder_leases_game ON ladder_leases (game, expires_at);
