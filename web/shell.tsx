// 页眉、示例横幅、页脚和回放窗口。
import { Link, Outlet, useLocation, useRouterState } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { queryClient } from "./api";
import { Theater } from "./components/theater";
import { GlyphDefs } from "./components/board";
import { agoText } from "./format";
import { useDemo, useMe, useRealOverview } from "./hooks";
import { useNewBuild } from "./build";
import { markBooted } from "./loaders";
import { autoRefresh, demoMode, replay, theme, useNow, useStore, useToast } from "./store";

const NAV = [
  ["/", "实况"],
  ["/ladder", "天梯"],
  ["/games", "棋谱"],
  ["/nodes", "算力"],
  ["/connect", "接入"],
] as const;

const sectionOf = (path: string) => (path.startsWith("/runs/") ? "/" : path === "/login" ? "/connect" : path);

function Freshness() {
  const { dataUpdatedAt, isError } = useRealOverview();
  const updated = useNewBuild();
  const auto = useStore(autoRefresh);
  const demo = useDemo();
  const now = useNow();
  const text = demo
    ? "示例数据，不刷新"
    : isError
      ? "连接中断，正在重试"
      : !auto
        ? "自动刷新已暂停"
        : dataUpdatedAt
          ? `${agoText(new Date(dataUpdatedAt).toISOString(), now)}更新`
          : "正在连接";
  const toggle = () => {
    autoRefresh.set(!auto);
    if (!auto) void queryClient.invalidateQueries();
  };
  if (updated && !demo)
    return (
      <button type="button" className="poll" title="网站刚更新，刷新后用新版本" onClick={() => location.reload()}>
        <span className="unit-text">网站已更新，点此刷新</span>
      </button>
    );
  return (
    <button
      type="button"
      className={demo ? "poll demo" : isError ? "poll bad" : "poll"}
      aria-pressed={auto}
      title="点击开启或暂停每 30 秒自动刷新"
      onClick={toggle}
    >
      <span className="unit-text">{text}</span>
    </button>
  );
}

const THEMES = { auto: "跟随系统", light: "浅色", dark: "深色" } as const;
const NEXT = { auto: "light", light: "dark", dark: "auto" } as const;

function ThemeButton() {
  const now = useStore(theme) ?? "auto";
  const text = `配色：${THEMES[now]}，点击换成${THEMES[NEXT[now]]}`;
  return (
    <button type="button" className="theme" title={text} aria-label={text} onClick={() => theme.set(NEXT[now])}>
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7.25" />
        {now === "auto" && <path d="M10 2.75a7.25 7.25 0 0 1 0 14.5z" />}
        {now === "dark" && <path d="M10 2.75a7.25 7.25 0 0 1 0 14.5 7.25 7.25 0 0 1 0-14.5z" />}
      </svg>
    </button>
  );
}

/**
 * 换页时页眉下走一笔墨线：120 毫秒内就到的不画，到了就补满再淡去。
 * 只看路由在不在等数据，页面里自己的刷新不算。
 */
function InkProgress() {
  const busy = useRouterState({ select: (s) => s.status === "pending" });
  const [phase, setPhase] = useState<"idle" | "run" | "done">("idle");
  useEffect(() => {
    if (busy) {
      const t = setTimeout(() => setPhase("run"), 120);
      return () => clearTimeout(t);
    }
    setPhase((p) => (p === "run" ? "done" : "idle"));
  }, [busy]);
  useEffect(() => {
    if (phase !== "done") return;
    const t = setTimeout(() => setPhase("idle"), 450);
    return () => clearTimeout(t);
  }, [phase]);
  return <i className="ink-progress" data-phase={phase} aria-hidden="true" />;
}

