// 首页的棋力小曲线。
import { int, pct } from "../format";
import type { CheckpointHistory } from "../ladder";
import type { StrengthSummary } from "../strength";

const [W, H, PAD] = [420, 92, 10];

export function Spark({ summary, history }: { summary: StrengthSummary; history: CheckpointHistory | null }) {
  const pts = history
    ? history.points.map(p => ({ milestone: p.milestone, score: p.elo }))
    : (summary.group?.points ?? []).map(p => ({ milestone: p.milestone, score: p.rate.score }));
  if (pts.length < 2) return null;
  const latest = pts.at(-1)!;
  const strongest = !history && pts.find(p => p.milestone === summary.strongest?.milestone);
  const x0 = pts[0].milestone;
  const x1 = latest.milestone;
  const X = (m: number) => PAD + ((m - x0) / (x1 - x0)) * (W - 2 * PAD);
  const low = history ? Math.min(...pts.map(p => p.score)) : 0;
  const top = Math.max(history ? low + 1 : 0.6, ...pts.map(p => p.score));
  const Y = (s: number) => H - PAD - ((s - low) / (top - low)) * (H - 2 * PAD);
  const at = (p: (typeof pts)[number]) => [X(p.milestone), Y(p.score)] as const;
  const [lx, ly] = at(latest);
  const label = history ? "天梯分" : "胜率";
  const fmt = history ? (score: number) => int(Math.round(score)) : pct;
  return (
    <svg
      className="spark"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`${label}从第 ${x0} 轮的 ${fmt(pts[0].score)} 到第 ${x1} 轮的 ${fmt(latest.score)}`}
    >
      {!history && <>
      <line className="c-grid" x1={PAD} x2={W - PAD} y1={Y(0.5)} y2={Y(0.5)} />
      <text className="c-reftext" x={PAD} y={Y(0.5) - 5}>
        50%
      </text>
      </>}
      <path className="c-line ink" d={`M${pts.map((p) => at(p).map((v) => v.toFixed(1)).join(" ")).join("L")}`} />
      <circle className="c-dot" cx={lx} cy={ly} r={4} />
      {strongest && (
        <rect className="c-seal" x={at(strongest)[0] - 6} y={at(strongest)[1] - 6} width={12} height={12} />
      )}
    </svg>
  );
}
