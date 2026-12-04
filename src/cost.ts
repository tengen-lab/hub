import type { CostCurrency, ServiceSettings } from "./domain";

export interface GpuUsageInput {
  gpu_name: string;
  leases: number;
  seconds: number;
}

export interface GpuUsageBreakdown {
  gpu_name: string;
  leases: number;
  seconds: number;
  rate: number | null;
  estimated: number | null;
}

export interface CostSummary {
  gpu_hour_rate: number | null;
  currency: CostCurrency;
  basis: string;
  estimated: number | null;
  unpriced_seconds?: number;
}

const MAX_RATE = 10_000;
const MAX_ENTRIES = 100;
const MAX_KEY_LEN = 120;

export function parseGpuRates(raw: string | null | undefined): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const key = k.trim();
      if (key && typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_RATE) {
        out[key] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function validateGpuRates(
  input: unknown,
): { ok: true; value: Record<string, number> } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "gpu_rates must be an object mapping GPU name to hourly rate" };
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_ENTRIES) {
    return { ok: false, error: `gpu_rates cannot exceed ${MAX_ENTRIES} entries` };
  }
  const out: Record<string, number> = {};
  for (const [rawKey, v] of entries) {
    const key = rawKey.trim();
    if (!key || key.length > MAX_KEY_LEN) {
      return { ok: false, error: `gpu_rates keys must be 1..${MAX_KEY_LEN} characters` };
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > MAX_RATE) {
      return { ok: false, error: `gpu_rates["${key}"] must be a number in 0..${MAX_RATE}` };
    }
    out[key] = v;
  }
  return { ok: true, value: out };
}

/** 先精确匹配（忽略大小写），再按配置名长度从长到短做子串匹配，最后回退到全局 gpu_hour_rate。 */
export function resolveGpuRate(
  gpuName: string,
  gpuRates: Record<string, number>,
  fallbackRate: number | null,
): number | null {
  const norm = gpuName.trim().toLowerCase();
  if (norm) {
    const entries = Object.entries(gpuRates);
    for (const [pattern, rate] of entries) {
      if (pattern.trim().toLowerCase() === norm) return rate;
    }
    entries.sort((a, b) => b[0].trim().length - a[0].trim().length);
    for (const [pattern, rate] of entries) {
      const p = pattern.trim().toLowerCase();
      if (p && norm.includes(p)) return rate;
    }
  }
  return fallbackRate;
}

const roundMoney = (n: number) => Math.round(n * 100) / 100;

export function estimateCostFromGpus(
  settings: Pick<ServiceSettings, "gpu_hour_rate" | "gpu_rates" | "cost_currency" | "cost_basis">,
  rows: GpuUsageInput[],
  fallbackSeconds = 0,
): { cost: CostSummary; byGpu: GpuUsageBreakdown[] } {
  const hasAnyRate =
    settings.gpu_hour_rate !== null || Object.keys(settings.gpu_rates).length > 0;

  // 若尚无按卡型记录但存在总时长（如直接写入 user_profiles.gpu_seconds 的场景），回退到全局单价。
  if (!rows.length) {
    return {
      byGpu: [],
      cost: {
        gpu_hour_rate: settings.gpu_hour_rate,
        currency: settings.cost_currency,
        basis: settings.cost_basis,
        estimated:
          settings.gpu_hour_rate === null
            ? null
            : roundMoney((fallbackSeconds / 3600) * settings.gpu_hour_rate),
      },
    };
  }

  let totalCost = 0;
  let pricedSeconds = 0;
  let unpricedSeconds = 0;
  let totalSeconds = 0;

  const byGpu: GpuUsageBreakdown[] = rows
    .map((r) => {
      const seconds = Math.max(0, Number(r.seconds ?? 0));
      const leases = Number(r.leases ?? 0);
      totalSeconds += seconds;
      const rate = hasAnyRate
        ? resolveGpuRate(r.gpu_name, settings.gpu_rates, settings.gpu_hour_rate)
        : null;
      const estimated = rate === null ? null : roundMoney((seconds / 3600) * rate);
      if (rate !== null) {
        totalCost += (seconds / 3600) * rate;
        pricedSeconds += seconds;
      } else if (seconds > 0) {
        unpricedSeconds += seconds;
      }
      return { gpu_name: r.gpu_name, leases, seconds, rate, estimated };
    })
    .sort((a, b) => (b.estimated ?? -1) - (a.estimated ?? -1) || b.seconds - a.seconds);

  const estimated =
    !hasAnyRate || (totalSeconds > 0 && pricedSeconds === 0) ? null : roundMoney(totalCost);

  const cost: CostSummary = {
    gpu_hour_rate: settings.gpu_hour_rate,
    currency: settings.cost_currency,
    basis: settings.cost_basis,
    estimated,
  };
  if (estimated !== null && unpricedSeconds > 0.5) {
    cost.unpriced_seconds = Math.round(unpricedSeconds);
  }
  return { cost, byGpu };
}
