import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { apiKey } from "@better-auth/api-key";
import { deviceAuthorization } from "better-auth/plugins";
import { writeAudit } from "./audit";
import {
  getServiceSettings,
  isAdminEmail,
  shouldBootstrapFirstUserAdmin,
} from "./settings";
import type { ApprovalStatus, Env, UserProfile, UserRole, WorkerRole } from "./types";

export const WORKER_CLIENT_ID = "tengen-worker";

export interface Identity {
  id: string;
  email: string;
  name: string;
  profile: UserProfile;
  allowedRoles: WorkerRole[];
  keyId?: string;
  keyName?: string;
  /** 管理员的网页登录，或管理员生成的管理密钥。 */
  canManage: boolean;
}

export interface Throttled {
  retryAfter: number;
}

export function rolesForProfile(
  profile: Pick<UserProfile, "role" | "approval_status" | "can_learn">,
  permissionsRaw?: unknown,
): WorkerRole[] {
  if (profile.approval_status !== "approved") return [];
  const baseAllowed = new Set<WorkerRole>(["actor", "evaluator"]);
  if (profile.role === "admin" || profile.can_learn === 1) {
    baseAllowed.add("learner");
  }
  if (permissionsRaw === undefined) {
    return [...baseAllowed];
  }
  let parsed = permissionsRaw;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== "object") return [];
  const workerPerms = (parsed as Record<string, unknown>).worker;
  if (!Array.isArray(workerPerms)) return [];
  const out: WorkerRole[] = [];
  for (const r of workerPerms) {
    if ((r === "actor" || r === "evaluator" || r === "learner") && baseAllowed.has(r)) {
      out.push(r);
    }
  }
  return out;
}

export function profilePermissions(profile: Pick<UserProfile, "role" | "can_learn">): Record<string, string[]> {
  const roles = ["actor", "evaluator"];
  if (profile.role === "admin" || profile.can_learn === 1) {
    roles.push("learner");
  }
  return { worker: roles };
}

/** 管理密钥只能管理，不带任何 worker 角色；领任务的密钥也永远不带这一项。 */
export const ADMIN_KEY_PERMISSIONS: Record<string, string[]> = { admin: ["manage"] };

export function isAdminKey(permissionsRaw: unknown): boolean {
  let parsed = permissionsRaw;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return false;
    }
  }
  const admin = (parsed as Record<string, unknown> | null | undefined)?.admin;
  return Array.isArray(admin) && admin.includes("manage");
}

export async function getUserProfile(
  db: D1Database,
  userId: string,
): Promise<UserProfile | null> {
  return db
    .prepare(`SELECT * FROM user_profiles WHERE user_id = ?`)
    .bind(userId)
    .first<UserProfile>();
}

export type Auth = ReturnType<typeof buildAuth>;
let cached: { db: D1Database; signature: string; auth: Auth } | undefined;

/** 密钥同时用于会话和 Blob 的 HMAC 签名；不合格时整个服务拒绝响应，而不是带着弱密钥运行。 */
export function assertAuthSecret(env: Env): void {
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters");
  }
}

/**
 * Better Auth 在构造时就开始异步初始化（`$context`）。Workers 不允许一个请求等待另一个已结束请求
 * 创建的 promise，所以必须在本请求内等它完成，再放进 isolate 级缓存；否则首个请求若是静态页面，
 * 该 isolate 之后的所有登录态接口都会 500。
 */
export async function createAuth(env: Env): Promise<Auth> {
  const signature = JSON.stringify([
    env.BETTER_AUTH_URL,
    env.BETTER_AUTH_SECRET,
    env.REQUIRE_EMAIL_VERIFICATION,
    env.ADMIN_EMAIL,
    env.BOOTSTRAP_FIRST_USER_ADMIN,
    Boolean(env.RESEND_API_KEY),
    env.RESEND_FROM_EMAIL,
    env.GOOGLE_CLIENT_ID,
    env.GOOGLE_CLIENT_SECRET,
    env.GITHUB_CLIENT_ID,
    env.GITHUB_CLIENT_SECRET,
  ]);
  if (cached?.db !== env.DB || cached.signature !== signature) {
    const auth = buildAuth(env);
    await auth.$context;
    cached = { db: env.DB, signature, auth };
    return auth;
  }
  return cached.auth;
}

export function enabledProviders(env: Env): ("google" | "github")[] {
  const out: ("google" | "github")[] = [];
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) out.push("google");
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) out.push("github");
  return out;
}

