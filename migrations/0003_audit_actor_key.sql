-- 操作记录里区分“本人在网页上操作”和“某把密钥操作”。密钥撤销后会被删除，所以名字也存一份。
ALTER TABLE audit_log ADD COLUMN actor_key_id TEXT;
ALTER TABLE audit_log ADD COLUMN actor_key_name TEXT;
