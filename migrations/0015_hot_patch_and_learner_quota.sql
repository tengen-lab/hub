ALTER TABLE selfplay_shards ADD COLUMN config_overrides_json TEXT;
ALTER TABLE training_runs ADD COLUMN config_patched_at TEXT;

DROP TRIGGER enforce_upload_quota;
CREATE TRIGGER enforce_upload_quota BEFORE UPDATE OF upload_bytes ON user_profiles
WHEN NEW.upload_bytes>OLD.upload_bytes AND NEW.upload_bytes>(CASE WHEN NEW.role='admin' OR NEW.can_learn THEN 500 ELSE 20 END)*1073741824
BEGIN
  SELECT RAISE(ABORT,'daily_upload_quota_exceeded');
END;
