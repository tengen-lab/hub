// 纯格式化：数量级、时间、金额和固定标签。
import type { ClusterNode, CostCurrency, NoticeKind, RegistrationMode, VerificationMode, WorkerRole } from "./types";

/** 中文数量级：1.84亿 / 32.8万 / 9,120。返回 [数字, 单位]。 */
export function cn(n: number | null | undefined): [string, string] {
  const v = Number(n || 0);
  const a = Math.abs(v);
  const trim = (x: number) => x.toFixed(a && x >= 100 ? 0 : x >= 10 ? 1 : 2);
  if (a >= 1e12) return [trim(v / 1e12), "万亿"];
  if (a >= 1e8) return [trim(v / 1e8), "亿"];
  if (a >= 1e5) return [trim(v / 1e4), "万"];
  return [Math.round(v).toLocaleString("en-US"), ""];
}
export const cnText = (n: number | null | undefined) => cn(n).join("");
export const int = (n: number | null | undefined) => Math.round(Number(n || 0)).toLocaleString("en-US");
export const fmtP = (v: number) =>
  v >= 1e5 ? cnText(v) : v >= 100 ? int(v) : v === 0 ? "0" : Number(v.toPrecision(3)).toString();
export const pct = (p: number, d = 1) => `${(100 * p).toFixed(d)}%`;
export const nodeHardware = (node: Pick<ClusterNode, "gpu_name" | "actor_backend">) =>
  [node.gpu_name, node.actor_backend].filter(Boolean).join(" · ") || "CPU";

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


/** 12 天 04:33:12 */

function shifted(t: string | number, hoursEast: number) {
  return new Date(new Date(t).getTime() + hoursEast * 3600e3).toISOString();
}

/** 页面上的时间戳统一用北京时间，悬停可见 UTC。 */
export const stampText = (t: string) => shifted(t, 8).slice(5, 16).replace("T", " ");
export const utcText = (t: string) => `${new Date(t).toISOString().slice(0, 19).replace("T", " ")} UTC`;
export const timeOf = (t: string) => shifted(t, 8).slice(11, 16);
export const dayOf = (t: string) => shifted(t, 8).slice(0, 10);
/** 轮次是编号，不加千分位：第2176轮 */
export const roundName = (n: number) => `第${n}轮`;

export function agoText(t: string, now = Date.now()) {
  const s = Math.max(0, (now - new Date(t).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}秒前`;
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)}小时前`;
  return `${Math.floor(s / 86400)}天前`;
}

export const STATUS: Record<string, [string, string]> = {
  active: ["训练中", "ok"],
  online: ["工作中", "ok"],
  approved: ["已通过", "ok"],
  completed: ["已完成", "ink"],
  idle: ["空闲", "ink"],
  awaiting_verification: ["待校验", "warn"],
  needs_review: ["待管理员处理", "warn"],
  disputed: ["有争议", "warn"],
  verifying: ["校验中", "ok"],
  running: ["评测中", "ok"],
  paused: ["已暂停", "warn"],
  pending: ["等待中", "warn"],
  archived: ["已归档", "mute"],
  offline: ["离线", "mute"],
  leased: ["进行中", "ok"],
  consumed: ["已用于学习", "ink"],
  quarantined: ["已隔离", "bad"],
  rejected: ["已拒绝", "bad"],
  suspended: ["已停用", "bad"],
  failed: ["失败", "bad"],
  expired: ["超时", "warn"],
  cancelled: ["已取消", "mute"],
};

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
/** 总轮数为 0 表示一直训，没有终点。 */
export const roundText = (r: { current_round: number; target_rounds: number }) =>
  r.target_rounds > 0 ? `第${r.current_round}/${r.target_rounds}轮` : `第${r.current_round}轮`;

export const REG_MODE: Record<RegistrationMode, [string, string]> = {
  approval: ["审批制", "注册后需管理员审批"],
  invite: ["邀请制", "需要邀请码注册"],
  open: ["开放注册", "注册即可参与"],
};

export const VERIFICATION_MODE: Record<VerificationMode, [string, string]> = {
  all: ["全部校验", "所有节点的棋谱分片和正式评测都做抽检或复核"],
  external: ["仅外部节点", "管理员节点的分片免抽检、正式评测免复核，外部节点照常校验"],
  off: ["全部关闭", "所有节点的分片免抽检、正式评测免复核（仍保留棋规与根前向基本检查）"],
};

export const parseJson = <T>(raw: string | null | undefined, fallback: T): T => {
  try {
    return (JSON.parse(raw ?? "") as T) ?? fallback;
  } catch {
    return fallback;
  }
};
