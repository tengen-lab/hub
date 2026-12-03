// 棋力读数：误差、可信判定、“最新”与“最强可信”。纯函数，服务端只提供原始盘数。
//
// 误差：把每盘当独立对局，对得分率取 Wilson 区间（z = 2，约 95%），再换算成 Elo。
//   全胜或全负时 Elo 没有上界或下界，只报能确定的那一侧。
// 最强可信：沿用 katago-server 的 select_strongest_confident 思路——先剔除误差太大的，
//   再比置信下界，而不是比点估计；否则刚上传、对局很少的网络会虚高。

import type { EvalMatch, Rating, RoundMetric } from "./types";

export interface Rate {
  score: number;
  lo: number;
  hi: number;
  elo: number;
  eloLo: number;
  eloHi: number;
  /** Elo 误差半宽；全胜或全负时没有意义，为 null */
  pm: number | null;
  bounded: boolean;
}
export interface RatedPoint {
  milestone: number;
  completed_at: string | null;
  match: EvalMatch;
  rate: Rate;
  confident: boolean;
}
export interface RatingGroup {
  key: string;
  match: EvalMatch;
  points: RatedPoint[];
}
export interface StrengthSummary {
  groups: RatingGroup[];
  group: RatingGroup | null;
  latest: RatedPoint | null;
  strongest: RatedPoint | null;
}

const Z = 2;
export const MIN_GAMES = 30;
const MAX_TWO_SIGMA = 200;

export const eloOf = (p: number) => (p <= 0 ? -Infinity : p >= 1 ? Infinity : 400 * Math.log10(p / (1 - p)));

export function wilson(p: number, n: number, z = Z): [number, number] {
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z / d) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  // 端点用浮点相减会留下 1e-17 量级的残差，直接归零，避免被当成有限 Elo。
  return [p <= 0 ? 0 : Math.max(0, mid - half), p >= 1 ? 1 : Math.min(1, mid + half)];
}

export function rate(match: EvalMatch): Rate {
  const [lo, hi] = wilson(match.score, match.games);
  const elo = eloOf(match.score);
  const eloLo = eloOf(lo);
  const eloHi = eloOf(hi);
  const bounded = Number.isFinite(elo);
  return { score: match.score, lo, hi, elo, eloLo, eloHi, pm: bounded ? (eloHi - eloLo) / 2 : null, bounded };
}

export function isConfident(match: EvalMatch, r = rate(match)) {
  if (match.kind === "smoke" || match.games < MIN_GAMES) return false;
  return r.pm !== null ? r.pm <= MAX_TWO_SIGMA : match.score >= 1;
}

const key = (m: EvalMatch) => [m.anchor, m.anchor_budget ?? "", m.our_budget ?? "", m.rule ?? ""].join("|");

const ANCHOR_NAMES: Record<string, string> = {
  rust_rollout_baseline: "随机落子（流程测试）",
  untrained_init: "未训练的初始网络",
  unknown: "未注明的对手",
};
const anchorName = (m: EvalMatch) => ANCHOR_NAMES[m.anchor] || m.anchor;
const RULE_SHORT: Record<string, string> = { freestyle: "自由规则", standard: "标准规则", renju: "连珠禁手" };
const ruleShort = (r: string | null) => (r ? RULE_SHORT[r] || r : "");

/** “Rapfi · 每步 1,024 节点 · 连珠禁手” */
export function anchorText(m: EvalMatch) {
  const b = m.anchor_budget ? `每步 ${m.anchor_budget.toLocaleString("en-US")} 节点` : "";
  return [anchorName(m), b, ruleShort(m.rule)].filter(Boolean).join(" · ");
}

const KIND_ORDER = { external: 0, internal: 1, unknown: 2, smoke: 3 };

/** 同一对手、同一算力、同一规则才放在一条线上比较。 */
const last = (g: RatingGroup) => g.points[g.points.length - 1];

