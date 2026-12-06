// 手写 SVG 曲线：细网格、误差棒、十字准线读数、键盘左右移动。
import { type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cnText } from "../format";

export interface ChartPoint {
  x: number;
  y: number | null;
  base?: number;
  lo?: number | null;
  hi?: number | null;
  /** 空心：读数不可信 */
  open?: boolean;
}
export interface ChartSeries {
  cls: string;
  points: ChartPoint[];
  /** 平滑时垫在下面的原始曲线 */
  faint?: ChartPoint[];
  dots?: boolean;
  bars?: boolean;
  /** 误差画成连续的浅色带。个别误差特别大的点不撑开纵轴，超出部分裁掉 */
  band?: boolean;
}
export interface TipRow {
  cls?: string;
  value: ReactNode;
  name: string;
}
export interface ChartSpec {
  label: string;
  empty: string;
  xFmt(v: number): string;
  yFmt(v: number): string;
  /** 横轴是整数（轮次、次数），刻度不取小数 */
  xInt?: boolean;
  /** 几张图要对齐时，固定横轴范围 */
  xDomain?: readonly [number, number];
  yLog?: boolean;
  yMin?: number;
  yMax?: number;
  series: ChartSeries[];
  refLine?: { y: number; text: string };
  /** 正常范围，画成底色，不影响纵轴范围。alert 为真时把范围外的原始值标红 */
  normal?: { lo: number; hi: number; alert?: boolean };
  /** 另外要标红的横坐标 */
  alerts?: number[];
  /** 直接写在图上的标注 */
  marks?: { x: number; kind: "seal" | "ring"; text: string }[];
  notes?: { x: number; text: string }[];
  tip(x: number): TipRow[];
  tipTitle(x: number): ReactNode;
}

/** 横轴上的一段 */
export type Span = readonly [number, number];

/** 只画这一段，纵轴随之重算。 */
export function clip<T extends Pick<ChartSpec, "series">>(spec: T, span: Span | undefined): T {
  if (!span) return spec;
  const inside = (points: ChartPoint[]) => points.filter((p) => p.x >= span[0] && p.x <= span[1]);
  return { ...spec, xDomain: span, series: spec.series.map((s) => ({ ...s, points: inside(s.points), faint: s.faint && inside(s.faint) })) };
}

