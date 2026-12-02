export async function writeAudit(
  db: D1Database,
  actorUserId: string | null,
  action: string,
  targetType: string | null = null,
  targetId: string | null = null,
  detail: Record<string, unknown> | null = null,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_log (actor_user_id, action, target_type, target_id, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      actorUserId,
      action,
      targetType,
      targetId,
      detail ? JSON.stringify(detail) : null,
      new Date().toISOString(),
    )
    .run();
}
