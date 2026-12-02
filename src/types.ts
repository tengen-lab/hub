export type RegistrationMode = "approval" | "invite" | "open";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "suspended";
export type UserRole = "admin" | "contributor";
export type WorkerRole = "actor" | "evaluator" | "learner";

export interface Env {
  DB: D1Database;
  ARTIFACT_BUCKET: R2Bucket;
  ASSETS: Fetcher;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  ADMIN_EMAIL?: string;
  BOOTSTRAP_FIRST_USER_ADMIN?: string;
  REQUIRE_EMAIL_VERIFICATION?: string;
  DEFAULT_REGISTRATION_MODE?: string;
  BOARD_URL?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  R2_S3_ENDPOINT?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
}

export interface UserProfile {
  user_id: string;
  display_name: string;
  role: UserRole;
  approval_status: ApprovalStatus;
  can_learn: number;
  invite_code_used: string | null;
  evals_contributed: number;
  games_contributed: number;
  eval_matches_contributed: number;
  gpu_seconds: number;
  created_at: string;
  updated_at: string;
}

export interface TrainingRunRow {
  id: string;
  title: string;
  game: string;
  arm: string;
  seed: number;
  status: "active" | "paused" | "completed" | "archived";
  priority: number;
  current_round: number;
  target_rounds: number;
  evals_per_round: number;
  evals_per_shard: number;
  shards_per_round: number;
  milestone_interval: number;
  max_model_lag_rounds: number;
  max_pending_shards: number;
  total_evals: number;
  total_games: number;
  total_rows: number;
  total_flops: number;
  latest_actor_model_key: string | null;
  latest_actor_model_sha256: string | null;
  latest_actor_model_size: number | null;
  latest_resume_key: string | null;
  latest_resume_sha256: string | null;
  latest_resume_size: number | null;
  latest_meta_key: string | null;
  latest_meta_sha256: string | null;
  latest_meta_size: number | null;
  config_overrides_json: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}
