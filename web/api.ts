// 请求、错误文案与 TanStack Query 查询定义。
import { infiniteQueryOptions, keepPreviousData, MutationCache, QueryClient, queryOptions } from "@tanstack/react-query";
import { noteServerBuild } from "./build";
import type { AdminState, AuditEntry, AuthMeta, LadderTiers, StorageOverview, GameLibrary, LadderGame, Me, Overview, PublicLadder, RunDetail, RunGames, RunGamesPage, RunTiming, ZoomMetric } from "./types";

export const POLL_MS = 30_000;

/** 业务错误的各种写法：Better Auth 用 code/message，设备授权用 error_description，本站接口用 error。 */
interface ErrorBody {
  code?: string;
  error?: string;
  error_description?: string;
  message?: string;
}

const ERRORS: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "邮箱或密码错误",
  USER_ALREADY_EXISTS: "该邮箱已注册，请直接登录",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "该邮箱已注册，请直接登录",
  PASSWORD_TOO_SHORT: "密码至少 8 位",
  INVALID_EMAIL: "邮箱格式不正确",
  EMAIL_NOT_VERIFIED: "邮箱尚未验证，请先打开验证邮件中的链接",
  INVITE_REQUIRED: "当前需要有效邀请码才能注册，请检查邀请码",
  "Invalid or exhausted invite code": "邀请码无效、过期或已用完",
  "Only accounts awaiting approval can redeem an invite": "只有等待审批的账号可以使用邀请码",
  "Account not yet approved": "账号尚未通过审批",
  invalid_request: "授权码不存在，请回终端核对",
  expired_token: "授权码已过期，请在终端重新执行 tengen login",
  access_denied: "没有权限授权这台机器",
  archived_run_unrecoverable: "恢复所需文件已删除，这条线不能再接着训练",
  storage_cleanup_in_progress: "文件正在清理",
  unauthorized: "请先登录",
  admin_required: "需要管理员权限",
  target_rounds_already_reached: "目标轮数要大于已经训到的轮数",
  learner_client_upgrade_required: "学习机器的客户端太旧，升级后才能热改这几项",
  verification_gate_open: "自动停用总闸还开着，先在待办里恢复",
  import_pending: "导入的文件还没传完，暂时不能恢复",
  gate_not_open: "自动停用没有暂停",
  evaluation_not_blocked: "这次评测已经不在等待批准",
  evaluation_not_disputed: "这次评测已经不在争议中",
  account_not_held: "这个账号没有被校验限制",
  unknown_game: "没有这个棋种",
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ErrorBody,
  ) {
    super(
      status === 0
        ? "网络连接失败，请稍后再试"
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
      cache: "no-store",
      method: opts.method ?? (hasBody ? "POST" : "GET"),
      headers: { ...(hasBody ? { "content-type": "application/json" } : {}), ...opts.headers },
      body: hasBody ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError(0, {});
  }
  noteServerBuild(res.headers.get("x-hub-build"));
  const data = (await res.json().catch(() => null)) as T;
  if (!res.ok) throw new ApiError(res.status, (data ?? {}) as ErrorBody);
  return data;
}

