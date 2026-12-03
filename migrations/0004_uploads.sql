-- 每个上传链接一行：谁、为哪个任务、传什么、多大。交任务时按这张表核对，清理也按这张表删。
CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('shard', 'report', 'actor_model', 'resume', 'milestone', 'meta')),
  round INTEGER NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'committed', 'deleted')),
  created_at TEXT NOT NULL,
  UNIQUE (lease_id, kind)
);

CREATE INDEX uploads_user_idx ON uploads (user_id, created_at);
CREATE INDEX uploads_status_idx ON uploads (status, kind, created_at);
