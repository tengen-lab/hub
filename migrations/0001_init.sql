-- Better Auth 1.7.5 core + apiKey + deviceAuthorization tables
CREATE TABLE "user" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL UNIQUE,
  "emailVerified" INTEGER NOT NULL,
  "image" TEXT,
  "createdAt" DATE NOT NULL,
  "updatedAt" DATE NOT NULL
);

CREATE TABLE "session" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "expiresAt" DATE NOT NULL,
  "token" TEXT NOT NULL UNIQUE,
  "createdAt" DATE NOT NULL,
  "updatedAt" DATE NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "userId" TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE
);

CREATE TABLE "account" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "accountId" TEXT NOT NULL,
  "providerId" TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "idToken" TEXT,
  "accessTokenExpiresAt" DATE,
  "refreshTokenExpiresAt" DATE,
  "scope" TEXT,
  "password" TEXT,
  "createdAt" DATE NOT NULL,
  "updatedAt" DATE NOT NULL
);

CREATE TABLE "verification" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "identifier" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "expiresAt" DATE NOT NULL,
  "createdAt" DATE NOT NULL,
  "updatedAt" DATE NOT NULL
);

CREATE TABLE "deviceCode" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "deviceCode" TEXT NOT NULL,
  "userCode" TEXT NOT NULL,
  "userId" TEXT,
  "expiresAt" DATE NOT NULL,
  "status" TEXT NOT NULL,
  "lastPolledAt" DATE,
  "pollingInterval" INTEGER,
  "clientId" TEXT,
  "scope" TEXT
);

CREATE TABLE "apikey" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "configId" TEXT NOT NULL,
  "name" TEXT,
  "start" TEXT,
  "referenceId" TEXT NOT NULL,
  "prefix" TEXT,
  "key" TEXT NOT NULL,
  "refillInterval" INTEGER,
  "refillAmount" INTEGER,
  "lastRefillAt" DATE,
  "enabled" INTEGER,
  "rateLimitEnabled" INTEGER,
  "rateLimitTimeWindow" INTEGER,
  "rateLimitMax" INTEGER,
  "requestCount" INTEGER,
  "remaining" INTEGER,
  "lastRequest" DATE,
  "expiresAt" DATE,
  "createdAt" DATE NOT NULL,
  "updatedAt" DATE NOT NULL,
  "permissions" TEXT,
  "metadata" TEXT
);

CREATE TABLE "rateLimit" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "key" TEXT NOT NULL UNIQUE,
  "count" INTEGER NOT NULL,
  "lastRequest" BIGINT NOT NULL
);

CREATE INDEX "session_userId_idx" ON "session" ("userId");
CREATE INDEX "account_userId_idx" ON "account" ("userId");
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");
CREATE INDEX "apikey_configId_idx" ON "apikey" ("configId");
CREATE INDEX "apikey_referenceId_idx" ON "apikey" ("referenceId");
CREATE INDEX "apikey_key_idx" ON "apikey" ("key");
CREATE UNIQUE INDEX "deviceCode_deviceCode_uidx" ON "deviceCode" ("deviceCode");
CREATE UNIQUE INDEX "deviceCode_userCode_uidx" ON "deviceCode" ("userCode");

-- Tengen Hub domain tables
CREATE TABLE service_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  registration_mode TEXT NOT NULL DEFAULT 'approval' CHECK (registration_mode IN ('approval', 'invite', 'open')),
  spot_check_prob REAL NOT NULL DEFAULT 0.05,
  updated_at TEXT NOT NULL
);

INSERT INTO service_settings (id, registration_mode, spot_check_prob, updated_at)
VALUES (1, 'approval', 0.05, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'));

CREATE TABLE user_profiles (
  user_id TEXT PRIMARY KEY REFERENCES "user" (id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'contributor' CHECK (role IN ('admin', 'contributor')),
  approval_status TEXT NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending', 'approved', 'rejected', 'suspended')),
  can_learn INTEGER NOT NULL DEFAULT 0 CHECK (can_learn IN (0, 1)),
  invite_code_used TEXT,
  evals_contributed INTEGER NOT NULL DEFAULT 0,
  games_contributed INTEGER NOT NULL DEFAULT 0,
  eval_matches_contributed INTEGER NOT NULL DEFAULT 0,
  gpu_seconds REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE invite_codes (
  code TEXT PRIMARY KEY,
  created_by TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  grants_learn INTEGER NOT NULL DEFAULT 0 CHECK (grants_learn IN (0, 1)),
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE worker_nodes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  node_name TEXT NOT NULL,
  machine_fingerprint TEXT NOT NULL,
  roles_json TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  gpu_name TEXT,
  status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'idle', 'quarantined', 'offline')),
  current_run_id TEXT,
  current_role TEXT,
  last_sps REAL NOT NULL DEFAULT 0,
  evals_contributed INTEGER NOT NULL DEFAULT 0,
  games_contributed INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, machine_fingerprint)
);

