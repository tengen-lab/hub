// 天梯：一个棋种一张。左边是登梯图，右边是排名，两边联动。
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import { gameSpec } from "../boards";
import { Climb, type ClimbAxis } from "../components/climb";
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
  byId,
  open,
  on,
  onToggle,
  onFocus,
}: {
  e: LadderEntry;
  rank: number;
  byId: Map<string, LadderEntry>;
  open: boolean;
  on: boolean;
  onToggle(): void;
  onFocus(id: string | null): void;
}) {
  const net = e.kind === "net" ? e : null;
  const records = e.records
    .flatMap((r) => {
      const o = byId.get(r.opponent);
      return o ? [{ o, score: net ? r.score : 1 - r.score }] : [];
    })
    .sort((a, b) => b.o.elo - a.o.elo);
  const cls = `lad ${e.kind}${net?.top ? " best" : ""}${net && !net.confident ? " open" : ""}${on ? " on" : ""}`;
  return (
    <li className={cls} onPointerEnter={() => onFocus(e.id)} onPointerLeave={() => onFocus(null)}>
      <button type="button" className="lad-row" aria-expanded={open} onClick={onToggle}>
        <span className="lad-rank num">{rank}</span>
        <i className="lad-dot" aria-hidden="true" />
        <span className="lad-name">
          <b>{nameOf(e)}</b>
          <span className="num">
            {subOf(e)}
            {net?.latest && " · 最新"}
            {net && !net.confident && " · 暂定"}
          </span>
        </span>
        <span className="lad-elo num">
          <b>{signed(e.elo)}</b>
          <small>{e.pm > 0 ? `± ${Math.round(e.pm)}` : "起点"}</small>
        </span>
      </button>
      {open && (
        <div className="lad-more">
          <ul>
            {records.map(({ o, score }) => (
              <li key={o.id}>
                <span>
                  {nameOf(o)} <span className="num quiet">{subOf(o)}</span>
                </span>
                <b className="num">{pct(score)}</b>
                <span className="lad-bar" aria-hidden="true">
                  <i style={{ width: pct(score) }} />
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
  const [axis, setAxis] = useState<ClimbAxis>("evals");
  const [budget, setBudget] = useState<string>();
  const [focus, setFocus] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const budgets = useMemo(
    () => [...new Set(entries.flatMap((e) => (e.kind === "net" ? [e.budget ?? 0] : [])))].sort((a, b) => a - b),
    [entries],
  );
  const active = budgets.map(String).includes(budget ?? "") ? Number(budget) : budgets[0];
  const onMap = useMemo(
    () => entries.filter((e) => e.kind === "anchor" || (e.budget ?? 0) === active),
    [entries, active],
  );
  // 排名里每条线只列最强和最新；在图上点了别的轮次，就把它也插进来
  const listed = onMap.filter((e) => e.kind === "anchor" || e.best || e.latest || e.id === open);
  const byId = new Map(listed.map((e) => [e.id, e]));
  const base = entries.find((e) => e.kind === "anchor" && e.pm === 0);
  return (
    <>
      <div className="controls games-filter">
        {filters}
        {budgets.length > 1 && (
          <Seg
            label="天元每步"
            value={String(active)}
            options={budgets.map((b) => [String(b), `${int(b)} 次评估`] as const)}
            onChange={setBudget}
          />
        )}
        <Seg<ClimbAxis>
          label="横轴"
          value={axis}
          options={[
            ["evals", "训练量"],
            ["date", "日期"],
          ]}
          onChange={setAxis}
        />
      </div>
      <div className="ladder">
        <Climb entries={onMap} axis={axis} focus={focus ?? open} onFocus={setFocus} onPick={setOpen} />
        <div>
          <ol aria-label="排名">
            {listed.map((e, i) => (
              <Row
                key={e.id}
                e={e}
                rank={i + 1}
                byId={byId}
                open={open === e.id}
                on={focus === e.id}
                onToggle={() => setOpen(open === e.id ? null : e.id)}
                onFocus={setFocus}
              />
            ))}
          </ol>
          <p className="lad-base">
            {base && `0 分 = ${nameOf(base)} ${subOf(base)}`}
            {unlinked > 0 && ` · 另有 ${unlinked} 个权重没有共同对手，未列入`} · <Link to="/guide">怎么算的</Link>
          </p>
        </div>
      </div>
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
