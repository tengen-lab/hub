// 跨页面的少量界面状态。服务端数据全部在 TanStack Query 里，不放这里。
import { useSyncExternalStore } from "react";
import type { ReplayItem } from "./types";

interface Store<T> {
  get(): T;
  set(next: T): void;
  subscribe(fn: () => void): () => void;
}

export function createStore<T>(initial: T, onChange?: (v: T) => void): Store<T> {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      if (Object.is(next, value)) return;
      value = next;
      onChange?.(next);
      subs.forEach((f) => f());
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

export const useStore = <T>(store: Store<T>) => useSyncExternalStore(store.subscribe, store.get);

/** 示例数据只在本机开发时有，用来看有数据时的页面；线上构建里没有入口，也不打包。 */
export const demoMode = createStore(import.meta.env.DEV && sessionStorage.getItem("tengen-demo") === "1", (v) =>
  sessionStorage.setItem("tengen-demo", v ? "1" : "0"),
);

export const autoRefresh = createStore(true);

export type Theme = "auto" | "light" | "dark";
export const theme = createStore<Theme>((document.documentElement.dataset.theme as Theme) ?? "auto", (t) => {
  if (t === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = t;
  localStorage.setItem("tengen-theme", t);
});

export const replay = createStore<ReplayItem | null>(null);

const toastText = createStore("");
let toastTimer = 0;
export function toast(text: string) {
  toastText.set(text);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastText.set(""), 3600);
}
export const useToast = () => useStore(toastText);

/** 全站共用一个秒针，只有用到它的小组件会每秒更新。 */
const now = createStore(Date.now());
setInterval(() => now.set(Date.now()), 1000);
export const useNow = () => useStore(now);
