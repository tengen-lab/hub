// 页眉、示例横幅、页脚和回放窗口。
import { Link, Outlet, useLocation } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { queryClient } from "./api";
import { Theater } from "./components/theater";
import { agoText } from "./format";
import { useDemo, useMe, useRealOverview } from "./hooks";
import { autoRefresh, demoMode, replay, theme, useNow, useStore, useToast } from "./store";
import { Clock, Seg } from "./ui";

const NAV = [
  ["/", "实况"],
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
        ? "自动刷新已停"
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
      title="点击开关每 5 秒自动刷新"
      onClick={toggle}
    >
      {text}
    </button>
  );
}

function Header() {
  const path = useLocation({ select: (l) => l.pathname });
  const { me, isAdmin } = useMe();
  const board = useRealOverview().data?.summary.board_url;
  const item = (to: "/" | "/games" | "/nodes" | "/connect" | "/admin", text: string) => (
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
        <dl className="clocks num">
          <div>
            <dt>北京</dt>
            <dd>
              <Clock east={8} />
            </dd>
          </div>
          <div>
            <dt>UTC</dt>
            <dd>
              <Clock east={0} />
            </dd>
          </div>
        </dl>
        <Freshness />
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
  if (!on) return null;
  return (
    <div className="demo-bar" role="status">
      <p>
        <strong>示例实况预览（非真实运行）</strong>
        <span>
          {here
            ? "本页所有数字、公告和棋谱都是编造的演示数据，不是真实运行。"
            : "示例预览已打开，但本页连接的是真实服务，操作会真的生效。"}
        </span>
      </p>
      <DemoToggle className="btn small" off="退出预览" />
    </div>
  );
}

const toggleDemo = () => {
  demoMode.set(!demoMode.get());
  window.scrollTo(0, 0);
};

export function DemoToggle({
  className,
  off,
  on = "示例实况预览",
}: {
  className: string;
  off: string;
  on?: string;
}) {
  const demo = useStore(demoMode);
  const path = useLocation({ select: (l) => l.pathname });
  const text = demo ? off : on;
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
  const current = useStore(theme);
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
        <p>规则从零开始，强引擎只当尺子。数字带误差，事故写公告，记录只增不改。</p>
        <div className="foot-tools">
          <Seg
            label="配色"
            value={current}
            options={[
              ["auto", "跟随系统"],
              ["light", "宣纸"],
              ["dark", "砚黑"],
            ]}
            onChange={theme.set}
          />
          <DemoToggle className="link" off="退出示例预览" />
        </div>
      </footer>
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
      链接可能有误，<Link to="/">回到实况</Link>。
    </p>
  </div>
);