CREATE TABLE training_runs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  game TEXT NOT NULL,
  arm TEXT NOT NULL,
  seed INTEGER NOT NULL DEFAULT 17,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'archived')),
  priority INTEGER NOT NULL DEFAULT 10,
  current_round INTEGER NOT NULL DEFAULT 0,
  target_rounds INTEGER NOT NULL DEFAULT 64,
  evals_per_round INTEGER NOT NULL DEFAULT 32768,
  evals_per_shard INTEGER NOT NULL DEFAULT 16384,
  shards_per_round INTEGER NOT NULL DEFAULT 2,
  milestone_interval INTEGER NOT NULL DEFAULT 8,
  max_model_lag_rounds INTEGER NOT NULL DEFAULT 4,
  max_pending_shards INTEGER NOT NULL DEFAULT 12,
  total_evals INTEGER NOT NULL DEFAULT 0,
  total_games INTEGER NOT NULL DEFAULT 0,
  total_rows INTEGER NOT NULL DEFAULT 0,
  total_flops REAL NOT NULL DEFAULT 0,
  latest_actor_model_key TEXT,
  latest_actor_model_sha256 TEXT,
  latest_actor_model_size INTEGER,
  latest_resume_key TEXT,
  latest_resume_sha256 TEXT,
  latest_resume_size INTEGER,
  latest_meta_key TEXT,
  latest_meta_sha256 TEXT,
  latest_meta_size INTEGER,
  config_overrides_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE task_leases (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES training_runs (id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES worker_nodes (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('actor', 'evaluator', 'learner')),
  status TEXT NOT NULL CHECK (status IN ('leased', 'completed', 'failed', 'expired', 'cancelled')),
  model_round INTEGER,
  milestone INTEGER,
  payload_json TEXT NOT NULL,
  last_evals_done INTEGER NOT NULL DEFAULT 0,
  last_games_done INTEGER NOT NULL DEFAULT 0,
  last_sps REAL NOT NULL DEFAULT 0,
  leased_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  error_text TEXT
);

CREATE TABLE selfplay_shards (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES training_runs (id) ON DELETE CASCADE,
  node_id TEXT REFERENCES worker_nodes (id) ON DELETE SET NULL,
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  lease_id TEXT REFERENCES task_leases (id) ON DELETE SET NULL,
  model_round INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  evals_spent INTEGER NOT NULL,
  games_count INTEGER NOT NULL,
  rows_count INTEGER NOT NULL,
  signature_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('pending', 'consumed', 'quarantined')),
  quarantine_reason TEXT,
  consumed_in_round INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE round_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES training_runs (id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  evals_added INTEGER NOT NULL,
  total_evals INTEGER NOT NULL,
  games_added INTEGER NOT NULL,
  rows_added INTEGER NOT NULL,
  flops_added REAL NOT NULL,
  total_flops REAL NOT NULL,
  loss_total REAL NOT NULL,
  loss_policy REAL NOT NULL,
  loss_value REAL NOT NULL,
  wall_sec REAL NOT NULL,
  shards_ingested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, round)
);

CREATE TABLE eval_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES training_runs (id) ON DELETE CASCADE,
  milestone INTEGER NOT NULL,
  checkpoint_key TEXT NOT NULL,
  checkpoint_sha256 TEXT,
  checkpoint_size INTEGER,
  meta_key TEXT,
  meta_sha256 TEXT,
  meta_size INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed')),
  node_id TEXT REFERENCES worker_nodes (id) ON DELETE SET NULL,
  user_id TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  elo_estimate REAL,
  win_rate REAL,
  games_played INTEGER NOT NULL DEFAULT 0,
  wall_sec REAL NOT NULL DEFAULT 0,
  report_key TEXT,
  summary_json TEXT,
  sample_games_json TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, milestone)
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX worker_nodes_user_idx ON worker_nodes (user_id, last_seen_at DESC);
CREATE INDEX training_runs_status_idx ON training_runs (status, priority DESC, updated_at ASC);
CREATE INDEX task_leases_active_idx ON task_leases (status, expires_at);
CREATE INDEX task_leases_run_role_idx ON task_leases (run_id, role, status);
CREATE INDEX selfplay_shards_run_status_idx ON selfplay_shards (run_id, status, model_round DESC, created_at ASC);
CREATE INDEX round_metrics_run_round_idx ON round_metrics (run_id, round ASC);
CREATE INDEX eval_results_run_status_idx ON eval_results (run_id, status, milestone ASC);
