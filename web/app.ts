// 入口：路由、轮询、主题、示例模式、全局动作。
import { demoData, isDemoId } from "./demo";
import { closeTheater, openTheater } from "./theater";
import type { AuthMeta, Ctx, Me, Overview, RunDetail, View } from "./types";
import { agoText, api, errorText, tick } from "./util";
import { admin } from "./views/admin";
import { connect } from "./views/connect";
import { games } from "./views/games";
import { home } from "./views/home";
import { nodes } from "./views/nodes";
import { run } from "./views/run";

const POLL_MS = 5000;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

interface Route {
  view: View;
  nav: string;
  id: string;
  /** 示例模式只影响观测页；接入和管理始终是真实服务。 */
  live: boolean;
}

function routeOf(path: string): Route {
  const m = /^\/runs\/([^/]+)$/.exec(path);
  if (m) return { view: run, nav: "/", id: decodeURIComponent(m[1]), live: false };
  const at = (view: View, nav: string, live = false): Route => ({ view, nav, id: "", live });
  if (path === "/games") return at(games, path);
  if (path === "/nodes") return at(nodes, path);
  if (path === "/connect" || path === "/login") return at(connect, "/connect", true);
  if (path === "/admin") return at(admin, path, true);
  return at(home, "/");
}

const store = {
  real: null as Overview | null,
  me: undefined as Me | null | undefined,
  authMeta: null as AuthMeta | null,
  detail: null as RunDetail | null,
  detailError: "",
  demo: sessionStorage.getItem("tengen-demo") === "1",
  auto: true,
  updatedAt: 0,
  failed: false,
};
let route = routeOf(location.pathname);

const ctx: Ctx = {
  root: $("view"),
  get overview() {
    return store.demo && !route.live ? demoData().overview : store.real;
  },
  get real() {
    return store.real;
  },
  get me() {
    return store.me;
  },
  get authMeta() {
    return store.authMeta;
  },
  get detail() {
    return isDemoId(route.id) ? (demoData().details[route.id] ?? null) : store.detail;
  },
  get detailError() {
    return isDemoId(route.id) && !demoData().details[route.id] ? "没有这条示例训练线" : store.detailError;
  },
  get demo() {
    return store.demo && !route.live;
  },
  isAdmin: () => store.me?.user.role === "admin",
  demoDetail: (id) => demoData().details[id],
  replay: (item) => openTheater({ ...item, demo: ctx.demo }),
  toast,
  refresh,
};

// ---------------------------------------------------------------- 数据

async function loadOverview() {
  const res = await api<Overview>("/api/v1/dashboard/overview");
  store.failed = !res.ok;
  if (res.ok && res.data) {
    store.real = res.data;
    store.updatedAt = Date.now();
  }
}
async function loadMe() {
  const res = await api<Me>("/api/v1/me");
  // 断网或服务端出错时保留原登录状态，只有明确未登录才清空
  if (res.ok || res.status === 401) store.me = res.ok ? res.data : null;
  else if (store.me === undefined) store.me = null;
  if (!store.me) {
    const meta = await api<AuthMeta>("/api/v1/auth-meta");
    if (meta.ok) store.authMeta = meta.data;
  }
}
async function loadDetail() {
  const id = route.id;
  if (!id || isDemoId(id)) return;
  const res = await api<RunDetail>(`/api/v1/runs/${encodeURIComponent(id)}`);
  if (route.id !== id) return;
  if (res.ok) {
    store.detail = res.data;
    store.detailError = "";
  } else if (store.detail?.run.id !== id) {
    store.detailError = res.status === 404 ? "没有这条训练线，可能链接有误。" : errorText(res, "读取失败");
  }
}

async function refresh() {
  await Promise.all([loadOverview(), loadMe(), loadDetail()]);
  await render();
}

// ---------------------------------------------------------------- 绘制

/** 等页面更新完再返回：表单提交后要在新画好的表单里写结果。 */
async function render() {
  chrome();
  await route.view.update(ctx.root, ctx);
  tick();
}

