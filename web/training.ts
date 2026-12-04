// 训练页的曲线数据：把每轮指标整理成可画的序列。纯函数。
import type { RoundMetric } from "./types";

export type Learning = NonNullable<NonNullable<RoundMetric["telemetry"]>["learning"]>;

/** 最近 n 轮里，新局面平均每个学了几遍。一轮学的数量固定，收到的新局面忽多忽少，所以看一段的总量。 */
export function reuse(ms: RoundMetric[], n = 10): (number | null)[] {
  return ms.map((_, i) => {
    const part = ms.slice(Math.max(0, i - n + 1), i + 1);
    const rows = part.reduce((a, m) => a + m.rows_added, 0);
    return rows && part.length === Math.min(n, ms.length) ? part.reduce((a, m) => a + m.samples_trained, 0) / rows : null;
  });
}

/** 档案里的轮次是抽样的，把单独取来的一段补进去。 */
export function fill<T extends { round: number }>(ms: T[], part: T[]): T[] {
  const got = new Set(part.map((m) => m.round));
  return part.length ? [...ms.filter((m) => !got.has(m.round)), ...part].sort((a, b) => a.round - b.round) : ms;
}

/** 放大到某几轮。范围里不足两轮就不放大。 */
export function within<T extends { round: number }>(ms: T[], rounds: readonly [number, number] | null): T[] {
  const part = rounds ? ms.filter((m) => m.round >= rounds[0] && m.round <= rounds[1]) : ms;
  return part.length > 1 ? part : ms;
}

/** 分成不超过 max 段，每段若干轮，最后一段到最新一轮为止。 */
export function bins<T>(items: T[], max: number): T[][] {
  const size = Math.max(1, Math.ceil(items.length / max));
  const out: T[][] = [];
  for (let end = items.length; end > 0; end -= size) out.unshift(items.slice(Math.max(0, end - size), end));
  return out;
}

/** 从现在往回，每小时走了几轮。抽样过的历史也能算，因为用的是轮次之差。 */
export function hourly(ms: RoundMetric[], now: number, hours: number): number[] {
  const at = (t: number) => ms.findLast((m) => Date.parse(m.created_at) <= t)?.round ?? ms[0]?.round ?? 0;
  return Array.from({ length: hours }, (_, i) => at(now - (hours - i - 1) * 3600e3) - at(now - (hours - i) * 3600e3));
}
