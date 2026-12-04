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
import { queryClient } from "./api";
import { Home } from "./pages/home";
import { NotFound, Shell } from "./shell";

const root = createRootRoute({ component: Shell, notFoundComponent: NotFound });

const connect = () => lazyRouteComponent(() => import("./pages/connect"), "Connect");
const connectSearch = (s: Record<string, unknown>): { user_code?: string; token?: string; error?: string } => ({
  ...(typeof s.user_code === "string" ? { user_code: s.user_code } : {}),
  ...(typeof s.token === "string" ? { token: s.token } : {}),
  ...(typeof s.error === "string" ? { error: s.error } : {}),
});

interface GamesSearch {
  game?: string;
  kind?: "checkpoints";
  result?: "win" | "draw" | "loss";
  ending?: "board";
  opponent?: string;
  page?: string;
}

const routeTree = root.addChildren([
  createRoute({ getParentRoute: () => root, path: "/", component: Home }),
  createRoute({
    getParentRoute: () => root,
    path: "/runs/$id",
    component: lazyRouteComponent(() => import("./pages/run"), "RunPage"),
    validateSearch: (s: Record<string, unknown>): { tab?: "train" | "games" | "usage" } =>
      s.tab === "train" || s.tab === "games" || s.tab === "usage" ? { tab: s.tab } : {},
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/ladder",
    component: lazyRouteComponent(() => import("./pages/ladder"), "LadderPage"),
    validateSearch: (s: Record<string, unknown>): { view?: "internal"; pool?: string } => ({
      ...(s.view === "internal" ? { view: "internal" } : {}),
      ...(typeof s.pool === "string" ? { pool: s.pool } : {}),
    }),
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/games",
    component: lazyRouteComponent(() => import("./pages/games"), "Games"),
    validateSearch: (s: Record<string, unknown>): GamesSearch => ({
      ...(typeof s.game === "string" ? { game: s.game } : {}),
      ...(s.kind === "checkpoints" ? { kind: s.kind } : {}),
      ...(s.result === "win" || s.result === "draw" || s.result === "loss" ? { result: s.result } : {}),
      ...(s.ending === "board" ? { ending: s.ending } : {}),
      ...(typeof s.opponent === "string" ? { opponent: s.opponent } : {}),
      ...(Number(s.page) > 1 ? { page: String(Math.floor(Number(s.page))) } : {}),
    }),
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
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/connect",
    component: connect(),
    validateSearch: connectSearch,
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/login",
    component: connect(),
    validateSearch: connectSearch,
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/admin",
    component: lazyRouteComponent(() => import("./pages/admin"), "Admin"),
  }),
]);

const router = createRouter({
  routeTree,
  scrollRestoration: true,
  defaultPreload: "intent",
  // 默认会把查询参数当 JSON 解析，授权码 12345678 或 12E45678 会变成数字；这里一律按字符串处理
  parseSearch: parseSearchWith((v) => v),
  stringifySearch: stringifySearchWith(String),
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
