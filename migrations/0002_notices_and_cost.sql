-- 运行公告：用大白话记录重启、抢占、换开局库、改超参等事件。只增不改，更正请再发一条。
CREATE TABLE run_notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES training_runs (id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('restart', 'preemption', 'opening_book', 'hyperparam', 'data', 'eval', 'note')),
  round INTEGER,
  body TEXT NOT NULL,
  author_user_id TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX run_notices_run_idx ON run_notices (run_id, occurred_at DESC);
CREATE INDEX run_notices_time_idx ON run_notices (occurred_at DESC);

-- 花费估算 = GPU 小时 × 单价。单价默认留空：没人设定之前不显示编出来的钱数。
ALTER TABLE service_settings ADD COLUMN gpu_hour_rate REAL;
ALTER TABLE service_settings ADD COLUMN cost_currency TEXT NOT NULL DEFAULT 'CNY';
ALTER TABLE service_settings ADD COLUMN cost_basis TEXT NOT NULL DEFAULT '';

-- 评测报告规整后的逐对手战绩；旧数据为空时由 src/strength.ts 现算。
ALTER TABLE eval_results ADD COLUMN matches_json TEXT;
