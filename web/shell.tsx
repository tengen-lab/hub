// 页眉、示例横幅、页脚和回放窗口。
import { Link, Outlet, useLocation } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { queryClient } from "./api";
import { Theater } from "./components/theater";
import { GlyphDefs } from "./components/board";
import { agoText } from "./format";
import { useDemo, useMe, useRealOverview } from "./hooks";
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

function Header() {
  const path = useLocation({ select: (l) => l.pathname });
  const { me, isAdmin } = useMe();
  const board = useRealOverview().data?.summary.board_url;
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
      <nav className="nav" aria-label="主导航">
        {NAV.map(([to, text]) => item(to, text))}
        {isAdmin && item("/admin", "管理")}
        {board && (
          <a href={board} target="_blank" rel="noopener">
            实验记录
          </a>
        )}
      </nav>
      <div className="top-right">
        <Freshness />
        <ThemeButton />
        <Link className="account" to="/connect">
          {me ? me.user.name : "登录 / 注册"}
        </Link>
      </div>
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
