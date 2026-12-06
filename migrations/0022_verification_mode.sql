-- 校验范围：all 全量校验（默认）；external 管理员节点的分片免事后抽检、正式评测免复核；off 全部免抽检与免复核。
ALTER TABLE service_settings
  ADD COLUMN verification_mode TEXT NOT NULL DEFAULT 'all'
  CHECK (verification_mode IN ('all', 'external', 'off'));
