// 版本错位保护：网页记着自己的构建号，接口响应头带着服务器当前的构建号。
// 服务器更新了，下次换页时整页重载拿新网页；切到别的标签页时在后台重载；页眉也提示一下。
// 只认比自己新的构建号：边缘缓存里的旧响应、灰度时的旧版本都不会触发。
import { createStore, useStore } from "./store";

export const BUILD = typeof __HUB_BUILD__ === "string" ? __HUB_BUILD__ : "0";

const newer = createStore(false);
export const useNewBuild = () => useStore(newer);
export const hasNewBuild = () => newer.get();

export function noteServerBuild(server: string | null) {
  if (BUILD === "0" || !server || !(Number(server) > Number(BUILD))) return;
  newer.set(true);
}

/** 接入页、管理页上可能有填了一半的表单，不自动重载。 */
const KEEP = ["/connect", "/login", "/admin"];
export const mayReload = (path: string) => !KEEP.includes(path);

/** 动态加载的页面代码找不到时（旧网页要的文件新部署里没有了）重载一次；十秒内不重复，免得来回刷。 */
export function reloadOnce() {
  const last = Number(sessionStorage.getItem("tengen-reload") ?? 0);
  if (Date.now() - last < 10_000) return false;
  sessionStorage.setItem("tengen-reload", String(Date.now()));
  location.reload();
  return true;
}
