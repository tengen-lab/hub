// 转义、格式化、请求与局部更新。
import type { CostCurrency, NoticeKind, RegistrationMode, WorkerRole } from "./types";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

/** 中文数量级：1.84 亿 / 32.8 万 / 9,120。返回 [数字, 单位]。 */
export function cn(n: number | null | undefined): [string, string] {
  const v = Number(n || 0);
  const a = Math.abs(v);
  const trim = (x: number) => x.toFixed(a && x >= 100 ? 0 : x >= 10 ? 1 : 2);
  if (a >= 1e12) return [trim(v / 1e12), "万亿"];
  if (a >= 1e8) return [trim(v / 1e8), "亿"];
  if (a >= 1e5) return [trim(v / 1e4), "万"];
  return [Math.round(v).toLocaleString("en-US"), ""];
}
export const cnText = (n: number | null | undefined) => cn(n).filter(Boolean).join(" ");
export const int = (n: number | null | undefined) => Math.round(Number(n || 0)).toLocaleString("en-US");
export const pct = (p: number, d = 1) => `${(100 * p).toFixed(d)}%`;

export function money(v: number, currency: CostCurrency) {
  return (
    (currency === "USD" ? "$" : "¥") +
    v.toLocaleString("en-US", {
      minimumFractionDigits: v < 100 ? 2 : 0,
      maximumFractionDigits: v < 100 ? 2 : 0,
    })
  );
}

export function hours(sec: number | null | undefined) {
  const h = Number(sec || 0) / 3600;
  return h >= 100 ? int(h) : h.toFixed(h >= 10 ? 1 : 2);
}

const two = (n: number) => String(n).padStart(2, "0");

