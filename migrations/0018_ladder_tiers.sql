-- 天元每一代在公开天梯上下哪几档（每步评估次数）。管理接口只追加新行、不改旧行：
-- 一代进榜时按当时生效（since 不晚于进榜时间的最新一行）的档位定下，之后不变。早于第一行进榜的代沿用它已有的档位。
CREATE TABLE ladder_tiers (
  game TEXT NOT NULL,
  since TEXT NOT NULL,
  evals_json TEXT NOT NULL,
  created_by TEXT,
  PRIMARY KEY (game, since)
);
