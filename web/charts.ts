// 纯 SVG 曲线：细网格、误差棒、十字准线读数、键盘左右移动。不依赖任何图表库。
import { esc } from "./util";

export interface ChartPoint {
  x: number;
  y: number | null;
  lo?: number | null;
  hi?: number | null;
  /** 空心：读数不可信 */
  open?: boolean;
}
export interface ChartSeries {
  name: string;
  cls: string;
  points: ChartPoint[];
  faint?: ChartPoint[];
  dots?: boolean;
  bars?: boolean;
}
export interface TipRow {
  cls?: string;
  value: string;
  name: string;
}
export interface ChartSpec {
  label: string;
  empty: string;
  xFmt(v: number): string;
  yFmt(v: number): string;
  /** 横轴是整数（轮次、次数），刻度不取小数 */
  xInt?: boolean;
  yLog?: boolean;
  yMin?: number;
  yMax?: number;
  series: ChartSeries[];
  ref?: { y: number; text: string };
  marks?: { x: number; kind: "seal" | "ring" }[];
  notes?: { x: number; text: string }[];
  tip(x: number): TipRow[];
  tipTitle(x: number): string;
}
export interface Chart {
  set(spec: ChartSpec): void;
  destroy(): void;
}

const W_MIN = 280;
const PAD = { l: 54, r: 18, t: 20, b: 30 };

function niceTicks(lo: number, hi: number, count: number, minStep = 0) {
  const span = hi - lo || 1;
  const step0 = Math.max(span / count, minStep);
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step =
    (minStep ? [1, 2, 5, 10] : [1, 2, 2.5, 5, 10]).map((m) => m * mag).find((s) => s >= step0) || 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-6; v += step)
    out.push(Math.abs(v) < step * 1e-6 ? 0 : v);
  return out;
}

function logTicks(lo: number, hi: number) {
  const all: number[] = [];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++)
    for (const m of [1, 2, 5]) all.push(m * 10 ** e);
  const inside = all.filter((v) => v >= lo * 0.999 && v <= hi * 1.001);
  if (inside.length >= 2) return inside.length > 6 ? inside.filter((_, i) => i % 2 === 0) : inside;
  return niceTicks(lo, hi, 4).filter((v) => v > 0);
}

export function ema(values: number[], alpha: number): (number | null)[] {
  let s: number | null = null;
  return values.map((v) => {
    if (!Number.isFinite(v)) return null;
    s = s === null ? v : alpha * s + (1 - alpha) * v;
    return s;
  });
}

