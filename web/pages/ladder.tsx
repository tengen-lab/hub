// 天梯：公开天梯是各家引擎混战；内部天梯是天元的历代权重互相对局，左边登梯图、右边排名，两边联动。
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";
import { ladderQuery, PUBLIC_LADDER_GAME } from "../api";
import { gameSpec } from "../boards";
import { Climb, type ClimbAxis } from "../components/climb";
import { Standings } from "../components/standings";
import { int, pct } from "../format";
import { useOverview, usePoll, useTitle } from "../hooks";
import { buildLadder, ladderPools, type LadderEntry, type LadderPool } from "../ladder";
import { budgetText, ruleShort } from "../strength";
import { DemoChip, Measure, Seg } from "../ui";

const signed = (v: number) => (v < -0.5 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("en-US");
const nameOf = (e: LadderEntry) => (e.kind === "anchor" ? e.name : e.run.title);
const subOf = (e: LadderEntry) => e.kind === "anchor"
  ? <span className="unit-text">{budgetText(e.budget)}</span>
  : `第${e.milestone}轮`;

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
      return o ? [{ o, score: r.score }] : [];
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
  const byId = new Map(entries.map((e) => [e.id, e]));
  const base = entries.find((e) => e.elo === 0);
  return (
    <>
      <div className="controls games-filter">
        {filters}
        {budgets.length > 1 && (
          <Seg
            label="天元每步"
            value={String(active)}
            options={budgets.map((b) => [String(b), <Measure value={int(b)} unit="次评估" />] as const)}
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
            {base && <><Measure value="0" unit="分" /> = {nameOf(base)} {subOf(base)}</>}
            {unlinked > 0 && <> · 另有<Measure value={unlinked} unit="个权重" />没有共同对手，未列入</>} · <Link to="/guide">怎么算的</Link>
          </p>
        </div>
      </div>
    </>
  );
}

function Internal({ want, pick }: { want: string | undefined; pick(key: string): void }) {
  const { overview } = useOverview();
  const pools = useMemo(() => ladderPools(overview?.runs ?? []), [overview?.runs]);
  const pool = pools.find((p) => p.key === want) ?? pools[0];
  const games = [...new Set(pools.map((p) => p.game))];
  const boards = pools.filter((p) => p.game === pool?.game);
  if (!overview) return <p className="quiet loading">正在加载天梯…</p>;
  if (!pool) return (
    <div className="empty">
      <h3>还没有天梯</h3>
      <p>有两个权重对局后，这里会排出名次。</p>
    </div>
  );
  return (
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
          {boards.length > 1 && (
            <label className="field inline">
              榜单
              <select value={pool.key} onChange={(ev) => pick(ev.target.value)}>
                {boards.map((p) => (
                  <option key={p.key} value={p.key}>{[p.run?.title ?? "按对外部引擎的战绩", ruleShort(p.rule)].filter(Boolean).join(" · ")}</option>
                ))}
              </select>
            </label>
          )}
        </>
      }
    />
  );
}

function Public() {
  const { data, error } = useQuery({ ...ladderQuery(PUBLIC_LADDER_GAME), refetchInterval: usePoll() });
  if (data) return <Standings data={data} filters={null} />;
  if (data === null) return (
    <div className="empty">
      <h3>对局还没开始</h3>
      <p>各家引擎开始对局后，这里会排出名次。</p>
    </div>
  );
  return <p className="quiet loading">{error ? `天梯加载失败：${error.message}` : "正在加载天梯…"}</p>;
}

export function LadderPage() {
  useTitle("天梯");
  const { demo } = useOverview();
  const { view, pool } = useSearch({ from: "/ladder" });
  const navigate = useNavigate();
  return (
    <>
      <div className="page-head">
        <h1>
          {view === "internal" ? "内部天梯" : "象棋引擎天梯"}
          {demo && view === "internal" && <DemoChip />}
        </h1>
      </div>
      <nav className="tabs lad-tabs" aria-label="天梯">
        <Link to="/ladder" search={{}} activeOptions={{ exact: true, includeSearch: true }}>各家引擎</Link>
        <Link to="/ladder" search={{ view: "internal" }} activeOptions={{ includeSearch: true }}>天元历代权重</Link>
      </nav>
      <div className="ink-in" key={view ?? "public"}>
        {view === "internal"
          ? <Internal want={pool} pick={(key) => void navigate({ to: "/ladder", search: { view, pool: key }, replace: true })} />
          : <Public />}
      </div>
    </>
  );
}