/** 12 天 04:33:12 */
export function elapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  return `${(d ? `${d} 天 ` : "") + two(Math.floor(s / 3600) % 24)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

function shifted(t: string | number, hoursEast: number) {
  return new Date(new Date(t).getTime() + hoursEast * 3600e3).toISOString();
}
export const clock = (t: string | number, east: number) => shifted(t, east).slice(11, 19);
/** 页面上的时间戳统一用北京时间，悬停可见 UTC。 */
export function stamp(t: string | null | undefined) {
  if (!t) return "—";
  const ms = new Date(t).getTime();
  if (!Number.isFinite(ms)) return "—";
  return `<time class="num" datetime="${esc(t)}" title="${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC">${shifted(ms, 8).slice(5, 16).replace("T", " ")}</time>`;
}
export const timeOf = (t: string) => shifted(t, 8).slice(11, 16);
export const dayOf = (t: string) => shifted(t, 8).slice(0, 10);

export function agoText(t: string) {
  const s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}
/** 相对时间由 tick() 统一走字，不参与局部更新的比较。 */
export const ago = (t: string | null | undefined) =>
  t ? `<time class="num" data-ago="${esc(t)}"></time>` : "—";
export const since = (t: string) => `<span class="num" data-since="${esc(t)}"></span>`;

export function tick(root: ParentNode = document) {
  const now = Date.now();
  root
    .querySelectorAll<HTMLElement>("[data-ago]")
    .forEach((e) => (e.textContent = agoText(e.dataset.ago ?? "")));
  root
    .querySelectorAll<HTMLElement>("[data-since]")
    .forEach((e) => (e.textContent = elapsed(now - new Date(e.dataset.since ?? "").getTime())));
  root
    .querySelectorAll<HTMLElement>("[data-clock]")
    .forEach((e) => (e.textContent = clock(now, Number(e.dataset.clock))));
}

/** 只有内容变化时才写 DOM，避免轮询打断悬停、选中和滚动。 */
const written = new WeakMap<Element, string>();
export function setHtml(el: Element | null, html: string) {
  if (!el || written.get(el) === html) return false;
  written.set(el, html);
  const open = el.querySelector("details[open]") !== null;
  el.innerHTML = html;
  if (open) el.querySelector("details")?.setAttribute("open", "");
  tick(el);
  return true;
}

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
}
/** 业务错误的各种写法：Better Auth 用 code/message，设备授权用 error_description，本站接口用 error。 */
interface ApiError {
  code?: string;
  error?: string;
  error_description?: string;
  message?: string;
}

export async function api<T = unknown>(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<ApiResult<T>> {
  const { body, headers, ...rest } = opts;
  try {
    const res = await fetch(url, {
      credentials: "include",
      method: body === undefined ? "GET" : "POST",
      ...rest,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data: T | null = null;
    try {
      data = (await res.json()) as T;
    } catch {
      /* 无正文 */
    }
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

const ERRORS: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "邮箱或密码不对",
  USER_ALREADY_EXISTS: "这个邮箱已经注册过，请直接登录",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "这个邮箱已经注册过，请直接登录",
  PASSWORD_TOO_SHORT: "密码至少 8 位",
  INVALID_EMAIL: "邮箱格式不对",
  EMAIL_NOT_VERIFIED: "邮箱还没有验证，请先点开验证邮件里的链接",
  INVITE_REQUIRED: "当前只接受持有效邀请码的注册，请检查邀请码",
  "Invalid or exhausted invite code": "邀请码无效、过期或已用完",
  "Account not yet approved": "账号还没有通过审批",
  invalid_request: "授权码不存在，请回终端核对",
  expired_token: "授权码已过期，请在终端重新执行 tengen login",
  access_denied: "没有权限授权这台设备",
  unauthorized: "请先登录",
  admin_required: "需要管理员权限",
};
export function errorText(res: ApiResult<unknown>, fallback: string) {
  if (res.status === 0) return "网络不通，请稍后再试";
  const d = (res.data ?? {}) as ApiError;
  return (
    ERRORS[d.code ?? ""] ||
    ERRORS[d.error ?? ""] ||
    d.error_description ||
    d.message ||
    d.error ||
    fallback + (res.status ? `（${res.status}）` : "")
  );
}

const STATUS: Record<string, [string, string]> = {
  active: ["训练中", "ok"],
  online: ["工作中", "ok"],
  approved: ["已通过", "ok"],
  completed: ["已完成", "ink"],
  idle: ["空闲", "ink"],
  running: ["评测中", "ok"],
  paused: ["已暂停", "warn"],
  pending: ["等待中", "warn"],
  archived: ["已归档", "mute"],
  offline: ["离线", "mute"],
  leased: ["进行中", "ok"],
  consumed: ["已吸收", "ink"],
  quarantined: ["已隔离", "bad"],
  rejected: ["已拒绝", "bad"],
  suspended: ["已停用", "bad"],
  failed: ["失败", "bad"],
  expired: ["超时", "warn"],
  cancelled: ["已取消", "mute"],
};
export function status(s: string, override?: string) {
  const [label, tone] = STATUS[s] || [s || "—", "mute"];
  return `<span class="st st-${tone}">${esc(override || label)}</span>`;
}

export const ROLE: Record<WorkerRole, string> = { learner: "学习", actor: "对弈", evaluator: "评测" };
export const NOTICE: Record<NoticeKind, string> = {
  restart: "重启",
  preemption: "抢占恢复",
  opening_book: "开局库",
  hyperparam: "超参",
  data: "数据",
  eval: "评测",
  note: "说明",
};
export const REG_MODE: Record<RegistrationMode, [string, string]> = {
  approval: ["审批制", "注册后由管理员通过"],
  invite: ["邀请制", "持邀请码注册"],
  open: ["开放注册", "注册即可参与"],
};

export const parseJson = <T>(raw: string | null | undefined, fallback: T): T => {
  try {
    return (JSON.parse(raw ?? "") as T) ?? fallback;
  } catch {
    return fallback;
  }
};

/** 棋谱书式的版面：左侧竖排栏目名，右侧正文。 */
export function section(id: string, title: string, note: string, body: string) {
  return (
    `<section class="sec" id="${id}"><header class="sec-label"><h2>${esc(title)}</h2></header>` +
    `<div class="sec-body">${note ? `<p class="sec-note">${note}</p>` : ""}${body}</div></section>`
  );
}

/** 页面表单没有文件字段，统一按字符串读取。 */
export function formValues(form: HTMLFormElement): Record<string, string> {
  return Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, String(v)]));
}
