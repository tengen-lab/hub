import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";

export const ORIGIN = "http://127.0.0.1:8787";
export const PASSWORD = "tengen-strong-password-123";

export function createTestEnv(overrides: Partial<Env> = {}) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").sort()) {
    sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  }

  class Statement {
    values: (string | number | null)[] = [];
    constructor(readonly sql: string) {}
    bind(...values: (string | number | null)[]) {
      this.values = values;
      return this;
    }
    execute() {
      const results = sqlite.prepare(this.sql).all(...this.values);
      const meta = sqlite
        .prepare("SELECT changes() AS changes, last_insert_rowid() AS last_row_id")
        .get();
      return { success: true, results, meta };
    }
    async all() {
      return this.execute();
    }
    async first() {
      return sqlite.prepare(this.sql).get(...this.values) ?? null;
    }
    async run() {
      const result = sqlite.prepare(this.sql).run(...this.values);
      return {
        success: true,
        meta: {
          changes: Number(result.changes),
          last_row_id: Number(result.lastInsertRowid),
        },
      };
    }
  }

  const database = {
    prepare: (sql: string) => new Statement(sql),
    exec: async (sql: string) => sqlite.exec(sql),
    batch: vi.fn(async (statements: Statement[]) => {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((s) => s.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    }),
  };

  const objects = new Map<string, ArrayBuffer>();
  const bucket = {
    put: vi.fn(async (key: string, value: ArrayBuffer) => {
      objects.set(key, value);
    }),
    get: vi.fn(async (key: string) =>
      objects.has(key) ? { body: objects.get(key), size: objects.get(key)!.byteLength } : null,
    ),
    head: vi.fn(async (key: string) =>
      objects.has(key) ? { key, size: objects.get(key)!.byteLength } : null,
    ),
    delete: vi.fn(async (keys: string | string[]) => {
      for (const k of [keys].flat()) objects.delete(k);
    }),
  };

  const env: Env = {
    DB: database as unknown as D1Database,
    ARTIFACT_BUCKET: bucket as unknown as R2Bucket,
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

  const request = (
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
    return worker.fetch(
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
      env,
    );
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

  return { env, sqlite, objects, request, signupAndLogin };
}
