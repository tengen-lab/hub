// 天梯：一个棋种一张榜，外部引擎各档位和我们的权重排在一起。
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import { gameSpec } from "../boards";
import { niceTicks } from "../components/chart";
import { int, pct } from "../format";
import { useOverview, useTitle } from "../hooks";
import { buildLadder, ladderPools, type LadderEntry, type LadderPool } from "../ladder";
import { DemoToggle } from "../shell";
import { budgetText, ruleShort } from "../strength";
import { DemoChip, Seg } from "../ui";

const signed = (v: number) => (v < -0.5 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("en-US");
const nameOf = (e: LadderEntry) => (e.kind === "anchor" ? e.name : e.run.title);
const subOf = (e: LadderEntry) => (e.kind === "anchor" ? budgetText(e.budget) : `第 ${e.milestone} 轮`);

function Row({
  e,
  rank,
  at,
  ticks,
  byId,
}: {
  e: LadderEntry;
  rank: number;
  ticks: number[];
  at(elo: number): string;
  byId: Map<string, LadderEntry>;
}) {
  const [open, setOpen] = useState(false);
  const net = e.kind === "net" ? e : null;
  const records = e.records
    .flatMap((r) => {
      const o = byId.get(r.opponent);
      return o ? [{ r, o }] : [];
    })
    .sort((a, b) => b.o.elo - a.o.elo);
  const cls = `lad ${e.kind}${net?.top ? " best" : ""}${net && !net.confident ? " open" : ""}`;
  return (
    <li className={cls}>
      <button type="button" className="lad-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="lad-rank num">{rank}</span>
        <span className="lad-name">
          <b>{nameOf(e)}</b>
          <span className="num">{subOf(e)}</span>
          {net?.top && <span className="tag best">最强</span>}
          {net?.latest && <span className="tag">最新</span>}
          {net && !net.confident && (
            <span className="tag" title="盘数太少或误差太大">
              暂定
            </span>
          )}
        </span>
        <span className="lad-track" aria-hidden="true">
          {ticks.map((t) => (
            <i key={t} className="lad-tick" style={{ left: at(t) }} />
          ))}
          <i className="lad-err" style={{ left: at(e.elo - e.pm), right: `calc(100% - ${at(e.elo + e.pm)})` }} />
          <i className="lad-dot" style={{ left: at(e.elo) }} />
        </span>
        <span className="lad-elo num">
          <b>{signed(e.elo)}</b>
          <small title={e.pm > 0 ? "约 95% 的误差范围" : "计分起点"}>{e.pm > 0 ? `± ${Math.round(e.pm)}` : "起点"}</small>
        </span>
      </button>
      {open && (
        <div className="lad-more">
          <ul>
            {records.map(({ r, o }) => (
              <li key={o.id}>
                <span>
                  {nameOf(o)} <span className="num quiet">{subOf(o)}</span>
                </span>
                <span className="lad-bar" aria-hidden="true">
                  <i style={{ width: pct(e.kind === "net" ? r.score : 1 - r.score) }} />
                </span>
                <b className="num">{pct(e.kind === "net" ? r.score : 1 - r.score)}</b>
                <span className="num quiet">
                  {r.wins === null
                    ? `${int(r.games)} 盘`
                    : e.kind === "net"
                      ? `${r.wins} 胜 ${r.draws} 和 ${r.losses} 负`
                      : `${r.losses} 胜 ${r.draws} 和 ${r.wins} 负`}
                </span>
              </li>
            ))}
          </ul>
          {net && (
            <Link to="/runs/$id" params={{ id: net.run.id }}>
              打开训练线
            </Link>
          )}
        </div>
      )}
    </li>
  );
}

function Board({ pool, filters }: { pool: LadderPool; filters: ReactNode }) {
  const { entries, unlinked } = useMemo(() => buildLadder(pool), [pool]);
  const [all, setAll] = useState<"key" | "all">("key");
  const [budget, setBudget] = useState<string>();
  const nets = entries.filter((e) => e.kind === "net");
  const budgets = [...new Set(nets.map((e) => e.budget ?? 0))].sort((a, b) => a - b);
  const active = budgets.map(String).includes(budget ?? "") ? Number(budget) : budgets[0];
  const shown = entries.filter(
    (e) => e.kind === "anchor" || ((e.budget ?? 0) === active && (all === "all" || e.best || e.latest)),
  );
  const byId = new Map(shown.map((e) => [e.id, e])); // 展开战绩时只列榜上看得到的选手
  const lo = Math.min(...shown.map((e) => e.elo - e.pm));
  const hi = Math.max(...shown.map((e) => e.elo + e.pm));
  const pad = (hi - lo) * 0.04 || 50;
  const at = (elo: number) => `${((100 * (elo - lo + pad)) / (hi - lo + 2 * pad)).toFixed(2)}%`;
  const ticks = niceTicks(lo, hi, 5);
  const base = entries.find((e) => e.kind === "anchor" && e.pm === 0);
  return (
    <>
      <div className="controls games-filter">
        {filters}
        <Seg<"key" | "all">
          label="权重"
          value={all}
          options={[
            ["key", "最强和最新"],
            ["all", `全部 ${nets.filter((e) => (e.budget ?? 0) === active).length} 个`],
          ]}
          onChange={setAll}
        />
        {budgets.length > 1 && (
          <Seg
            label="天元每步"
            value={String(active)}
            options={budgets.map((b) => [String(b), `${int(b)} 次评估`] as const)}
            onChange={setBudget}
          />
        )}
      </div>
      <div className="ladder">
        <div className="lad-axis num" aria-hidden="true">
          <span className="lad-scale">
            {ticks.map((t) => (
              <span key={t} style={{ left: at(t) }}>
                {signed(t)}
              </span>
            ))}
          </span>
          <span className="lad-elo">Elo</span>
        </div>
        <ol>
          {shown.map((e, i) => (
            <Row key={e.id} e={e} rank={i + 1} at={at} ticks={ticks} byId={byId} />
          ))}
        </ol>
      </div>
      <p className="lad-base">
        {base && `0 分 = ${nameOf(base)} ${subOf(base)}`}
        {unlinked > 0 && ` · 另有 ${unlinked} 个权重没有共同对手，未列入`} · <Link to="/guide">分数怎么算的</Link>
      </p>
    </>
  );
}

export function LadderPage() {
  useTitle("天梯");
  const { overview, demo } = useOverview();
  const { pool: want } = useSearch({ from: "/ladder" });
  const navigate = useNavigate();
  const pools = useMemo(() => ladderPools(overview?.runs ?? []), [overview?.runs]);
  const pool = pools.find((p) => p.key === want) ?? pools[0];
  const pick = (key: string) => void navigate({ to: "/ladder", search: { pool: key }, replace: true });
  const games = [...new Set(pools.map((p) => p.game))];
  const rules = pools.filter((p) => p.game === pool?.game);
  return (
    <>
      <div className="page-head">
        <h1>
          天梯
          {demo && <DemoChip />}
        </h1>
      </div>
      {!overview ? (
        <p className="quiet loading">正在加载天梯…</p>
      ) : !pool ? (
        <div className="empty">
          <h3>还没有天梯</h3>
          <p>有权重和外部引擎下过棋后，这里会排出名次。</p>
          <p className="btn-row">
            <DemoToggle className="btn primary" on="打开示例实况预览" off="退出示例预览" />
          </p>
        </div>
      ) : (
        <Board
          key={pool.key}
          pool={pool}
          filters={
            <>
              {games.length > 1 && (
                <Seg
                  label="棋种"
                  value={pool.game}
                  options={games.map((g) => [g, gameSpec(g)?.name ?? g] as const)}
                  onChange={(g) => pick(pools.find((p) => p.game === g)!.key)}
                />
              )}
              {rules.length > 1 && (
                <Seg
                  label="规则"
                  value={pool.key}
                  options={rules.map((p) => [p.key, ruleShort(p.rule) || "未注明"] as const)}
                  onChange={pick}
                />
              )}
            </>
          }
        />
      )}
    </>
  );
}