async function sendEmail(env: Env, to: string, subject: string, text: string) {
  if (!env.RESEND_API_KEY) return;
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: env.RESEND_FROM_EMAIL || "Tengen Hub <noreply@notifications.atoma.one>",
      to: [to],
      subject,
      text,
    }),
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    throw new Error(`Resend HTTP ${resp.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
}

async function tryValidateInvite(
  db: D1Database,
  codeRaw: string | null | undefined,
): Promise<{ code: string; grants_learn: number } | null> {
  const code = codeRaw?.trim();
  if (!code) return null;
  const row = await db
    .prepare(
      `SELECT code, grants_learn, max_uses, used_count, expires_at
       FROM invite_codes WHERE code = ?`,
    )
    .bind(code)
    .first<{
      code: string;
      grants_learn: number;
      max_uses: number;
      used_count: number;
      expires_at: string | null;
    }>();
  if (!row) return null;
  if (row.used_count >= row.max_uses) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
  return { code: row.code, grants_learn: row.grants_learn };
}

function buildAuth(env: Env) {
  const requireVerify = (env.REQUIRE_EMAIL_VERIFICATION ?? "false").toLowerCase() === "true";
  const baseUrl = new URL(env.BETTER_AUTH_URL);

  return betterAuth({
    appName: "Tengen Hub",
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: env.DB,
    trustedOrigins: [baseUrl.origin],
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: requireVerify,
      minPasswordLength: 8,
      sendResetPassword: async ({ user, url }) => {
        await sendEmail(
          env,
          user.email,
          "重置 Tengen Hub 密码 / Tengen Hub Password Reset",
          `请打开以下链接重设密码（1 小时内有效）：\n${url}\n\nOpen this link to reset your password:\n${url}`,
        );
      },
    },
    emailVerification: {
      sendOnSignUp: requireVerify,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url }) => {
        await sendEmail(
          env,
          user.email,
          "验证 Tengen Hub 邮箱 / Verify your Tengen Hub email",
          `请打开以下链接验证邮箱并启用账号：\n${url}\n\nVerify your email address:\n${url}`,
        );
      },
    },
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: ["github", "google"],
      },
    },
    socialProviders: {
      ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
              requireEmailVerification: true,
            },
          }
        : {}),
      ...(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
        ? {
            github: {
              clientId: env.GITHUB_CLIENT_ID,
              clientSecret: env.GITHUB_CLIENT_SECRET,
              requireEmailVerification: true,
            },
          }
        : {}),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            const existingCount = await env.DB.prepare(
              'SELECT COUNT(*) AS cnt FROM "user"',
            ).first<{ cnt: number }>();
            const isFirst = (existingCount?.cnt ?? 0) === 0;
            const willBeAdmin =
              isAdminEmail(env, user.email) || (isFirst && shouldBootstrapFirstUserAdmin(env));
            if (willBeAdmin) return;

            const settings = await getServiceSettings(env.DB);
            if (settings.registration_mode === "invite") {
              const inviteHeader =
                context?.headers?.get("x-tengen-invite-code") ??
                context?.request?.headers?.get("x-tengen-invite-code");
              const validInvite = await tryValidateInvite(env.DB, inviteHeader);
              if (!validInvite) {
                throw new APIError("BAD_REQUEST", {
                  code: "INVITE_REQUIRED",
                  message: "Registration currently requires a valid invite code",
                });
              }
            }
          },
          after: async (user, context) => {
            const countRow = await env.DB.prepare(
              'SELECT COUNT(*) AS cnt FROM user_profiles WHERE role = \'admin\'',
            ).first<{ cnt: number }>();
            const hasAdmin = (countRow?.cnt ?? 0) > 0;
            const makeAdmin =
              isAdminEmail(env, user.email) || (!hasAdmin && shouldBootstrapFirstUserAdmin(env));

            const settings = await getServiceSettings(env.DB);
            const inviteHeader =
              context?.headers?.get("x-tengen-invite-code") ??
              context?.request?.headers?.get("x-tengen-invite-code");
            const validInvite = makeAdmin
              ? null
              : await tryValidateInvite(env.DB, inviteHeader);

            let role: UserRole = makeAdmin ? "admin" : "contributor";
            let approval: ApprovalStatus = "pending";
            let canLearn = 0;
            let inviteUsed: string | null = null;

            if (makeAdmin) {
              approval = "approved";
              canLearn = 1;
            } else if (validInvite) {
              approval = "approved";
              canLearn = validInvite.grants_learn;
              inviteUsed = validInvite.code;
              await env.DB.prepare(
                `UPDATE invite_codes SET used_count = used_count + 1 WHERE code = ? AND used_count < max_uses`,
              )
                .bind(validInvite.code)
                .run();
            } else if (settings.registration_mode === "open") {
              approval = "approved";
            }

            const now = new Date().toISOString();
            await env.DB.prepare(
              `INSERT INTO user_profiles (
                 user_id, display_name, role, approval_status, can_learn,
                 invite_code_used, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
              .bind(
                user.id,
                user.name || user.email.split("@")[0] || "Contributor",
                role,
                approval,
                canLearn,
                inviteUsed,
                now,
                now,
              )
              .run();

            await writeAudit(env.DB, user.id, "user.register", "user", user.id, {
              role,
              approval_status: approval,
              mode: settings.registration_mode,
              invite_used: inviteUsed,
            });
          },
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      cookieCache: { enabled: false },
    },
    advanced: {
      disableCSRFCheck: false,
      disableOriginCheck: false,
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      useSecureCookies: baseUrl.protocol === "https:",
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" },
    },
    plugins: [
      deviceAuthorization({
        verificationUri: `${baseUrl.origin}/connect`,
        expiresIn: "10m",
        interval: "2s",
        validateClient: (clientId) => clientId === WORKER_CLIENT_ID,
      }),
      apiKey({
        defaultPrefix: "tengen_",
        requireName: true,
        keyExpiration: { minExpiresIn: 1, maxExpiresIn: 365 },
        enableSessionForAPIKeys: false,
        rateLimit: { enabled: false },
      }),
    ],
  });
}