/** 导航下只有一道朱砂线，点哪一栏就滑到哪一栏下面。 */
function useNavMark(nav: React.RefObject<HTMLElement | null>, key: string) {
  const [mark, setMark] = useState<{ x: number; w: number; moved: boolean } | null>(null);
  useLayoutEffect(() => {
    const el = nav.current!;
    const place = () => {
      const on = el.querySelector<HTMLElement>("a[aria-current]");
      setMark((m) => (on ? { x: on.offsetLeft, w: on.offsetWidth, moved: m !== null } : null));
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    return () => observer.disconnect();
  }, [nav, key]);
  return mark;
}

function Header() {
  const path = useLocation({ select: (l) => l.pathname });
  const { me, isAdmin } = useMe();
  const board = useRealOverview().data?.summary.board_url;
  const nav = useRef<HTMLElement>(null);
  const mark = useNavMark(nav, `${sectionOf(path)}${isAdmin}`);
  const item = (to: "/" | "/ladder" | "/games" | "/nodes" | "/connect" | "/admin", text: string) => (
    <Link key={to} to={to} aria-current={sectionOf(path) === to ? "page" : undefined}>
      {text}
    </Link>
  );
  return (
    <header className="top">
      <Link className="brand" to="/" aria-label="天元，回到实况首页">
        <svg viewBox="0 0 44 44" aria-hidden="true">
          <path className="seal-bg" d="M2 3.5 40.5 2 42 41l-39 1z" />
          <text x="22" y="20.5" textAnchor="middle">
            天
          </text>
          <text x="22" y="38" textAnchor="middle">
            元
          </text>
        </svg>
        <span>
          <b>天元</b>
          <small>Tengen Hub</small>
        </span>
      </Link>
      <nav className="nav" aria-label="主导航" ref={nav}>
        {NAV.map(([to, text]) => item(to, text))}
        {isAdmin && item("/admin", "管理")}
        {board && (
          <a href={board} target="_blank" rel="noopener">
            实验记录
          </a>
        )}
        <i
          className={mark?.moved ? "nav-mark moved" : "nav-mark"}
          hidden={!mark}
          aria-hidden="true"
          style={mark ? ({ "--x": `${mark.x}px`, "--w": `${mark.w}px` } as React.CSSProperties) : undefined}
        />
      </nav>
      <div className="top-right">
        <Freshness />
        <ThemeButton />
        <Link className="account" to="/connect">
          {me ? me.user.name : "登录 / 注册"}
        </Link>
      </div>
      <InkProgress />
    </header>
  );
}

function DemoBar() {
  const on = useStore(demoMode);
  const here = useDemo();
  if (!import.meta.env.DEV || !on) return null;
  return (
    <div className="demo-bar" role="status">
      <p>
        <strong>示例预览</strong>
        <span>
          {here
            ? "本页的数字、公告和棋谱都是编造的演示数据，不是真实运行。"
            : "当前处于示例预览模式，但本页连接的是真实服务，所有操作都会实际生效。"}
        </span>
      </p>
      <DemoToggle className="btn small" />
    </div>
  );
}

const toggleDemo = () => {
  demoMode.set(!demoMode.get());
  window.scrollTo(0, 0);
};

function DemoToggle({ className }: { className: string }) {
  const demo = useStore(demoMode);
  const path = useLocation({ select: (l) => l.pathname });
  const text = demo ? "退出示例预览" : "示例预览（仅本机）";
  // 示例档案和真实档案的地址不通用，切换时回首页
  if (path.startsWith("/runs/"))
    return (
      <Link className={className} to="/" onClick={toggleDemo}>
        {text}
      </Link>
    );
  return (
    <button type="button" className={className} onClick={toggleDemo}>
      {text}
    </button>
  );
}

export function Shell() {
  const path = useLocation({ select: (l) => l.pathname });
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  const toast = useToast();
  useEffect(markBooted, []);
  useEffect(() => {
    replay.set(null);
    if (!first.current) main.current?.focus({ preventScroll: true });
    first.current = false;
  }, [path]);
  return (
    <>
      <a className="skip" href="#view">
        跳到正文
      </a>
      <Header />
      <DemoBar />
      <main id="view" tabIndex={-1} ref={main}>
        <Outlet />
      </main>
      <footer className="foot">
        <span>天元训练中心</span>
        <nav aria-label="页脚导航">
          <Link to="/guide">说明</Link>
          <a href="https://github.com/tengen-lab">GitHub</a>
          {import.meta.env.DEV && <DemoToggle className="link" />}
        </nav>
      </footer>
      <GlyphDefs />
      <Theater />
      <div className={toast ? "toast on" : "toast"} role="status" aria-live="polite">
        {toast}
      </div>
    </>
  );
}

export const NotFound = () => (
  <div className="page-head">
    <h1>没有这个页面</h1>
    <p>
      链接可能有误，<Link to="/">返回首页</Link>。
    </p>
  </div>
);
