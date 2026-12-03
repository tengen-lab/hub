export * from "./domain";

export interface Env {
  DB: D1Database;
  ARTIFACT_BUCKET: R2Bucket;
  RELEASES: R2Bucket;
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
