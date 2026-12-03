/** 传 Identity 时会连同所用的密钥一起记录；没有密钥表示本人在网页上操作。 */
export type AuditActor = string | null | { id: string; keyId?: string; keyName?: string };

export function auditStatement(
  db: D1Database,
  actor: AuditActor,
  action: string,
  targetType: string | null = null,
  targetId: string | null = null,
  detail: Record<string, unknown> | null = null,
  onlyIfChanged = false,
) {
  const who = typeof actor === "string" ? { id: actor } : actor;
  return db
    .prepare(
      `INSERT INTO audit_log (
         actor_user_id, actor_key_id, actor_key_name, action, target_type, target_id, detail_json, created_at
       ) SELECT ?, ?, ?, ?, ?, ?, ?, ? ${onlyIfChanged ? "WHERE changes() > 0" : ""}`,
    )
    .bind(
      who?.id ?? null,
      who?.keyId ?? null,
      who?.keyName ?? null,
      action,
      targetType,
      targetId,
      detail ? JSON.stringify(detail) : null,
      new Date().toISOString(),
    );
}


export async function writeAudit(...args: Parameters<typeof auditStatement>): Promise<void> {
  await auditStatement(...args).run();
}