function chrome() {
  document.querySelectorAll<HTMLAnchorElement>(".nav a[data-link]").forEach((a) => {
    const on = a.getAttribute("href") === route.nav;
    if (on) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  $("nav-admin").hidden = !ctx.isAdmin();
  const u = store.me?.user;
  const acc = $("account-link");
  acc.textContent = u ? u.name : "登录 / 注册";
  acc.title = u ? "查看账号、机器和 API Key" : "";
  const board = store.real?.summary.board_url;
  const bl = $<HTMLAnchorElement>("board-link");
  bl.hidden = !board;
  if (board) bl.href = board;

  const bar = $("demo-bar");
  bar.hidden = !store.demo;
  $("demo-text").textContent = route.live
    ? "示例预览已打开，但本页连接的是真实服务，操作会真的生效。"
    : "本页所有数字、公告和棋谱都是编造的演示数据，不是真实运行。";
  document.documentElement.toggleAttribute("data-demo", ctx.demo);
  $("demo-toggle").textContent = store.demo ? "退出示例预览" : "示例实况预览";
  $("poll").setAttribute("aria-pressed", String(store.auto));
  freshness();
}

function freshness() {
  const el = $("poll");
  el.classList.toggle("bad", store.failed);
  el.textContent = ctx.demo
    ? "示例数据，不刷新"
    : store.failed
      ? "连接中断，正在重试"
      : !store.auto
        ? "自动刷新已停"
        : store.updatedAt
          ? `${agoText(new Date(store.updatedAt).toISOString())}更新`
          : "正在连接";
}

function mountRoute() {
  document.title = `${route.view.title} · 天元`;
  route.view.mount(ctx.root, ctx, { id: route.id });
  void render();
}

function navigate(url: string, push = true) {
  const next = new URL(url, location.href);
  closeTheater();
  if (push) history.pushState(null, "", next);
  route.view.unmount?.();
  route = routeOf(next.pathname);
  if (route.id) setDemoFlag(isDemoId(route.id));
  store.detailError = "";
  mountRoute();
  if (push) {
    window.scrollTo(0, 0);
    ctx.root.focus({ preventScroll: true });
  }
  void refresh();
}

// ---------------------------------------------------------------- 示例模式 / 主题

function setDemoFlag(on: boolean) {
  store.demo = on;
  sessionStorage.setItem("tengen-demo", on ? "1" : "0");
}
function setDemo(on: boolean) {
  setDemoFlag(on);
  if (route.live) return void render();
  navigate(route.id ? "/" : location.pathname);
}

type Theme = "auto" | "light" | "dark";
function setTheme(t: Theme) {
  if (t === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = t;
  localStorage.setItem("tengen-theme", t);
  paintTheme();
}
function paintTheme() {
  const cur = document.documentElement.dataset.theme ?? "auto";
  document
    .querySelectorAll<HTMLElement>("[data-theme-set]")
    .forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeSet === cur)));
}

let toastTimer = 0;
function toast(text: string) {
  const el = $("toast");
  el.textContent = text;
  el.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("on"), 3600);
}

// ---------------------------------------------------------------- 事件

async function globalAction(name: string, el: HTMLElement) {
  if (name === "demo-on") setDemo(true);
  else if (name === "demo-off") setDemo(false);
  else if (name === "demo-toggle") setDemo(!store.demo);
  else if (name === "poll") {
    store.auto = !store.auto;
    if (store.auto) await refresh();
    else chrome();
  } else if (name === "copy") {
    const text = document.getElementById(el.dataset.target ?? "")?.textContent ?? "";
    try {
      await navigator.clipboard.writeText(text);
      el.textContent = "已复制";
      setTimeout(() => (el.textContent = "复制"), 1500);
    } catch {
      toast("浏览器不允许自动复制，请手动选中");
    }
  } else if (name === "replay-latest") {
    const s = ctx.overview?.latest_sample;
    if (s)
      ctx.replay({
        game: s.game,
        record: s.record,
        eyebrow: `第 ${s.milestone} 轮里程碑评测`,
        title: s.run_title,
      });
  } else if (name === "run-status") {
    const next = el.dataset.status ?? "";
    if (next === "archived" && !confirm("归档后不再出现在首页，档案和数据仍然保留。继续？")) return;
    const res = await api(`/api/v1/admin/runs/${encodeURIComponent(el.dataset.run ?? "")}`, {
      method: "PATCH",
      body: { status: next },
    });
    toast(
      res.ok
        ? ({ paused: "已暂停", active: "已恢复", archived: "已归档" }[next] ?? "已更新")
        : errorText(res, "操作失败"),
    );
    await refresh();
  }
}

document.addEventListener("click", async (ev) => {
  const target = ev.target as Element;
  const theme = target.closest<HTMLElement>("[data-theme-set]");
  if (theme) return setTheme(theme.dataset.themeSet as Theme);
  const act = target.closest<HTMLButtonElement>("[data-action]");
  if (act) {
    const name = act.dataset.action ?? "";
    if (await route.view.action?.(name, act, ctx)) return;
    return globalAction(name, act);
  }
  const link = target.closest<HTMLAnchorElement>("a[data-link]");
  if (link && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && ev.button === 0) {
    ev.preventDefault();
    navigate(link.href);
  }
});
document.addEventListener("change", (ev) => {
  const el = (ev.target as Element).closest<HTMLSelectElement>("[data-change]");
  if (el) route.view.change?.(el.dataset.change ?? "", el, ctx);
});
document.addEventListener("submit", async (ev) => {
  const form = ev.target as HTMLFormElement;
  if (!form.dataset.form) return;
  ev.preventDefault();
  const btn = form.querySelector<HTMLButtonElement>("button:not([type=button])");
  if (btn?.disabled) return;
  if (btn) btn.disabled = true;
  try {
    await route.view.submit?.(form.dataset.form, form, ctx);
  } finally {
    if (btn) btn.disabled = false;
  }
});
window.addEventListener("popstate", () => navigate(location.href, false));

setInterval(() => {
  tick();
  freshness();
}, 1000);
setInterval(() => {
  if (store.auto && !document.hidden && !ctx.demo) void refresh();
}, POLL_MS);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && store.auto && !ctx.demo) void refresh();
});

paintTheme();
if (route.id) setDemoFlag(isDemoId(route.id));
mountRoute();
void refresh();
