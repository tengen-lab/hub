import type { Env, RegistrationMode } from "./types";

function adminEmails(env: Env): string[] {
  return (env.ADMIN_EMAIL ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdminEmail(env: Env, email: string | undefined): boolean {
  if (!email) return false;
  return adminEmails(env).includes(email.trim().toLowerCase());
}

export function shouldBootstrapFirstUserAdmin(env: Env): boolean {
  return (env.BOOTSTRAP_FIRST_USER_ADMIN ?? "").toLowerCase() === "true";
}

export async function getServiceSettings(db: D1Database): Promise<{
  registration_mode: RegistrationMode;
  spot_check_prob: number;
  updated_at: string;
}> {
  const row = await db
    .prepare(
      `SELECT registration_mode, spot_check_prob, updated_at
       FROM service_settings WHERE id = 1`,
    )
    .first<{
      registration_mode: RegistrationMode;
      spot_check_prob: number;
      updated_at: string;
    }>();
  return (
    row ?? {
      registration_mode: "approval",
      spot_check_prob: 0.05,
      updated_at: new Date().toISOString(),
    }
  );
}

export async function updateServiceSettings(
  db: D1Database,
  patch: { registration_mode?: RegistrationMode; spot_check_prob?: number },
): Promise<void> {
  const cur = await getServiceSettings(db);
  const nextMode = patch.registration_mode ?? cur.registration_mode;
  const nextProb =
    patch.spot_check_prob !== undefined
      ? Math.min(1, Math.max(0, Number(patch.spot_check_prob)))
      : cur.spot_check_prob;
  await db
    .prepare(
      `UPDATE service_settings
       SET registration_mode = ?, spot_check_prob = ?, updated_at = ?
       WHERE id = 1`,
    )
    .bind(nextMode, nextProb, new Date().toISOString())
    .run();
}
