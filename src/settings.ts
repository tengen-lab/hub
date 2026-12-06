import { parseGpuRates } from "./cost";
import type { CostCurrency, Env, RegistrationMode, ServiceSettings, VerificationMode } from "./types";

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

interface ServiceSettingsRow {
  registration_mode: RegistrationMode;
  verification_mode: VerificationMode;
  spot_check_prob: number;
  min_client_version: number;
  gpu_hour_rate: number | null;
  gpu_rates_json: string | null;
  cost_currency: CostCurrency;
  cost_basis: string;
  updated_at: string;
}

export async function getServiceSettings(db: D1Database): Promise<ServiceSettings> {
  const row = await db
    .prepare(
      `SELECT registration_mode, verification_mode, spot_check_prob, min_client_version, gpu_hour_rate, gpu_rates_json, cost_currency, cost_basis, updated_at
       FROM service_settings WHERE id = 1`,
    )
    .first<ServiceSettingsRow>();
  if (!row) {
    return {
      registration_mode: "approval",
      verification_mode: "all",
      spot_check_prob: 0.05,
      min_client_version: 3,
      gpu_hour_rate: null,
      gpu_rates: {},
      cost_currency: "CNY",
      cost_basis: "",
      updated_at: new Date().toISOString(),
    };
  }
  const { gpu_rates_json, ...rest } = row;
  return { ...rest, gpu_rates: parseGpuRates(gpu_rates_json) };
}

export async function updateServiceSettings(
  db: D1Database,
  patch: {
    registration_mode?: RegistrationMode;
    verification_mode?: VerificationMode;
    spot_check_prob?: number;
    min_client_version?: number;
    gpu_hour_rate?: number | null;
    gpu_rates?: Record<string, number>;
    cost_currency?: CostCurrency;
    cost_basis?: string;
  },
): Promise<void> {
  const cur = await getServiceSettings(db);
  const nowIso = new Date().toISOString();
  const nextProb =
    patch.spot_check_prob !== undefined
      ? Math.min(1, Math.max(0, Number(patch.spot_check_prob)))
      : cur.spot_check_prob;
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE service_settings
         SET registration_mode = COALESCE(?, registration_mode),
             verification_mode = COALESCE(?, verification_mode),
             spot_check_prob = COALESCE(?, spot_check_prob),
             min_client_version = COALESCE(?, min_client_version),
             gpu_hour_rate = ?,
             gpu_rates_json = ?, cost_currency = COALESCE(?, cost_currency), cost_basis = COALESCE(?, cost_basis), updated_at = ?
         WHERE id = 1`,
      )
      .bind(
        patch.registration_mode ?? null,
        patch.verification_mode ?? null,
        patch.spot_check_prob !== undefined ? nextProb : null,
        patch.min_client_version ?? null,
        patch.gpu_hour_rate !== undefined ? patch.gpu_hour_rate : cur.gpu_hour_rate,
        JSON.stringify(patch.gpu_rates !== undefined ? patch.gpu_rates : cur.gpu_rates),
        patch.cost_currency ?? null,
        patch.cost_basis ?? null,
        nowIso,
      ),
  ];
  const inFlightAuditShards = `SELECT j.value->>'$.shard_id' FROM task_leases l, json_each(l.payload_json, '$.shards') j
    WHERE l.task_kind = 'verify_shards' AND l.status = 'leased' AND l.expires_at > ?`;
  if (patch.verification_mode === "off") {
    stmts.push(
      db.prepare(
        `UPDATE selfplay_shards SET audit_status = NULL
         WHERE status = 'consumed' AND audit_status = 'pending' AND id NOT IN (${inFlightAuditShards})`,
      ).bind(nowIso),
    );
  } else if (patch.verification_mode === "external") {
    stmts.push(
      db.prepare(
        `UPDATE selfplay_shards SET audit_status = NULL
         WHERE status = 'consumed' AND audit_status = 'pending' AND id NOT IN (${inFlightAuditShards})
           AND user_id IN (SELECT user_id FROM user_profiles WHERE role = 'admin')`,
      ).bind(nowIso),
    );
  }
  await db.batch(stmts);
}
