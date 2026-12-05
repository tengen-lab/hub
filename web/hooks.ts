import { type QueryKey, useInfiniteQuery, useQuery, type UseQueryOptions } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { meQuery, overviewQuery, POLL_MS, queryClient, roundGamesQuery, roundsQuery, runGamesQuery, runTimingQuery } from "./api";
import { demoData, isDemoId } from "./demo";
import { autoRefresh, demoMode, useStore } from "./store";
import { fill } from "./training";
import type { ZoomMetric } from "./types";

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
  const { data, error } = useQuery({ ...meQuery, staleTime: Infinity, refetchInterval: (q) =>
    connect && (new URLSearchParams(location.search).has("user_code") || q.state.data?.user.approval_status === "pending") ? poll : false });
  return { me: data, isAdmin: data?.user.role === "admin", error };
}

/**
 * 曲线图放大到哪几轮，以及补齐了这一段的每轮数据。
 * rows 是手上抽样过的各轮，pick 从放大接口的一轮里取出同样形状的一行（要是模块级函数，免得每次重算）。
 */
export function useZoom<T extends { round: number }>(id: string, rows: T[], pick: (m: ZoomMetric) => T | null) {
  const [rounds, setRounds] = useState<readonly [number, number] | null>(null);
  const [from, to] = rounds ?? [0, 0];
  const sparse = rounds !== null && rows.filter((m) => m.round >= from && m.round <= to).length <= to - from;
  const { data } = useQuery({ ...roundsQuery(id, from, to), enabled: sparse && !isDemoId(id) });
  const part = sparse ? data?.metrics : undefined;
  const metrics = useMemo(() => (part ? fill(rows, part.flatMap((m) => pick(m) ?? [])) : rows), [rows, part, pick]);
  return { rounds, setRounds, metrics };
}

/**
 * 档案之外按标签另取的数据，只在用到它的标签打开时轮询。
 * 示例档案不连服务，demo 给示例数据；调用处要写成 import.meta.env.DEV && … 的形式，线上构建才不会打包示例数据。
 */
function useRunPart<T, K extends QueryKey>(options: UseQueryOptions<T, Error, T, K>, demo: { data: T | undefined } | null, poll: boolean) {
  const interval = usePoll();
  const q = useQuery({ ...options, enabled: !demo, refetchInterval: poll && interval });
  if (demo) return { data: demo.data, error: null, isPending: false };
  return { data: q.data, error: q.error, isPending: q.isPending };
}

export const useRunTiming = (id: string) =>
  useRunPart(runTimingQuery(id), import.meta.env.DEV && isDemoId(id) ? { data: demoData().timing[id] } : null, true);
/**
 * 整条线的样局，从新到旧分页，滚到底再取下一页。样局只在评测完成时才会变，不按 30 秒轮询：
 * done 是档案里已完成评测的标记（档案本身照常轮询），它变了才重取。
 */
export function useRunGames(id: string, done: string) {
  const demo = import.meta.env.DEV && isDemoId(id);
  const q = useInfiniteQuery({ ...runGamesQuery(id), enabled: !demo });
  const seen = useRef(done);
  useEffect(() => {
    if (seen.current === done) return;
    seen.current = done;
    void queryClient.invalidateQueries({ queryKey: runGamesQuery(id).queryKey, exact: true });
  }, [id, done]);
  if (import.meta.env.DEV && demo) {
    const rounds = [...(demoData().games[id]?.rounds ?? [])].sort((a, b) => b.milestone - a.milestone);
    return { rounds, error: null, isPending: false, hasMore: false, loadMore: () => {}, loadingMore: false };
  }
  return {
    rounds: q.data?.pages.flatMap((p) => p.rounds),
    error: q.error,
    isPending: q.isPending,
    hasMore: q.hasNextPage,
    loadMore: () => void (q.hasNextPage && !q.isFetchingNextPage && q.fetchNextPage()),
    loadingMore: q.isFetchingNextPage,
  };
}
/** 一轮评测完成后样局不再变，不轮询。 */
export const useRoundGames = (id: string, milestone: number) =>
  useRunPart(roundGamesQuery(id, milestone), import.meta.env.DEV && isDemoId(id)
    ? { data: { rounds: demoData().games[id]?.rounds.filter((r) => r.milestone === milestone) ?? [] } } : null, false);

export function useTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · 天元`;
  }, [title]);
}
