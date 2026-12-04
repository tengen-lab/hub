-- 公开天梯：各家引擎和我们的代表权重互相对局。先手写在 first，象棋是红方。
CREATE TABLE ladder_pools (
  game TEXT PRIMARY KEY,
  conditions_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE ladder_players (
  id TEXT PRIMARY KEY,
  game TEXT NOT NULL,
  engine TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  search_limit TEXT NOT NULL,
  run_id TEXT REFERENCES training_runs (id) ON DELETE SET NULL,
  milestone INTEGER,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX ladder_players_game ON ladder_players (game);

CREATE TABLE ladder_games (
  first TEXT NOT NULL REFERENCES ladder_players (id),
  second TEXT NOT NULL REFERENCES ladder_players (id),
  opening INTEGER NOT NULL,
  first_score REAL NOT NULL CHECK (first_score IN (0, 0.5, 1)),
  ending TEXT NOT NULL,
  moves_json TEXT NOT NULL,
  first_ms REAL NOT NULL,
  second_ms REAL NOT NULL,
  played_at TEXT NOT NULL,
  PRIMARY KEY (first, second, opening)
) WITHOUT ROWID;

-- 页面只读汇总，不逐盘扫描。
CREATE TABLE ladder_pairs (
  game TEXT NOT NULL,
  first TEXT NOT NULL,
  second TEXT NOT NULL,
  wins INTEGER NOT NULL,
  draws INTEGER NOT NULL,
  losses INTEGER NOT NULL,
  first_ms REAL NOT NULL,
  second_ms REAL NOT NULL,
  PRIMARY KEY (game, first, second)
) WITHOUT ROWID;

CREATE TRIGGER ladder_game_added AFTER INSERT ON ladder_games
BEGIN
  INSERT INTO ladder_pairs (game, first, second, wins, draws, losses, first_ms, second_ms)
  VALUES ((SELECT game FROM ladder_players WHERE id = NEW.first), NEW.first, NEW.second,
    NEW.first_score = 1, NEW.first_score = 0.5, NEW.first_score = 0, NEW.first_ms, NEW.second_ms)
  ON CONFLICT (game, first, second) DO UPDATE SET
    wins = wins + excluded.wins, draws = draws + excluded.draws, losses = losses + excluded.losses,
    first_ms = first_ms + excluded.first_ms, second_ms = second_ms + excluded.second_ms;
END;