export function groupRatings(ratings: Rating[]): RatingGroup[] {
  const groups = new Map<string, RatingGroup>();
  for (const e of ratings || []) {
    for (const m of e.matches || []) {
      const k = key(m);
      if (!groups.has(k)) groups.set(k, { key: k, match: m, points: [] });
      const r = rate(m);
      groups.get(k)!.points.push({
        milestone: e.milestone,
        completed_at: e.completed_at,
        match: m,
        rate: r,
        confident: isConfident(m, r),
      });
    }
  }
  const list = [...groups.values()];
  const newest = Math.max(0, ...list.map((g) => last(g).milestone));
  return list.sort((a, b) => {
    const kind = KIND_ORDER[a.match.kind] - KIND_ORDER[b.match.kind];
    if (kind) return kind;
    const fresh = Number(last(b).milestone === newest) - Number(last(a).milestone === newest);
    if (fresh) return fresh;
    if (a.points.length !== b.points.length) return b.points.length - a.points.length;
    // 越接近五五开的对手越能分辨强弱
    return Math.abs(last(a).match.score - 0.5) - Math.abs(last(b).match.score - 0.5);
  });
}

export function summarize(ratings: Rating[], groupKey?: string): StrengthSummary {
  const groups = groupRatings(ratings);
  const group = groups.find((g) => g.key === groupKey) || groups[0] || null;
  if (!group) return { groups, group: null, latest: null, strongest: null };
  const latest = last(group);
  const strongest = group.points
    .filter((p) => p.confident)
    .reduce<RatedPoint | null>((a, b) => (!a || b.rate.lo > a.rate.lo ? b : a), null);
  return { groups, group, latest, strongest };
}

export function eloText(r: Rate) {
  if (r.pm !== null) return `${(r.elo >= 0 ? "+" : "−") + Math.abs(r.elo).toFixed(0)} ± ${r.pm.toFixed(0)}`;
  return r.score >= 1 ? `≥ ${signedInt(r.eloLo)}` : `≤ ${signedInt(r.eloHi)}`;
}
const signedInt = (v: number) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(0);

/** 写在数字旁边的限定语：这个数字不能说明什么。 */
export function caveats(point: RatedPoint | null): string[] {
  if (!point) return ["还没有完成的评测；训练损失下降不等于棋力变强。"];
  const m = point.match;
  const out: string[] = [];
  if (m.kind === "smoke") {
    return ["这组评测双方都随机落子，只用来验证任务流程能走通，不反映任何网络的强弱。"];
  }
  if (m.our_budget && m.anchor_budget) {
    out.push(
      `对局限制的是每步计算量，而非思考时间：我方每步 ${m.our_budget.toLocaleString("en-US")} 次网络评估，对方每步 ${m.anchor_budget.toLocaleString(
        "en-US",
      )} 个节点。换成等时间对局，结果可能不同。`,
    );
  } else {
    out.push("评测报告未注明双方每步的计算量，也不是等时间对局，无法直接换算为实战棋力。");
  }
  if (m.kind === "internal") out.push("对手是自家网络，胜率高只说明相对该版本有进步，不代表外部实战水平。");
  if (m.kind === "unknown") out.push("评测报告未注明对手，该胜率缺少参照。");
  out.push(`共 ${m.games.toLocaleString("en-US")} 盘，± 是约 95% 的误差范围（两倍标准差），按每盘独立估算。`);
  if (!point.confident) out.push("对局太少或误差过大，暂不纳入最强可信评定。");
  out.push("这里的 Elo 是相对该对手的分差，不能与 KataGo 官网等其他网站的 Elo 直接比较。");
  return out;
}

/** 有的驱动没有分别测量策略和价值损失，只把总损失按 7:3 拆开上报。识别出来并说明。 */
export function splitLossIsSynthetic(metrics: RoundMetric[]) {
  const rows = metrics.filter((m) => m.loss_total > 0);
  return (
    rows.length > 0 &&
    rows.every(
      (m) =>
        Math.abs(m.loss_policy / m.loss_total - 0.7) < 1e-6 &&
        Math.abs(m.loss_value / m.loss_total - 0.3) < 1e-6,
    )
  );
}
