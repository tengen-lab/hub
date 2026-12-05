// 算力：节点、贡献榜。
import { Link } from "@tanstack/react-router";
import { hours, int, ROLE } from "../format";
import { useOverview, useTitle } from "../hooks";
import type { ClusterNode, Overview } from "../types";
import { Ago, Measure, numeric, PagePending, Section, Status, Table } from "../ui";

function nodeSpeed(node: ClusterNode) {
  if (node.status !== "online") return "—";
  if (node.current_role === "actor") {
    return node.actor_sps === null ? "待实测" : <Measure value={int(node.actor_sps)} unit="评估/秒" />;
  }
  if (node.current_role === "learner") {
    return node.learner_round_seconds === null ? "待实测" : <Measure value={int(node.learner_round_seconds)} unit="秒/轮" />;
  }
  return "—";
}

function NodeRows({
  nodes,
  fastest,
  titles,
}: {
  nodes: ClusterNode[];
  fastest: number;
  titles: Map<string, string>;
}) {
  return (
    <Table
      head={[
        "节点",
        "当前状态",
        numeric("近期速度"),
        "归属",
        "硬件",
        numeric("自对弈评估"),
        numeric("自对弈棋局"),
        numeric("最近心跳"),
      ]}
    >
      {nodes.map((n) => {
        const ladderOnly = n.status === "online" && Boolean(n.ladder_game) && !n.current_run_id && n.current_role === "evaluator";
        return (
          <tr key={n.id} className={n.status === "offline" ? "dim" : undefined}>
            <td>
              <b>{n.node_name}</b>
            </td>
            <td>
              <Status s={n.status} label={
                ladderOnly ? "天梯评测" :
                  n.status === "online" && n.current_role ? ROLE[n.current_role] :
                    n.status === "idle" && n.wait_reason === "enough_workers" ? "算力已够，等待中" : undefined
              } />
              {n.status === "online" && n.current_run_id && titles.has(n.current_run_id) && (
                <Link className="node-run" to="/runs/$id" params={{ id: n.current_run_id }}>
                  {titles.get(n.current_run_id)}
                </Link>
              )}
              {n.status === "online" && n.ladder_game && (
                <Link className="node-run" to="/ladder">
                  公开天梯
                </Link>
              )}
            </td>
            <td className="node-speed r">
              <span className="num">{nodeSpeed(n)}</span>
              {n.status === "online" && n.current_role === "actor" && n.actor_sps !== null && <i style={{ width: `${((100 * n.actor_sps) / fastest).toFixed(1)}%` }} />}
            </td>
            <td>{n.owner_name}</td>
            <td>{n.gpu_name || "CPU"}</td>
            <td className="num r">{n.evals_contributed ? <Measure value={n.evals_contributed} /> : "—"}</td>
            <td className="num r">{n.games_contributed ? <Measure value={n.games_contributed} /> : "—"}</td>
            <td className="r">
              <Ago t={n.last_seen_at} />
            </td>
          </tr>
        );
      })}
    </Table>
  );
}

function NodeTable({ ov }: { ov: Overview }) {
  if (!ov.nodes.length)
    return (
      <div className="empty">
        <h3>还没有节点接入</h3>
        <p>有显卡的机器都可以接入贡献算力。</p>
        <p className="btn-row">
          <Link className="btn primary" to="/connect">
            接入一台机器
          </Link>
        </p>
      </div>
    );
  const fastest = Math.max(1, ...ov.nodes.map((n) => (n.current_role === "actor" ? (n.actor_sps ?? 0) : 0)));
  const titles = new Map(ov.runs.map((r) => [r.id, r.title]));
  const active = ov.nodes.filter((n) => n.status !== "offline");
  const offline = ov.nodes.filter((n) => n.status === "offline");
  if (!active.length) {
    return <NodeRows nodes={offline} fastest={fastest} titles={titles} />;
  }
  return (
    <>
      <NodeRows nodes={active} fastest={fastest} titles={titles} />
      {offline.length > 0 && (
        <details className="twin">
          <summary>离线节点（{offline.length} 台）</summary>
          <NodeRows nodes={offline} fastest={fastest} titles={titles} />
        </details>
      )}
    </>
  );
}

function Leaderboard({ ov }: { ov: Overview }) {
  const list = ov.leaderboard.filter(
    (u) => u.evals_contributed || u.eval_matches_contributed || u.gpu_seconds,
  );
  if (!list.length) return null;
  const max = Math.max(...list.map((u) => u.evals_contributed), 1);
  return (
    <Section id="rank" title="贡献榜">
    <Table
      className="rank"
      head={[
        "",
        "贡献者",
        numeric("自对弈评估"),
        numeric("棋局"),
        numeric("评测对局"),
        numeric("GPU 小时"),
        numeric("在线节点"),
      ]}
    >
      {list.map((u, i) => (
        <tr key={u.user_id}>
          <td className="num rank-n">{i + 1}</td>
          <td>
            <b>{u.display_name}</b>
            {u.role === "admin" && <span className="quiet"> 管理员</span>}
          </td>
          <td className="rank-bar r">
            <span className="num"><Measure value={u.evals_contributed} /></span>
            <i style={{ width: `${((100 * u.evals_contributed) / max).toFixed(1)}%` }} />
          </td>
          <td className="num r"><Measure value={u.games_contributed} /></td>
          <td className="num r">{int(u.eval_matches_contributed)}</td>
          <td className="num r">{hours(u.gpu_seconds)}</td>
          <td className="num r">{u.active_nodes ?? 0}</td>
        </tr>
      ))}
    </Table>
    </Section>
  );
}

export function Nodes() {
  useTitle("算力");
  const { overview: ov, error } = useOverview();
  return (
    <>
      <div className="page-head">
        <h1>算力</h1>
      </div>
      {ov ? (
        <>
          <div className="first">
            <NodeTable ov={ov} />
          </div>
          <Leaderboard ov={ov} />
        </>
      ) : (
        error ? <p className="quiet loading">数据加载失败：{error.message}</p> : <PagePending />
      )}
    </>
  );
}
