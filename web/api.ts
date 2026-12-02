// 请求、错误文案与 TanStack Query 查询定义。
import { MutationCache, QueryClient, queryOptions } from "@tanstack/react-query";
import type { AdminState, AuthMeta, Me, Overview, RunDetail } from "./types";

export const POLL_MS = 5000;

/** 业务错误的各种写法：Better Auth 用 code/message，设备授权用 error_description，本站接口用 error。 */
interface ErrorBody {
  code?: string;
  error?: string;
  error_description?: string;
  message?: string;
}

const ERRORS: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "邮箱或密码不对",
  USER_ALREADY_EXISTS: "这个邮箱已经注册过，请直接登录",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "这个邮箱已经注册过，请直接登录",
  PASSWORD_TOO_SHORT: "密码至少 8 位",
  INVALID_EMAIL: "邮箱格式不对",
  EMAIL_NOT_VERIFIED: "邮箱还没有验证，请先点开验证邮件里的链接",
  INVITE_REQUIRED: "当前只接受持有效邀请码的注册，请检查邀请码",
  "Invalid or exhausted invite code": "邀请码无效、过期或已用完",
  "Account not yet approved": "账号还没有通过审批",
  invalid_request: "授权码不存在，请回终端核对",
  expired_token: "授权码已过期，请在终端重新执行 tengen login",
  access_denied: "没有权限授权这台设备",
  unauthorized: "请先登录",
  admin_required: "需要管理员权限",
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ErrorBody,
  ) {
    super(
      status === 0
        ? "网络不通，请稍后再试"
        : ERRORS[body.code ?? ""] ||
            ERRORS[body.error ?? ""] ||
            body.error_description ||
            body.message ||
            body.error ||
            `请求失败（${status}）`,
    );
  }
}

export async function api<T = unknown>(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<T> {
  const hasBody = opts.body !== undefined;
  let res: Response;
  try {
    res = await fetch(url, {
      credentials: "include",
      method: opts.method ?? (hasBody ? "POST" : "GET"),
      headers: { ...(hasBody ? { "content-type": "application/json" } : {}), ...opts.headers },
      body: hasBody ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError(0, {});
  }
  const data = (await res.json().catch(() => null)) as T;
  if (!res.ok) throw new ApiError(res.status, (data ?? {}) as ErrorBody);
  return data;
}

/** 任何写操作成功后，等所有数据刷新完再结束，界面不会先报成功再跳变。 */
export const queryClient: QueryClient = new QueryClient({
  defaultOptions: {
    // 默认断网时会静默挂起请求：状态栏不提示，按钮一直转。always 让它立刻失败并显示“网络不通”
    queries: { retry: 1, staleTime: 2000, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
  mutationCache: new MutationCache({ onSuccess: () => queryClient.invalidateQueries() }),
});

export const overviewQuery = queryOptions({
  queryKey: ["overview"],
  queryFn: () => api<Overview>("/api/v1/dashboard/overview"),
});

/** null 表示未登录。断网或服务端出错时抛错，保留原来的登录状态。 */
export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async () => {
    try {
      return await api<Me>("/api/v1/me");
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return null;
      throw e;
    }
  },
});

export const authMetaQuery = queryOptions({
  queryKey: ["auth-meta"],
  queryFn: () => api<AuthMeta>("/api/v1/auth-meta"),
});

export const runQuery = (id: string) =>
  queryOptions({
    queryKey: ["run", id],
    queryFn: () => api<RunDetail>(`/api/v1/runs/${encodeURIComponent(id)}`),
  });

export const adminQuery = queryOptions({
  queryKey: ["admin"],
  queryFn: () => api<AdminState>("/api/v1/admin/state"),
});
