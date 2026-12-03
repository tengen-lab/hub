-- epoch follows the training branch; producer_epoch is the epoch written into the shard.
ALTER TABLE selfplay_shards ADD COLUMN producer_epoch INTEGER NOT NULL DEFAULT 0;