/** 放大以后，写明看的是哪一段，点一下或按 Esc 回到全部。 */
export function ZoomOut({ rounds, onReset }: { rounds: Span; onReset(): void }) {
  useEffect(() => {
    const key = (ev: globalThis.KeyboardEvent) => { if (ev.key === "Escape") onReset(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  return <button type="button" className="zoom-out" onClick={onReset}><span className="num">第{rounds[0]}–{rounds[1]}轮</span><u>全部</u></button>;
}

const PAD = { l: 54, r: 22, t: 16, b: 36 };
/** 刻度疏密跟着图的大小走：纵轴大约每这么多像素一条线，横轴大约每这么多像素一个刻度 */
const Y_TICK_PX = 28;
const X_TICK_PX = 130;
/** 横向拖动超过这么多像素才算选一段，避免误点 */
const MIN_DRAG = 8;

/**
 * 大约 count 格的整齐刻度。间隔取 1、2、2.5、5 乘 10 的幂里最接近的一档，
 * 不总往大里取：总往大取时，刻度常常只剩想要的一半。minStep 给了时间隔是它的整数倍。
 */
export function niceTicks(lo: number, hi: number, count: number, minStep = 0) {
  const step0 = Math.max((hi - lo || 1) / Math.max(1, count), minStep);
  const mag = 10 ** Math.floor(Math.log10(step0));
  const off = (s: number) => Math.abs(Math.log(s / step0));
  const steps = [0.5, 1, 2, 2.5, 5, 10]
    .map((m) => m * mag)
    .filter((s) => !minStep || (s >= minStep && Number.isInteger(Math.round((s / minStep) * 1e9) / 1e9)))
    .sort((a, b) => off(a) - off(b));
  // 用格数乘间隔，不累加，免得出现 0.30000000000000004
  const at = (step: number) => {
    const out: number[] = [];
    for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + step * 1e-6; k++) out.push(Number((k * step).toPrecision(12)) || 0);
    return out;
  };
  // 最接近的一档只落下一个刻度时（窄图常见），退到能落下两个的一档
  const fits = steps.find((s) => s <= step0 * 2.5 && at(s).length >= 2);
  return at(fits ?? steps[0]);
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

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function layout(spec: ChartSpec, w: number, h: number) {
  const drawn = spec.series.flatMap((s) => s.points.filter((p) => finite(p.y)));
  if (!drawn.length) return null;
  const xs = [...new Set(drawn.map((p) => p.x))].sort((a, b) => a - b);
  let [x0, x1] = spec.xDomain ?? [xs[0], xs[xs.length - 1]];
  if (x0 === x1) {
    x0 -= 0.5;
    x1 += 0.5;
  }
  const ys = spec.series
    .flatMap((s) => {
      const spread = (p: ChartPoint) => (finite(p.lo) && finite(p.hi) ? p.hi - p.lo : 0);
      const typical = s.points.map(spread).sort((a, b) => a - b)[s.points.length >> 1];
      return [...s.points, ...(s.faint ?? [])].flatMap((p) => (s.band && spread(p) > 1.5 * typical ? [p.y] : [p.y, p.lo, p.hi]));
    })
    .filter(finite);
  const log = Boolean(spec.yLog) && Math.min(...ys) > 0;
  const refs = spec.refLine ? [spec.refLine.y] : [];
  let y0 = spec.yMin ?? Math.min(...ys, ...refs);
  let y1 = spec.yMax ?? Math.max(...ys, ...refs);
  if (log) {
    y0 = Math.min(...ys) * 0.94;
    y1 = Math.max(...ys) * 1.06;
  } else {
    const pad = (y1 - y0 || Math.abs(y1) || 1) * 0.08;
    if (spec.yMin === undefined) y0 -= pad;
    if (spec.yMax === undefined) y1 += pad;
  }
  const f = log ? Math.log10 : (v: number) => v;
  const bottom = h - PAD.b;
  const X = (v: number) => PAD.l + ((v - x0) / (x1 - x0)) * (w - PAD.l - PAD.r);
  const Y = (v: number) => {
    const y = bottom - ((f(v) - f(y0)) / (f(y1) - f(y0))) * (bottom - PAD.t);
    return Math.max(PAD.t, Math.min(bottom, y));
  };
  return {
    xs,
    X,
    Y,
    at: (px: number) => x0 + ((px - PAD.l) / (w - PAD.l - PAD.r)) * (x1 - x0),
    bottom,
    yTicks: log ? logTicks(y0, y1) : niceTicks(y0, y1, Math.max(2, (bottom - PAD.t) / Y_TICK_PX)),
    xTicks: niceTicks(x0, x1, Math.max(2, (w - PAD.l - PAD.r) / X_TICK_PX), spec.xInt ? 1 : 0),
    refVisible: spec.refLine !== undefined && spec.refLine.y >= y0 && spec.refLine.y <= y1,
    notes: (spec.notes ?? []).filter((n) => n.x >= x0 && n.x <= x1),
  };
}
type Layout = NonNullable<ReturnType<typeof layout>>;

function pathOf(points: ChartPoint[], { X, Y }: Layout) {
  let d = "";
  let pen = false;
  for (const p of points) {
    if (!finite(p.y)) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${X(p.x).toFixed(1)} ${Y(p.y).toFixed(1)}`;
    pen = true;
  }
  return d;
}

function Series({ s, g, w }: { s: ChartSeries; g: Layout; w: number }) {
  const { X, Y, bottom, xs } = g;
  if (s.bars) {
    const bw = Math.max(1.5, Math.min(14, ((w - PAD.l - PAD.r) / Math.max(1, xs.length)) * 0.6));
    return s.points.map((p) =>
      p.y ? (
        <rect
          key={p.x}
          className={`c-bar ${s.cls}`}
          x={X(p.x) - bw / 2}
          width={bw}
          y={Y(p.y)}
          height={(p.base===undefined?bottom:Y(p.base)) - Y(p.y)}
        />
      ) : null,
    );
  }
  return (
    <>
      {s.faint && <path className={`c-faint ${s.cls}`} d={pathOf(s.faint, g)} />}
      {s.band && (
        <path
          className="c-band"
          d={`${pathOf(s.points.map((p) => ({ x: p.x, y: p.hi ?? p.y })), g)}${pathOf(s.points.toReversed().map((p) => ({ x: p.x, y: p.lo ?? p.y })), g).replace("M", "L")}Z`}
        />
      )}
      {!s.band && s.points.map((p) =>
        finite(p.lo) && finite(p.hi) && p.y !== null ? (
          <path
            key={p.x}
            className={`c-err ${s.cls}`}
            d={`M${X(p.x)} ${Y(p.lo)}V${Y(p.hi)}M${X(p.x) - 3} ${Y(p.lo)}h6M${X(p.x) - 3} ${Y(p.hi)}h6`}
          />
        ) : null,
      )}
      <path className={`c-line ${s.cls}`} d={pathOf(s.points, g)} />
      {(s.dots || s.points.length < 3) &&
        s.points.map((p) =>
          finite(p.y) ? (
            <circle
              key={p.x}
              className={`c-dot ${s.cls}${p.open ? " open" : ""}`}
              cx={X(p.x)}
              cy={Y(p.y)}
              r={3.6}
            />
          ) : null,
        )}
    </>
  );
}

/** 最强写在误差棒上方，最新写在下方；靠近左右边缘时向内对齐。 */
function Mark({ m, g, w, spec }: { m: NonNullable<ChartSpec["marks"]>[number]; g: Layout; w: number; spec: ChartSpec }) {
  const p = spec.series[0].points.find((q) => q.x === m.x);
  if (!p || !finite(p.y)) return null;
  const [cx, cy] = [g.X(p.x), g.Y(p.y)];
  const seal = m.kind === "seal";
  const below = g.Y(finite(p.lo) ? p.lo : p.y) + 19;
  const up = seal || below > g.bottom - 4;
  return (
    <g className={`c-mark ${m.kind}`}>
      {seal ? (
        <rect className="c-seal" x={cx - 6} y={cy - 6} width={12} height={12} />
      ) : (
        <circle className="c-ring" cx={cx} cy={cy} r={8} />
      )}
      <text
        x={cx}
        y={up ? Math.max(13, g.Y(finite(p.hi) ? p.hi : p.y) - 9) : below}
        textAnchor={cx > w - 70 ? "end" : cx < PAD.l + 40 ? "start" : "middle"}
      >
        {m.text}
      </text>
    </g>
  );
}

export function Chart({
  id,
  spec,
  height = 210,
  selected,
  onSelect,
  cursor,
  onZoom,
}: {
  id: string;
  spec: ChartSpec;
  height?: number;
  /** 当前选中的横坐标；传了 onSelect 时点图可以选点 */
  selected?: number;
  onSelect?(x: number): void;
  /** 几张图共用一个读数位置。读数写在图外，图里只画线和点 */
  cursor?: { at: number | null; set(x: number | null): void };
  /** 传了就可以左右拖动选一段放大；双击传回 null，表示看全部 */
  onZoom?(span: Span | null): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  // 记住读数的横坐标而不是序号：新数据到来时读者看的还是同一个点
  const [own, setOwn] = useState<number | null>(null);
  /** 正在拖动的范围，单位是图里的像素 */
  const [drag, setDrag] = useState<Span | null>(null);
  const at = cursor ? cursor.at : own;
  const setAt = cursor ? cursor.set : setOwn;

  useLayoutEffect(() => {
    const el = host.current!;
    // 窗口最小化或被藏起来时宽度是 0，保留原来的图，不清空重画
    const measure = () => el.clientWidth && setW(Math.round(el.clientWidth));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const g = useMemo(() => (w ? layout(spec, w, height) : null), [spec, w, height]);
  const x = !g || at === null ? null : cursor ? g.xs.reduce((a, b) => (Math.abs(b - at) < Math.abs(a - at) ? b : a)) : g.xs.includes(at) ? at : null;

  useLayoutEffect(() => {
    const el = tip.current;
    if (!el || !g || x === null) return;
    const px = g.X(x);
    const tw = el.offsetWidth;
    el.style.left = `${Math.max(0, Math.min(w - tw, px + 14 + tw > w ? px - tw - 14 : px + 14))}px`;
  });

  if (!g)
    return (
      <div className="chart" id={id} ref={host} onDoubleClick={onZoom && (() => onZoom(null))}>
        {w > 0 && (
          <div className="chart-empty" style={{ height }}>
            <p>{spec.empty}</p>
          </div>
        )}
      </div>
    );

  const pixel = (clientX: number) => clientX - host.current!.getBoundingClientRect().left;
  const inPlot = (clientX: number) => Math.max(PAD.l, Math.min(w - PAD.r, pixel(clientX)));
  const nearest = (clientX: number) => {
    const px = pixel(clientX);
    return g.xs.reduce((best, v) => (Math.abs(g.X(v) - px) < Math.abs(g.X(best) - px) ? v : best));
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.key === "Enter" && x !== null) return onSelect?.(x);
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    ev.preventDefault();
    const i = x === null ? g.xs.length : g.xs.indexOf(x);
    setAt(g.xs[Math.max(0, Math.min(g.xs.length - 1, i + (ev.key === "ArrowLeft" ? -1 : 1)))]);
  };

  return (
    <div
      className={onZoom ? "chart zoom" : "chart"}
      id={id}
      ref={host}
      onMouseDown={onZoom && ((ev) => ev.preventDefault())}
      onPointerDown={onZoom && ((ev: PointerEvent) => {
        if (ev.button !== 0 || !ev.isPrimary) return;
        host.current!.setPointerCapture(ev.pointerId);
        setDrag([inPlot(ev.clientX), inPlot(ev.clientX)]);
      })}
      onPointerMove={(ev: PointerEvent) => {
        setAt(nearest(ev.clientX));
        if (drag) setDrag([drag[0], inPlot(ev.clientX)]);
      }}
      onPointerUp={(ev: PointerEvent) => {
        if (!drag) return;
        const [from, to] = [drag[0], inPlot(ev.clientX)].sort((a, b) => a - b);
        setDrag(null);
        if (to - from >= MIN_DRAG) onZoom?.([g.at(from), g.at(to)]);
      }}
      onPointerCancel={() => setDrag(null)}
      onPointerLeave={() => setAt(null)}
      onDoubleClick={onZoom && (() => onZoom(null))}
    >
      <svg
        width={w}
        height={height}
        viewBox={`0 0 ${w} ${height}`}
        className={onSelect && "pick"}
        tabIndex={0}
        role="img"
        aria-label={`${spec.label}，按左右方向键逐点查看${onSelect ? "，回车选中" : ""}${onZoom ? "，左右拖动放大一段" : ""}`}
        onClick={onSelect && ((ev) => onSelect(nearest(ev.clientX)))}
        onKeyDown={key}
        onBlur={() => setAt(null)}
      >
        {spec.normal && g.Y(spec.normal.lo) > g.Y(spec.normal.hi) && (
          <rect className="c-normal" x={PAD.l} width={w - PAD.l - PAD.r} y={g.Y(spec.normal.hi)} height={g.Y(spec.normal.lo) - g.Y(spec.normal.hi)} />
        )}
        {g.yTicks.map((t) => (
          <g key={t}>
            <line className="c-grid" x1={PAD.l} x2={w - PAD.r} y1={g.Y(t)} y2={g.Y(t)} />
            <text className="c-tick" x={PAD.l - 8} y={g.Y(t) + 3.5} textAnchor="end">
              {spec.yFmt(t)}
            </text>
          </g>
        ))}
        {g.xTicks.map((t) => (
          <g key={t}>
            <path className="c-cross" d={`M${g.X(t)} ${g.bottom - 3}v6M${g.X(t) - 3} ${g.bottom}h6`} />
            {!(cursor && x !== null && Math.abs(g.X(t) - g.X(x)) < 52) && (
              <text className="c-tick" x={g.X(t)} y={g.bottom + 24} textAnchor={g.X(t) > w - 36 ? "end" : "middle"}>
                {spec.xFmt(t)}
              </text>
            )}
          </g>
        ))}
        <line className="c-axis" x1={PAD.l} x2={w - PAD.r} y1={g.bottom} y2={g.bottom} />
        {g.refVisible && spec.refLine && (
          <>
            <line
              className="c-ref"
              x1={PAD.l}
              x2={w - PAD.r}
              y1={g.Y(spec.refLine.y)}
              y2={g.Y(spec.refLine.y)}
            />
            <text className="c-reftext" x={PAD.l + 4} y={g.Y(spec.refLine.y) - 5}>
              {spec.refLine.text}
            </text>
          </>
        )}
        {selected !== undefined && g.xs.includes(selected) && (
          <rect className="c-select" x={g.X(selected) - 11} y={PAD.t - 6} width={22} height={g.bottom - PAD.t + 6} />
        )}
        {g.notes.map((n, i) => (
          <path
            key={i}
            className="c-note"
            d={`M${g.X(n.x)} ${PAD.t - 8}l4 -6h-8z M${g.X(n.x)} ${PAD.t - 8}V${g.bottom}`}
          />
        ))}
        {spec.series.map((s, i) => (
          <Series key={i} s={s} g={g} w={w} />
        ))}
        {spec.series.flatMap((s, i) => (s.faint ?? s.points).map((p) => finite(p.y) && (spec.alerts?.includes(p.x) || (spec.normal?.alert && (p.y < spec.normal.lo || p.y > spec.normal.hi))) && (
          <circle key={`${i}-${p.x}`} className="c-alert" cx={g.X(p.x)} cy={g.Y(p.y)} r={3} />
        )))}
        {spec.marks?.map((m) => (
          <Mark key={m.kind} m={m} g={g} w={w} spec={spec} />
        ))}
        {drag && Math.abs(drag[1] - drag[0]) >= MIN_DRAG && (
          <rect className="c-drag" x={Math.min(...drag)} width={Math.abs(drag[1] - drag[0])} y={PAD.t - 6} height={g.bottom - PAD.t + 6} />
        )}
        {x !== null && (
          <g>
            <line className="c-cursor" x1={g.X(x)} x2={g.X(x)} y1={PAD.t - 6} y2={g.bottom} />
            {cursor && <text className="c-at" x={g.X(x)} y={g.bottom + 24} textAnchor={g.X(x) > w - 40 ? "end" : "middle"}>{spec.tipTitle(x)}</text>}
            {spec.series.map((s, i) => {
              const p = s.points.find((q) => q.x === x);
              return p && finite(p.y) && !s.bars ? (
                <circle key={i} className={`c-dot ${s.cls}`} cx={g.X(x)} cy={g.Y(p.y)} r={4.5} />
              ) : null;
            })}
          </g>
        )}
      </svg>
      {x !== null && !cursor && (
        <div className="c-tip" ref={tip} style={{ top: PAD.t }}>
          <div className="c-tip-x">{spec.tipTitle(x)}</div>
          {spec.tip(x).map((r, i) => (
            <div className="c-tip-row" key={i}>
              <i className={r.cls} />
              <b className="num">{r.value}</b>
              <span>{r.name}</span>
            </div>
          ))}
          {g.notes
            .filter((n) => Math.abs(g.X(n.x) - g.X(x)) < 5)
            .map((n, i) => (
              <div className="c-tip-note" key={i}>
                {n.text}
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

/** 刻度上的中文数量级，去掉多余的 .00 */
export const tickCn = (v: number) => cnText(v).replace(/\.0+(?=[万亿]|$)/, "");
