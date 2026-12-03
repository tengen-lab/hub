// 首页的棋力小曲线：对同一个对手，每次评测的胜率。
import { pct } from "../format";
import type { StrengthSummary } from "../strength";

const [W, H, PAD] = [420, 92, 10];

export function Spark({ summary }: { summary: StrengthSummary }) {
  const { group, latest, strongest } = summary;
  if (!group || !latest || group.points.length < 2) return null;
  const pts = group.points;
  const x0 = pts[0].milestone;
  const x1 = latest.milestone;
  const X = (m: number) => PAD + ((m - x0) / (x1 - x0)) * (W - 2 * PAD);
  const top = Math.max(0.6, ...pts.map((p) => p.rate.score));
  const Y = (s: number) => H - PAD - (s / top) * (H - 2 * PAD);
  const at = (p: (typeof pts)[number]) => [X(p.milestone), Y(p.rate.score)] as const;
  const [lx, ly] = at(latest);
  return (
    <svg
      className="spark"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`胜率从第 ${x0} 轮的 ${pct(pts[0].rate.score)} 到第 ${x1} 轮的 ${pct(latest.rate.score)}`}
    >
      <line className="c-grid" x1={PAD} x2={W - PAD} y1={Y(0.5)} y2={Y(0.5)} />
      <text className="c-reftext" x={PAD} y={Y(0.5) - 5}>
        50%
      </text>
      <path className="c-line ink" d={`M${pts.map((p) => at(p).map((v) => v.toFixed(1)).join(" ")).join("L")}`} />
      <circle className="c-dot" cx={lx} cy={ly} r={4} />
      {strongest && (
        <rect className="c-seal" x={at(strongest)[0] - 6} y={at(strongest)[1] - 6} width={12} height={12} />
      )}
    </svg>
  );
}