/** 任何写操作成功后，等所有数据刷新完再结束，界面不会先报成功再跳变。 */
export const queryClient: QueryClient = new QueryClient({
  defaultOptions: {
    // 默认断网时会静默挂起请求：状态栏不提示，按钮一直转。always 让它立刻失败并显示“网络不通”
    queries: { retry: 1, refetchOnWindowFocus: "always", staleTime: 30_000, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
  mutationCache: new MutationCache({ onSuccess: () => queryClient.invalidateQueries() }),
});

export const overviewQuery = queryOptions({
  queryKey: ["overview"],
  queryFn: () => api<Overview>("/api/v1/dashboard/overview"),
});

/** 有公开天梯的棋种。新棋种的对局机开始上传后加在这里。 */
export const PUBLIC_LADDER_GAME = "xiangqi";

/** null 表示这个棋种还没有公开天梯。 */
export const ladderQuery = (game: string) =>
  queryOptions({
    queryKey: ["ladder", game],
    queryFn: async () => {
      try {
        return await api<PublicLadder>(`/api/v1/ladder/${encodeURIComponent(game)}`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
  });

export const ladderGamesQuery = (a: string, b: string) =>
  queryOptions({
    queryKey: ["ladder-games", a, b],
    queryFn: async () =>
      (await api<{ games: LadderGame[] }>(`/api/v1/ladder/games/${encodeURIComponent(a)}/${encodeURIComponent(b)}`)).games,
  });

/** 网址里的棋谱库筛选条件，原样是字符串。 */
export interface LibrarySearch {
  game?: string;
  kind?: "checkpoints";
  result?: "win" | "draw" | "loss";
  ending?: "board";
  opponent?: string;
  page?: string;
}

/** 有评测完成的训练线的棋种才有棋谱库，象棋排第一。 */
export const libraryGames = (runs: Overview["runs"]) =>
  [...new Set(runs.filter((r) => r.ratings.some((e) => e.status === "completed")).map((r) => r.game))].sort(
    (a, b) => Number(b === "xiangqi") - Number(a === "xiangqi"),
  );

export const libraryFilter = (search: LibrarySearch, games: string[]): LibraryFilter => ({
  game: games.includes(search.game ?? "") ? search.game! : games[0],
  kind: search.kind ?? "rivals",
  result: search.result ?? "all",
  ending: search.ending ?? "all",
  opponent: search.opponent ?? "all",
  page: Number(search.page ?? 1),
});

export interface LibraryFilter {
  game: string;
  kind: "rivals" | "checkpoints";
  result: "all" | "win" | "draw" | "loss";
  /** board 只看将死、困毙 */
  ending: "all" | "board";
  opponent: string;
  page: number;
}
export const libraryQuery = ({ game, kind, result, ending, opponent, page }: LibraryFilter) =>
  queryOptions({
    queryKey: ["library", game, kind, result, ending, opponent, page],
    queryFn: () => api<GameLibrary>(`/api/v1/ladder/library/${[game, kind, result, ending, opponent, page].map(encodeURIComponent).join("/")}`),
    placeholderData: keepPreviousData,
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

/** 放大到某几轮时，取这一段的每一轮。在放大的图里再放大，先用手上的数据画。 */
export const roundsQuery = (id: string, from: number, to: number) =>
  queryOptions({
    queryKey: ["run-rounds", id, from, to],
    queryFn: () => api<{ metrics: ZoomMetric[] }>(`/api/v1/runs/${encodeURIComponent(id)}/metrics/${from}/${to}`),
    placeholderData: keepPreviousData,
  });

/** 每轮用时和机器速度，只有资源页用，打开资源页才取。 */
export const runTimingQuery = (id: string) =>
  queryOptions({
    queryKey: ["run", id, "timing"],
    queryFn: () => api<RunTiming>(`/api/v1/runs/${encodeURIComponent(id)}/timing`),
  });

/** 整条线的评测样局，打开棋谱页才取，从新到旧每页 8 轮，滚到底再取下一页。 */
export const runGamesQuery = (id: string) =>
  infiniteQueryOptions({
    queryKey: ["run", id, "games"],
    queryFn: ({ pageParam }) =>
      api<RunGamesPage>(`/api/v1/runs/${encodeURIComponent(id)}/games${pageParam === null ? "" : `/before/${pageParam}`}`),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.next ?? undefined,
  });

/** 棋力页选中的那一轮的样局。棋谱页已经取到这一轮就直接用。 */
export const roundGamesQuery = (id: string, milestone: number) =>
  queryOptions({
    queryKey: ["run", id, "games", milestone],
    queryFn: () => api<RunGames>(`/api/v1/runs/${encodeURIComponent(id)}/games/${milestone}`),
    initialData: () => {
      const all = queryClient.getQueryData(runGamesQuery(id).queryKey);
      const rounds = all?.pages.flatMap((p) => p.rounds).filter((r) => r.milestone === milestone);
      // 棋谱页还没翻到这一轮时不当作空，照常去取
      return rounds?.length ? { rounds } : undefined;
    },
    initialDataUpdatedAt: () => queryClient.getQueryState(runGamesQuery(id).queryKey)?.dataUpdatedAt,
  });

export const adminQuery = queryOptions({
  queryKey: ["admin"],
  queryFn: () => api<AdminState>("/api/v1/admin/state"),
});

/** 存储用量要扫全部文件，不轮询；打开存储页时缓存超过半分钟才重取。 */
export const adminStorageQuery = queryOptions({
  queryKey: ["admin-storage"],
  queryFn: () => api<StorageOverview>("/api/v1/admin/storage"),
});

export const AUDIT_PAGE = 50;
/** 操作记录从新到旧，每页 50 条，翻页把上一页最后一条的 id 传给 before。 */
export const adminAuditQuery = infiniteQueryOptions({
  queryKey: ["admin-audit"],
  queryFn: ({ pageParam }) =>
    api<{ entries: AuditEntry[] }>(`/api/v1/admin/audit?limit=${AUDIT_PAGE}${pageParam === null ? "" : `&before=${pageParam}`}`),
  initialPageParam: null as number | null,
  getNextPageParam: (last) => (last.entries.length === AUDIT_PAGE ? last.entries.at(-1)!.id : undefined),
});

/**
 * 管理状态里没有机器的角色限制，只能从最近的操作记录里找每台机器最后一次设置。
 * 早于最近 200 条的设置找不到。
 */
export const nodeRolesQuery = queryOptions({
  queryKey: ["admin-audit", "node-roles"],
  queryFn: async () => {
    const { entries } = await api<{ entries: AuditEntry[] }>("/api/v1/admin/audit?limit=200");
    const roles = new Map<string, { roles: string[] | null; at: string }>();
    for (const e of entries) {
      if (e.action !== "admin.node.roles" || !e.target_id || roles.has(e.target_id)) continue;
      const detail = JSON.parse(e.detail_json ?? "{}") as { roles?: string[] | null };
      roles.set(e.target_id, { roles: detail.roles ?? null, at: e.created_at });
    }
    return roles;
  },
});

export const ladderTiersQuery = (game: string) =>
  queryOptions({
    queryKey: ["admin-tiers", game],
    queryFn: () => api<LadderTiers>(`/api/v1/admin/ladder/${encodeURIComponent(game)}/tiers`),
  });
