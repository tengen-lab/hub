// 谱线、最新 / 最强双指标。
import type { StrengthSummary } from "../strength";
import { MIN_GAMES } from "../strength";
import { int, pct } from "../format";
import type { RatedRun } from "../types";

/** 一条横线，每个里程碑是一枚子。 */
export function Spine({
  run,
  summary,
  big = false,
}: {
  run: RatedRun;
  summary: StrengthSummary;
  big?: boolean;
}) {
  const span = Math.max(1, run.target_rounds);
  const at = (r: number) => `${((100 * r) / span).toFixed(2)}%`;
  const evals = new Map(run.ratings.map((e) => [e.milestone, e]));
  const step = Math.max(1, run.milestone_interval || 1);
  // 里程碑太密时只画刻度，保留已评测的棋子
  const every = Math.max(1, Math.ceil(span / step / (big ? 64 : 48)));
  const stones = [];
  for (let m = step, i = 1; m <= span; m += step, i++) {
    const e = evals.get(m);
    if (!e && i % every) continue;
    const best = summary.strongest?.milestone === m;
    const last = summary.latest?.milestone === m;
    const done = e?.status === "completed";
    const cls = best ? "best" : !e ? "future" : done ? "done" : "wait";
    const text = best ? "最强可信" : last ? "最近评测" : !e ? "未到" : done ? "已评测" : "等待评测";
    stones.push(
      <i
        key={m}
        className={`sp ${cls}${last ? " last" : ""}`}
        style={{ left: at(m) }}
        title={`第 ${m} 轮 · ${text}`}
      />,
    );
  }
  return (
    <div
      className={big ? "spine big" : "spine"}
      role="img"
      aria-label={`已训练 ${run.current_round} / ${run.target_rounds} 轮`}
    >
      <div className="sp-line">
        <b style={{ width: at(Math.min(run.current_round, span)) }} />
        {stones}
      </div>
      <div className="sp-scale num">
        <span>第 0 轮</span>
        <span>
          已训练 <b>{run.current_round}</b> / {run.target_rounds} 轮
        </span>
      </div>
    </div>
  );
}

export const SpineLegend = () => (
  <div className="sp-legend">
    {[
      ["done", "已评测的里程碑"],
      ["done last", "最近一次评测"],
      ["best", "最强可信"],
      ["wait", "等待评测"],
    ].map(([cls, text]) => (
      <span key={cls}>
        <i className={`sp ${cls}`} />
        {text}
      </span>
    ))}
  </div>
);

export function DualStatus({ run, summary }: { run: RatedRun; summary: StrengthSummary }) {
  const { latest, strongest } = summary;
  const behind = latest ? run.current_round - latest.milestone : 0;
  return (
    <dl className="dual">
      <div className="dual-last">
        <dt>
          <i />
          最新权重
        </dt>
        <dd>
          <b className="num">第 {latest ? latest.milestone : run.current_round} 轮</b>
          {latest ? (
            <>
              <span className="num">
                {pct(latest.match.score)} · {int(latest.match.games)} 盘
              </span>
              <em>
                {behind > 0
                  ? `训练已到第 ${run.current_round} 轮，最近 ${behind} 轮尚未评测`
                  : latest.match.kind === "smoke"
                    ? "流程测试，不反映棋力"
                    : latest.confident
                      ? "对局数足够，结果可信"
                      : "对局较少或误差较大，仅供参考"}
              </em>
            </>
          ) : (
            <em>尚未评测</em>
          )}
        </dd>
      </div>
      <div className="dual-best">
        <dt>
          <i />
          最强可信权重
        </dt>
        <dd>
          {strongest ? (
            <>
              <b className="num">第 {strongest.milestone} 轮</b>
              <span className="num">
                {pct(strongest.match.score)} · {int(strongest.match.games)} 盘
              </span>
              <em>
                {strongest.milestone === latest?.milestone
                  ? "最新评测即为当前最强"
                  : "之后的权重未能稳定超过它"}
              </em>
            </>
          ) : (
            <>
              <b>暂无</b>
              <em>至少 {MIN_GAMES} 盘且误差足够小才会评定</em>
            </>
          )}
        </dd>
      </div>
    </dl>
  );
}