export function mountChart(host: HTMLElement, height = 220): Chart {
  host.classList.add("chart");
  let spec: ChartSpec | null = null;
  let sig = "";
  let geo: { xs: number[]; X(v: number): number; Y(v: number): number; w: number; h: number } | null = null;
  let at = -1;

  function draw() {
    if (!spec) return;
    const w = Math.max(W_MIN, Math.round(host.clientWidth || 480));
    const h = height;
    const pts = spec.series.flatMap((s) => s.points.filter((p) => p.y !== null && Number.isFinite(p.y)));
    if (!pts.length) {
      geo = null;
      host.innerHTML = `<div class="chart-empty" style="height:${h}px"><p>${esc(spec.empty || "还没有数据")}</p></div>`;
      return;
    }
    const xs = [...new Set(pts.map((p) => p.x))].sort((a, b) => a - b);
    let x0 = xs[0];
    let x1 = xs[xs.length - 1];
    if (x0 === x1) {
      x0 -= 0.5;
      x1 += 0.5;
    }
    const ys = spec.series
      .flatMap((s) => [...s.points, ...(s.faint || [])].flatMap((p) => [p.y, p.lo, p.hi]))
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const log = spec.yLog && Math.min(...ys) > 0;
    let y0 = spec.yMin ?? Math.min(...ys, ...(spec.ref ? [spec.ref.y] : []));
    let y1 = spec.yMax ?? Math.max(...ys, ...(spec.ref ? [spec.ref.y] : []));
    if (log) {
      y0 = Math.min(...ys) * 0.94;
      y1 = Math.max(...ys) * 1.06;
    } else {
      const pad = (y1 - y0 || Math.abs(y1) || 1) * 0.08;
      if (spec.yMin === undefined) y0 -= pad;
      if (spec.yMax === undefined) y1 += pad;
    }
    const X = (v: number) => PAD.l + ((v - x0) / (x1 - x0)) * (w - PAD.l - PAD.r);
    const f = log ? Math.log10 : (v: number) => v;
    const Y = (v: number) => h - PAD.b - ((f(v) - f(y0)) / (f(y1) - f(y0))) * (h - PAD.t - PAD.b);
    const clampY = (v: number) => Math.max(PAD.t, Math.min(h - PAD.b, Y(v)));
    const o: string[] = [];
    for (const t of log ? logTicks(y0, y1) : niceTicks(y0, y1, 4)) {
      const y = Y(t);
      o.push(
        `<line class="c-grid" x1="${PAD.l}" x2="${w - PAD.r}" y1="${y}" y2="${y}"/><text class="c-tick" x="${PAD.l - 8}" y="${y + 3.5}" text-anchor="end">${esc(spec.yFmt(t))}</text>`,
      );
    }
    const xt = niceTicks(x0, x1, w < 420 ? 3 : 5, spec.xInt ? 1 : 0).filter((t) => X(t) <= w - PAD.r + 1);
    for (const t of xt) {
      const x = X(t);
      o.push(
        `<path class="c-cross" d="M${x} ${h - PAD.b - 3}v6M${x - 3} ${h - PAD.b}h6"/><text class="c-tick" x="${x}" y="${h - PAD.b + 17}" text-anchor="middle">${esc(spec.xFmt(t))}</text>`,
      );
    }
    o.push(`<line class="c-axis" x1="${PAD.l}" x2="${w - PAD.r}" y1="${h - PAD.b}" y2="${h - PAD.b}"/>`);
    if (spec.ref && spec.ref.y >= y0 && spec.ref.y <= y1) {
      const y = Y(spec.ref.y);
      o.push(
        `<line class="c-ref" x1="${PAD.l}" x2="${w - PAD.r}" y1="${y}" y2="${y}"/><text class="c-reftext" x="${PAD.l + 4}" y="${y - 5}">${esc(spec.ref.text)}</text>`,
      );
    }
    for (const n of spec.notes || []) {
      if (n.x < x0 || n.x > x1) continue;
      o.push(
        `<path class="c-note" d="M${X(n.x)} ${PAD.t - 8}l4 -6h-8z M${X(n.x)} ${PAD.t - 8}V${h - PAD.b}"/>`,
      );
    }
    const path = (ps: ChartPoint[]) => {
      let d = "";
      let pen = false;
      for (const p of ps) {
        if (p.y === null || !Number.isFinite(p.y)) {
          pen = false;
          continue;
        }
        d += `${(pen ? "L" : "M") + X(p.x).toFixed(1)} ${clampY(p.y).toFixed(1)}`;
        pen = true;
      }
      return d;
    };
    for (const s of spec.series) {
      if (s.bars) {
        const bw = Math.max(1.5, Math.min(14, ((w - PAD.l - PAD.r) / Math.max(1, xs.length)) * 0.6));
        for (const p of s.points)
          if (p.y)
            o.push(
              `<rect class="c-bar ${s.cls}" x="${(X(p.x) - bw / 2).toFixed(1)}" width="${bw.toFixed(1)}" y="${clampY(p.y).toFixed(1)}" height="${Math.max(0, h - PAD.b - clampY(p.y)).toFixed(1)}"/>`,
            );
        continue;
      }
      if (s.faint) o.push(`<path class="c-faint ${s.cls}" d="${path(s.faint)}"/>`);
      for (const p of s.points) {
        if (typeof p.lo !== "number" || typeof p.hi !== "number" || p.y === null) continue;
        const x = X(p.x);
        o.push(
          `<path class="c-err ${s.cls}" d="M${x} ${clampY(p.lo)}V${clampY(p.hi)}M${x - 3} ${clampY(p.lo)}h6M${x - 3} ${clampY(p.hi)}h6"/>`,
        );
      }
      o.push(`<path class="c-line ${s.cls}" d="${path(s.points)}"/>`);
      if (s.dots || s.points.length < 3) {
        for (const p of s.points)
          if (p.y !== null)
            o.push(
              `<circle class="c-dot ${s.cls}${p.open ? " open" : ""}" cx="${X(p.x)}" cy="${clampY(p.y)}" r="3.6"/>`,
            );
      }
    }
    for (const m of spec.marks || []) {
      const p = spec.series[0].points.find((q) => q.x === m.x);
      if (!p || p.y === null) continue;
      const x = X(p.x);
      const y = clampY(p.y);
      o.push(
        m.kind === "seal"
          ? `<rect class="c-seal" x="${x - 5.5}" y="${y - 5.5}" width="11" height="11"/>`
          : `<circle class="c-ring" cx="${x}" cy="${y}" r="8"/>`,
      );
    }
    o.push(`<g class="c-hover" hidden><line class="c-cursor" y1="${PAD.t - 6}" y2="${h - PAD.b}"/></g>`);
    host.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" tabindex="0" role="img" aria-label="${esc(spec.label)}，左右方向键逐点读数">${o.join("")}</svg><div class="c-tip" hidden></div>`;
    geo = { xs, X, Y: clampY, w, h };
    at = -1;
  }

  function show(i: number) {
    if (!geo || !spec) return;
    const g0 = geo;
    at = Math.max(0, Math.min(geo.xs.length - 1, i));
    const x = geo.xs[at];
    const g = host.querySelector(".c-hover")!;
    const tip = host.querySelector<HTMLElement>(".c-tip")!;
    g.removeAttribute("hidden");
    let dots = "";
    for (const s of spec.series) {
      const p = s.points.find((q) => q.x === x);
      if (p && p.y !== null && !s.bars)
        dots += `<circle class="c-dot ${s.cls}" cx="${geo.X(x)}" cy="${geo.Y(p.y)}" r="4.5"/>`;
    }
    g.innerHTML = `<line class="c-cursor" x1="${geo.X(x)}" x2="${geo.X(x)}" y1="${PAD.t - 6}" y2="${geo.h - PAD.b}"/>${dots}`;
    const near = (spec.notes || []).filter((n) => Math.abs(g0.X(n.x) - g0.X(x)) < 5);
    tip.innerHTML = `<div class="c-tip-x">${esc(spec.tipTitle(x))}</div>${spec
      .tip(x)
      .map(
        (r) =>
          `<div class="c-tip-row"><i class="${r.cls || ""}"></i><b class="num">${esc(r.value)}</b><span>${esc(r.name)}</span></div>`,
      )
      .join("")}${near.map((n) => `<div class="c-tip-note">${esc(n.text)}</div>`).join("")}`;
    tip.hidden = false;
    const tw = tip.offsetWidth;
    const px = geo.X(x);
    tip.style.left = `${Math.max(0, Math.min(geo.w - tw, px + 14 + tw > geo.w ? px - tw - 14 : px + 14))}px`;
    tip.style.top = `${PAD.t}px`;
  }
  function hide() {
    at = -1;
    host.querySelector(".c-hover")?.setAttribute("hidden", "");
    const tip = host.querySelector<HTMLElement>(".c-tip");
    if (tip) tip.hidden = true;
  }

  host.addEventListener("pointermove", (ev) => {
    if (!geo) return;
    const { xs, X } = geo;
    const px = ev.clientX - host.getBoundingClientRect().left;
    let best = 0;
    xs.forEach((x, i) => {
      if (Math.abs(X(x) - px) < Math.abs(X(xs[best]) - px)) best = i;
    });
    if (best !== at) show(best);
  });
  host.addEventListener("pointerleave", hide);
  host.addEventListener("focusout", hide);
  host.addEventListener("keydown", (ev) => {
    if (!geo || (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight")) return;
    ev.preventDefault();
    show(at < 0 ? geo.xs.length - 1 : at + (ev.key === "ArrowLeft" ? -1 : 1));
  });
  let width = 0;
  const ro = new ResizeObserver(() => {
    if (host.clientWidth !== width) {
      width = host.clientWidth;
      draw();
    }
  });
  ro.observe(host);

  return {
    set(next) {
      // 轮询返回相同数据时不重画，保住读者正在看的读数
      const s = JSON.stringify(next);
      spec = next;
      if (s === sig) return;
      sig = s;
      draw();
    },
    destroy: () => ro.disconnect(),
  };
}
