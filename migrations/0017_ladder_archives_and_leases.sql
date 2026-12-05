-- 公开天梯：64-bit 开局位图去重、R2 月度归档索引、精选棋谱固定与分布式租约发牌。

-- 1. ladder_pairs 增设 64-bit 开局位图（支持 opening 0..62），归档清理 ladder_games 后仍可 O(1) 去重与发牌。
ALTER TABLE ladder_pairs ADD COLUMN openings_mask INTEGER NOT NULL DEFAULT 0;

-- (first, second, opening) 为主键，开局编号严格互异，故 SUM(1 << opening) 等价于按位 OR。
UPDATE ladder_pairs
SET openings_mask = COALESCE((
  SELECT SUM(1 << g.opening)
  FROM ladder_games g
  WHERE g.first = ladder_pairs.first AND g.second = ladder_pairs.second AND g.opening >= 0 AND g.opening < 63
), 0);

DROP TRIGGER ladder_game_added;
CREATE TRIGGER ladder_game_added AFTER INSERT ON ladder_games
BEGIN
  INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms, openings_mask)
  VALUES (
    (SELECT game FROM ladder_players WHERE id = NEW.first), NEW.first, NEW.second,
    NEW.first_score = 1, NEW.first_score = 0.5, NEW.first_score = 0, NEW.first_ms, NEW.second_ms,
    CASE WHEN NEW.opening >= 0 AND NEW.opening < 63 THEN (1 << NEW.opening) ELSE 0 END
  )
  ON CONFLICT (game, first, second) DO UPDATE SET
    wins = wins + excluded.wins,
    draws = draws + excluded.draws,
    losses = losses + excluded.losses,
    first_ms = first_ms + excluded.first_ms,
    second_ms = second_ms + excluded.second_ms,
    openings_mask = openings_mask | excluded.openings_mask;
END;

-- 2. ladder_games 增设归档月份与精选固定标记；未归档旧局走索引扫描，稳态每小时 0 行读取。
ALTER TABLE ladder_games ADD COLUMN archived_month TEXT;
ALTER TABLE ladder_games ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
CREATE INDEX ladder_games_archive_scan ON ladder_games (archived_month, played_at);

-- 3. 月度全量棋谱 R2 归档登记表（供公开下载与 R2 孤儿盘点豁免）。
CREATE TABLE ladder_archives (
  game TEXT NOT NULL,
  month TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  game_count INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (game, month)
) WITHOUT ROWID;

-- 4. 分布式公开天梯对局租约表，支持多台评测机并行下棋且换机无缝续跑。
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
