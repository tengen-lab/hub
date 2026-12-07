-- 分片格式（分片 meta_json.schema_version）：对弈机交单时上报，旧客户端不报即 3。
-- 学习、预取和抽检只把分片派给在 capabilities.shard_formats 里声明能读这种格式的节点。
ALTER TABLE selfplay_shards ADD COLUMN shard_format INTEGER NOT NULL DEFAULT 3;