export async function createKey(
  auth: Auth,
  userId: string,
  permissions: Record<string, string[]>,
  name: string,
  expiresInDays: number | null = 365,
) {
  const created = await auth.api.createApiKey({
    body: {
      userId,
      name,
      permissions,
      expiresIn: expiresInDays ? expiresInDays * 24 * 60 * 60 : null,
    },
  });
  return {
    id: created.id,
    key: created.key,
    expires_at: created.expiresAt ?? null,
    permissions,
  };
}

export async function deviceTokenResponse(
  env: Env,
  auth: Auth,
  request: Request,
  response: Response,
): Promise<Response> {
  if (!response.ok) return response;
  const data = (await response.clone().json()) as { access_token?: string };
  if (!data?.access_token) return response;
  const ctx = await auth.$context;
  const session = await ctx.internalAdapter.findSession(data.access_token);
  if (!session) {
    return Response.json({ error: "access_denied" }, { status: 403 });
  }
  try {
    const profile = await getUserProfile(env.DB, session.user.id);
    if (!profile || profile.approval_status !== "approved") {
      return Response.json(
        {
          error: "access_denied",
          error_description: "Account is awaiting administrator approval",
        },
        { status: 403 },
      );
    }
    const key = await createKey(auth, session.user.id, profilePermissions(profile), "Tengen Worker CLI");
    await writeAudit(env.DB, session.user.id, "device.authorize", "apikey", key.id, {
      ip: request.headers.get("cf-connecting-ip"),
    });
    return Response.json({
      access_token: key.key,
      token_type: "Bearer",
      user: {
        id: session.user.id,
        email: session.user.email,
        name: profile.display_name,
      },
    });
  } finally {
    await ctx.internalAdapter.deleteSession(data.access_token);
  }
}

export async function authenticate(
  request: Request,
  env: Env,
  auth: Auth,
): Promise<Identity | Throttled | null> {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== null) {
    const token = authHeader.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!token) return null;
    const verified = await auth.api.verifyApiKey({ body: { key: token } });
    if (!verified.valid || !verified.key) {
      if (verified.error?.code === "RATE_LIMITED") {
        const details = (verified.error as { details?: { tryAgainIn?: number } }).details;
        return {
          retryAfter: Math.max(1, Math.ceil((details?.tryAgainIn ?? 60_000) / 1000)),
        };
      }
      return null;
    }
    const userRow = await env.DB.prepare(
      'SELECT id, email, name FROM "user" WHERE id = ?',
    )
      .bind(verified.key.referenceId)
      .first<{ id: string; email: string; name: string }>();
    if (!userRow) return null;
    const profile = await getUserProfile(env.DB, userRow.id);
    if (!profile) return null;
    return {
      id: userRow.id,
      email: userRow.email,
      name: profile.display_name || userRow.name,
      profile,
      allowedRoles: rolesForProfile(profile, verified.key.permissions),
      keyId: verified.key.id,
      keyName: verified.key.name ?? undefined,
      // 每次都看账号当前状态：降权或停用后，已发出的管理密钥立刻失效
      canManage:
        isAdminKey(verified.key.permissions) && profile.role === "admin" && profile.approval_status === "approved",
    };
  }

  if (
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    request.headers.get("origin") &&
    request.headers.get("origin") !== new URL(env.BETTER_AUTH_URL).origin
  ) {
    return null;
  }

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return null;
  const profile = await getUserProfile(env.DB, session.user.id);
  if (!profile) return null;
  return {
    id: session.user.id,
    email: session.user.email,
    name: profile.display_name || session.user.name,
    profile,
    allowedRoles: rolesForProfile(profile),
    canManage: profile.role === "admin",
  };
}
