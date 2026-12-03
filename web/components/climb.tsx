// 登梯图：外部引擎的每一档是一条横着的梯级，每条训练线是一条往上爬的曲线。
import { type PointerEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { dayOf, int, pct } from "../format";
import type { AnchorEntry, LadderEntry, NetEntry } from "../ladder";
import { budgetText } from "../strength";
import { niceTicks, tickCn } from "./chart";

export type ClimbAxis = "evals" | "date";

/** 每次评测时的累计评估次数；概览接口只有总数，按轮次平均折算。 */
const evalsAt = (e: NetEntry) => (e.run.total_evals / Math.max(1, e.run.current_round)) * e.milestone;
const signed = (v: number) => (v < -0.5 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("en-US");

/** 标签太近时依次往下推，保持原来的上下顺序。 */
function spread(ys: number[], gap: number) {
  const order = ys.map((y, i) => [y, i] as const).sort((a, b) => a[0] - b[0]);
  const out = [...ys];
  let last = -Infinity;
  for (const [y, i] of order) last = out[i] = Math.max(y, last + gap);
  return out;
}

export function Climb({
  entries,
  axis,
  focus,
  onFocus,
  onPick,
}: {
  entries: LadderEntry[];
  axis: ClimbAxis;
  /** 当前强调的选手 */
  focus: string | null;
  onFocus(id: string | null): void;
  onPick(id: string): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<[number, number]>([0, 0]);
  const [hover, setHover] = useState<string | null>(null);
  useLayoutEffect(() => {
    const el = host.current!;
    const measure = () => setSize([Math.round(el.clientWidth), Math.round(el.clientHeight)]);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const [w, h] = size;
  const narrow = w < 560;
  const g = useMemo(() => {
    if (!w || !h) return null;
    const anchors = entries.filter((e): e is AnchorEntry => e.kind === "anchor");
    const runs = new Map<string, NetEntry[]>();
    for (const e of entries) if (e.kind === "net") runs.set(e.run.id, [...(runs.get(e.run.id) ?? []), e]);
    const xOf = (e: NetEntry) => {
      if (axis === "evals") return evalsAt(e);
      const t = e.run.ratings.find((r) => r.milestone === e.milestone)?.completed_at;
      return t ? new Date(t).getTime() : NaN;
    };
    const lines = [...runs.values()].map((list) =>
      list
        .map((e) => ({ e, x: xOf(e) }))
        .filter((p) => Number.isFinite(p.x))
        .sort((a, b) => a.x - b.x),
    );
    const xs = lines.flat().map((p) => p.x);
    const pad = { l: 52, r: narrow ? 18 : 118, t: 30, b: 34 };
    const x0 = axis === "evals" ? 0 : Math.min(...xs);
    const x1 = Math.max(...xs, x0 + 1);
    const all = entries.map((e) => e.elo);
    const top = Math.max(...entries.map((e) => e.elo + (e.kind === "anchor" ? e.pm : 0)));
    const low = Math.min(...all);
    const room = (top - low || 100) * 0.06;
    const X = (v: number) => pad.l + ((v - x0) / (x1 - x0)) * (w - pad.l - pad.r);
    const Y = (v: number) => pad.t + ((top + room - v) / (top - low + 2 * room)) * (h - pad.t - pad.b);
    const pts = lines.map((l) => l.map(({ e, x }) => ({ e, x: X(x), y: Y(e.elo) })));
    const xTicks =
      axis === "evals"
        ? niceTicks(x0, x1, narrow ? 3 : 5).map((v) => [X(v), tickCn(v)] as const)
        : Array.from({ length: narrow ? 3 : 5 }, (_, i, a = narrow ? 2 : 4) => x0 + ((x1 - x0) * i) / a).map(
            (v) => [X(v), dayOf(new Date(v).toISOString()).slice(5)] as const,
          );
    const ends = pts.filter((l) => l.length).map((l) => l[l.length - 1]);
    return {
      pad,
      Y,
      anchors,
      pts,
      ends,
      xTicks,
      yTicks: niceTicks(low, top, 6),
      // 线名正好压在梯级上时往上挪，避免被横线穿过
      endY: spread(
        ends.map((p) => (anchors.some((a) => Math.abs(Y(a.elo) - p.y) < 10) ? p.y - 17 : p.y)),
        18,
      ),
      rungY: spread(anchors.map((a) => Y(a.elo)), 20),
    };
  }, [entries, axis, w, h, narrow]);

  const active = hover ?? focus;
  const activeEntry = entries.find((e) => e.id === active);
  const activeRun = activeEntry?.kind === "net" ? activeEntry.run.id : null;
  const flat = g?.pts.flat() ?? [];
  const near = (ev: PointerEvent | React.MouseEvent) => {
    const box = host.current!.getBoundingClientRect();
    const [px, py] = [ev.clientX - box.left, ev.clientY - box.top];
    const best = flat.reduce<[number, string | null]>(
      (b, p) => {
        const d = Math.hypot(p.x - px, p.y - py);
        return d < b[0] ? [d, p.e.id] : b;
      },
      [36, null],
    );
    return best[1];
  };
  const hit = hover ? flat.find((p) => p.e.id === hover) : undefined;

  return (
    <div
      className="climb"
      ref={host}
      onPointerMove={(ev) => {
        const id = near(ev);
        setHover(id);
        onFocus(id);
      }}
      onPointerLeave={() => {
        setHover(null);
        onFocus(null);
      }}
      onClick={(ev) => {
        const id = near(ev);
        if (id) onPick(id);
      }}
    >
      {g && (
        <svg
          width={w}
          height={h}
          viewBox={`0 0 ${w} ${h}`}
          role="img"
          aria-label={`登梯图：${g.pts.length} 条训练线相对 ${g.anchors.length} 个外部引擎档位的 Elo 变化`}
          style={{ cursor: hover ? "pointer" : undefined }}
        >
          <defs>
            <radialGradient id="st-black" cx="0.34" cy="0.28" r="0.8">
              <stop offset="0" stopColor="#6a655c" />
              <stop offset="0.5" stopColor="#24211b" />
              <stop offset="1" stopColor="#0d0c0a" />
            </radialGradient>
            <radialGradient id="st-white" cx="0.34" cy="0.28" r="0.8">
              <stop offset="0" stopColor="#fff" />
              <stop offset="0.55" stopColor="#f1ece0" />
              <stop offset="1" stopColor="#c9c0aa" />
            </radialGradient>
          </defs>
          {g.yTicks.map((t) => (
            <text key={t} className="c-tick" x={g.pad.l - 22} y={g.Y(t) + 4} textAnchor="end">
              {signed(t)}
            </text>
          ))}
          <line className="c-axis" x1={g.pad.l} x2={w - g.pad.r} y1={h - g.pad.b} y2={h - g.pad.b} />
          {g.xTicks.map(([x, text]) => (
            <g key={text + x}>
              <path className="c-cross" d={`M${x} ${h - g.pad.b}v5`} />
              <text className="c-tick" x={x} y={h - g.pad.b + 20} textAnchor="middle">
                {text}
              </text>
            </g>
          ))}

          {g.anchors.map((a, i) => {
            const y = g.Y(a.elo);
            const half = y - g.Y(a.elo + a.pm);
            return (
              <g key={a.id} className={active === a.id ? "rung on" : "rung"}>
                {half > 0 && (
                  <rect className="rung-band" x={g.pad.l} width={w - g.pad.l - g.pad.r} y={y - half} height={2 * half} />
                )}
                <line x1={g.pad.l} x2={w - g.pad.r} y1={y} y2={y} />
                <circle cx={g.pad.l} cy={y} r={9} fill="url(#st-white)" />
                <text x={g.pad.l + 18} y={g.rungY[i] - 7}>
                  {a.name}
                  <tspan className="rung-sub" dx="8">
                    {narrow ? a.budget && int(a.budget) : budgetText(a.budget)}
                  </tspan>
                </text>
              </g>
            );
          })}

          {g.pts.map((line) => {
            if (!line.length) return null;
            const end = line[line.length - 1];
            const run = end.e.run;
            const dim = activeRun !== null && activeRun !== run.id;
            return (
              <g key={run.id} className={dim ? "climb-run dim" : "climb-run"}>
                <path d={`M${line.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join("L")}`} />
                {line.map((p) => {
                  const big = p === end || p.e.top;
                  return (
                    <g key={p.e.id}>
                      {p.e.top && <circle className="climb-top" cx={p.x} cy={p.y} r={13.5} />}
                      <circle
                        className={p.e.confident ? "climb-dot" : "climb-dot open"}
                        cx={p.x}
                        cy={p.y}
                        r={p.e.id === active ? 10 : big ? 9 : 4}
                        fill={p.e.confident ? "url(#st-black)" : undefined}
                      />
                    </g>
                  );
                })}
                {!narrow && (
                  <text className="climb-name" x={end.x + 18} y={g.endY[g.ends.indexOf(end)] + 5}>
                    {run.title}
                  </text>
                )}
                {/* 窄屏右边没有留白：靠右的线名写在棋子左下，其余写在右下 */}
                {narrow && (
                  <text
                    className="climb-name"
                    x={end.x > w * 0.6 ? end.x + 8 : end.x + 12}
                    y={end.y + (end.x > w * 0.6 ? 30 : 22)}
                    textAnchor={end.x > w * 0.6 ? "end" : "start"}
                  >
                    {run.title}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      {hit && (
        <div
          className="c-tip"
          style={{
            top: Math.max(4, hit.y - 96),
            left: hit.x > w / 2 ? undefined : hit.x + 18,
            right: hit.x > w / 2 ? w - hit.x + 18 : undefined,
          }}
        >
          <div className="c-tip-x">
            {hit.e.run.title} · 第 {hit.e.milestone} 轮
          </div>
          <div className="c-tip-row">
            <b className="num">{signed(hit.e.elo)}</b>
            <span>± {Math.round(hit.e.pm)}</span>
          </div>
          {g!.anchors.map((a) => {
            const r = hit.e.records.find((x) => x.opponent === a.id);
            return (
              r && (
                <div className="c-tip-row" key={a.id}>
                  <b className="num">{pct(r.score, 0)}</b>
                  <span>
                    对 {a.name} {a.budget && int(a.budget)}
                  </span>
                </div>
              )
            );
          })}
        </div>
      )}
    </div>
  );
}
