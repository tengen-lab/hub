import { QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  parseSearchWith,
  RouterProvider,
  stringifySearchWith,
} from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { type LibrarySearch, queryClient } from "./api";
import { hasNewBuild, mayReload, reloadOnce } from "./build";
import { ADMIN_TABS, type AdminTab, adminLoader, connectLoader, gamesLoader, ladderLoader, overviewLoader, runLoader } from "./loaders";
import { Home } from "./pages/home";
import { NotFound, Shell } from "./shell";
import { PagePending } from "./ui";

const root = createRootRoute({ component: Shell, notFoundComponent: NotFound });

const connect = () => lazyRouteComponent(() => import("./pages/connect"), "Connect");
const connectSearch = (s: Record<string, unknown>): { user_code?: string; token?: string; error?: string } => ({
  ...(typeof s.user_code === "string" ? { user_code: s.user_code } : {}),
  ...(typeof s.token === "string" ? { token: s.token } : {}),
  ...(typeof s.error === "string" ? { error: s.error } : {}),
});

const gamesSearch = (s: Record<string, unknown>): LibrarySearch => ({
  ...(typeof s.game === "string" ? { game: s.game } : {}),
  ...(s.kind === "checkpoints" ? { kind: s.kind } : {}),
  ...(s.result === "win" || s.result === "draw" || s.result === "loss" ? { result: s.result } : {}),
  ...(s.ending === "board" ? { ending: s.ending } : {}),
  ...(typeof s.opponent === "string" ? { opponent: s.opponent } : {}),
  ...(Number(s.page) > 1 ? { page: String(Math.floor(Number(s.page))) } : {}),
});

const routeTree = root.addChildren([
  createRoute({ getParentRoute: () => root, path: "/", component: Home, loader: overviewLoader }),
  createRoute({
    getParentRoute: () => root,
    path: "/runs/$id",
    component: lazyRouteComponent(() => import("./pages/run"), "RunPage"),
    loader: ({ params, location }) => runLoader(params.id, (location.search as { tab?: string }).tab),
    validateSearch: (s: Record<string, unknown>): { tab?: "train" | "games" | "usage" } =>
      s.tab === "train" || s.tab === "games" || s.tab === "usage" ? { tab: s.tab } : {},
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/ladder",
    component: lazyRouteComponent(() => import("./pages/ladder"), "LadderPage"),
    loader: ladderLoader,
    validateSearch: (s: Record<string, unknown>): { view?: "internal"; pool?: string } => ({
      ...(s.view === "internal" ? { view: "internal" } : {}),
      ...(typeof s.pool === "string" ? { pool: s.pool } : {}),
    }),
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/games",
    component: lazyRouteComponent(() => import("./pages/games"), "Games"),
    validateSearch: gamesSearch,
    // 不用 loaderDeps：换筛选条件时不挡着按钮，列表照旧先变淡再换
    loader: ({ location }) => gamesLoader(gamesSearch(location.search as Record<string, unknown>)),
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/guide",
    component: lazyRouteComponent(() => import("./pages/guide"), "Guide"),
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/nodes",
    component: lazyRouteComponent(() => import("./pages/nodes"), "Nodes"),
    loader: overviewLoader,
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/connect",
    component: connect(),
    validateSearch: connectSearch,
    loader: connectLoader,
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/login",
    component: connect(),
    validateSearch: connectSearch,
    loader: connectLoader,
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/admin",
    component: lazyRouteComponent(() => import("./pages/admin"), "Admin"),
    validateSearch: (s: Record<string, unknown>): { tab?: AdminTab } =>
      ADMIN_TABS.includes(s.tab as AdminTab) ? { tab: s.tab as AdminTab } : {},
    loader: ({ location }) => adminLoader((location.search as { tab?: AdminTab }).tab),
  }),
]);

const router = createRouter({
  routeTree,
  scrollRestoration: true,
  defaultPreload: "intent",
  // 数据新不新交给 TanStack Query 判断，路由每次预取都调用 loader
  defaultPreloadStaleTime: 0,
  // 数据一秒内到不了才换成“正在加载”，在这之前旧页面留着，页眉下有一条进度线
  defaultPendingComponent: PagePending,
  // 换页时正文淡出淡入；同一页里换标签、筛选、翻页不做，免得每点一下都要等动画
  defaultViewTransition:
    typeof CSS !== "undefined" && CSS.supports("selector(:active-view-transition-type(a))")
      ? // 页面滚动过时，旧画面会被贴到新正文的位置（看着像先跳回顶部），这时旧的直接撤掉，只让新的晕开
        { types: ({ pathChanged }) => (pathChanged ? (scrollY > 0 ? ["page", "scrolled"] : ["page"]) : false) }
      : false,
  // 默认会把查询参数当 JSON 解析，授权码 12345678 或 12E45678 会变成数字；这里一律按字符串处理
  parseSearch: parseSearchWith((v) => v),
  stringifySearch: stringifySearchWith(String),
});

// 服务器已换了新版本：下次换页整页重载，拿到和服务器配套的新网页
router.subscribe("onBeforeNavigate", (e) => {
  if (hasNewBuild() && e.pathChanged && mayReload(e.toLocation.pathname)) location.assign(e.toLocation.href);
});
// 切到别的标签页时在后台重载，回来就是新版本
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && hasNewBuild() && mayReload(location.pathname)) location.reload();
});
// 旧网页要的页面代码在新部署里没有了（Vite 官方建议的处理）：重载一次
window.addEventListener("vite:preloadError", (e) => {
  if (reloadOnce()) e.preventDefault();
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
