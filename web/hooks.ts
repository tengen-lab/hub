import { useQuery } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { useEffect } from "react";
import { meQuery, overviewQuery, POLL_MS } from "./api";
import { demoData } from "./demo";
import { autoRefresh, demoMode, useStore } from "./store";

const LIVE_PAGES = ["/connect", "/login", "/admin"];

/** 接入页和管理页始终连真实服务，不受示例模式影响。 */
export function useDemo() {
  const on = useStore(demoMode);
  const path = useLocation({ select: (l) => l.pathname });
  return on && !LIVE_PAGES.includes(path);
}

/** 页面不可见时 TanStack Query 会自动停止轮询；看示例时也不轮询。 */
export function usePoll(): number | false {
  const auto = useStore(autoRefresh);
  const demo = useDemo();
  return auto && !demo && POLL_MS;
}

export const useRealOverview = () => useQuery({ ...overviewQuery, refetchInterval: usePoll() });

/** 观测页用：示例模式下返回示例数据，绝不与真实数据混排。 */
export function useOverview() {
  const demo = useDemo();
  const real = useRealOverview();
  if (import.meta.env.DEV && demo) return { demo, overview: demoData().overview, error: null };
  return { demo: false, overview: real.data, error: real.error };
}

export function useMe() {
  const connect = useLocation({ select: (l) => l.pathname === "/connect" });
  const poll = usePoll();
  const { data } = useQuery({ ...meQuery, staleTime: Infinity, refetchInterval: (q) =>
    connect && (new URLSearchParams(location.search).has("user_code") || q.state.data?.user.approval_status === "pending") ? poll : false });
  return { me: data, isAdmin: data?.user.role === "admin" };
}

export function useTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · 天元`;
  }, [title]);
}
