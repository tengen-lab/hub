import { applyD1Migrations, createExecutionContext, type D1Migration, reset, waitOnExecutionContext } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { afterEach, beforeEach } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";

export const ORIGIN = "http://127.0.0.1:8787";
export const PASSWORD = "tengen-strong-password-123";

const runtime = bindings as unknown as Env & { TEST_MIGRATIONS: D1Migration[] };

beforeEach(() => applyD1Migrations(runtime.DB, runtime.TEST_MIGRATIONS));
afterEach(() => reset());

export function createTestEnv(overrides: Partial<Env> = {}) {
  const env: Env = {
    DB: runtime.DB,
    ARTIFACT_BUCKET: runtime.ARTIFACT_BUCKET,
    RELEASES: runtime.RELEASES,
    ASSETS: {
      fetch: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    } as unknown as Fetcher,
    BETTER_AUTH_URL: ORIGIN,
    BETTER_AUTH_SECRET: "test-secret-for-tengen-hub-minimum-thirty-two-chars",
    ADMIN_EMAIL: "admin@tengen.local",
    BOOTSTRAP_FIRST_USER_ADMIN: "true",
    REQUIRE_EMAIL_VERIFICATION: "false",
    ...overrides,
  };

  const request = async (
    path: string,
    options: {
      body?: unknown;
      rawBody?: ArrayBuffer;
      key?: string;
      cookie?: string;
      method?: string;
      headers?: Record<string, string>;
    } = {},
  ) => {
    const { body, rawBody, key, cookie, method, headers } = options;
    const finalMethod = method ?? (body === undefined && rawBody === undefined ? "GET" : "POST");
    // Stateful API assertions read the origin. Cache hits are measured separately with consecutive public GETs.
    if (finalMethod === "GET" && /^\/api\/v1\/(dashboard\/overview|auth-meta|runs\/|games)/.test(path)) {
      await (await caches.open("hub-public-v3")).delete(new URL(path, ORIGIN).href);
    }
    const execution = createExecutionContext();
    const response = await worker.fetch(
      new Request(new URL(path, ORIGIN), {
        method: finalMethod,
        headers: {
          origin: ORIGIN,
          "cf-connecting-ip": "127.0.0.1",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(cookie ? { cookie } : {}),
          ...headers,
        },
        body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
      }),
      env, execution,
    );
    await waitOnExecutionContext(execution);
    return response;
  };

  const signupAndLogin = async (
    email: string,
    opts: { name?: string; inviteCode?: string } = {},
  ) => {
    const signRes = await request("/api/auth/sign-up/email", {
      headers: opts.inviteCode ? { "x-tengen-invite-code": opts.inviteCode } : undefined,
      body: { email, password: PASSWORD, name: opts.name || email.split("@")[0] },
    });
    if (!signRes.ok) {
      throw new Error(`Signup ${email} failed (${signRes.status}): ${await signRes.text()}`);
    }
    const loginRes = await request("/api/auth/sign-in/email", {
      body: { email, password: PASSWORD },
    });
    if (!loginRes.ok) {
      throw new Error(`Login ${email} failed (${loginRes.status}): ${await loginRes.text()}`);
    }
    const cookie = loginRes.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const meRes = await request("/api/v1/me", { cookie });
    const me = (await meRes.json()) as { user: { id: string; role: string; approval_status: string; can_learn: boolean } };
    return { cookie, user: me.user };
  };

  return { env, request, signupAndLogin };
}

export interface TestNode {
  key: string;
  nodeId: string;
  sessions?: import("../src/checkpoints").LiveSession[];
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export const sha256 = async (text: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

type Ctx = Pick<ReturnType<typeof createTestEnv>, "request">;

export async function requestUpload(ctx: Ctx, node: TestNode, leaseId: string, kind: string, content: string, extra = {}) {
  return ctx.request(`/api/v1/tasks/${leaseId}/uploads`, {
    key: node.key,
    body: { node_id: node.nodeId, kind, size_bytes: new TextEncoder().encode(content).length, sha256: await sha256(content), ...extra },
  });
}

/** 按领到的链接原样上传。 */
export function putBlob(ctx: Ctx, grant: { url: string; headers: Record<string, string> }, content: string) {
  const url = new URL(grant.url);
  const rawBody = new TextEncoder().encode(content).slice().buffer;
  return ctx.request(url.pathname + url.search, { method: "PUT", headers: grant.headers, rawBody });
}

export async function upload(ctx: Ctx, node: TestNode, leaseId: string, kind: string, content: string) {
  const res = await requestUpload(ctx, node, leaseId, kind, content);
  if (res.status !== 201) throw new Error(`upload grant failed (${res.status}): ${await res.text()}`);
  const put = await putBlob(ctx, await res.json(), content);
  if (put.status !== 200) throw new Error(`upload failed (${put.status}): ${await put.text()}`);
}
