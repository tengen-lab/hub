// 算力：节点、贡献榜。
import { Link } from "@tanstack/react-router";
import { cnText, hours, int, nodeHardware, parseJson, ROLE } from "../format";
import { useOverview, useTitle } from "../hooks";
import type { Overview, WorkerRole } from "../types";
import { Ago, Section, Status, Table } from "../ui";

const right = (text: string) => ({ text, right: true }) as const;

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
  const titles = new Map(ov.runs.map((r) => [r.id, r.title]));
  return (
    <Table
      head={[
        "节点",
        "归属",
        "硬件",
        "支持角色",
        "当前状态",
        right("速度（次/秒）"),
        right("累计评估"),
        right("累计棋局"),
        right("最近心跳"),
      ]}
    >
      {ov.nodes.map((n) => (
        <tr key={n.id} className={n.status === "offline" ? "dim" : undefined}>
          <td>
            <b>{n.node_name}</b>
          </td>
          <td>{n.owner_name}</td>
          <td className="num">{nodeHardware(n)}</td>
          <td>
            {parseJson<WorkerRole[]>(n.roles_json, [])
              .map((r) => ROLE[r] ?? r)
              .join("、")}
          </td>
          <td>
            <Status s={n.status} label={n.status === "idle" && n.wait_reason === "enough_workers" ? "算力已够，等待中" : undefined} />
            {n.status === "online" && n.current_role && <> {ROLE[n.current_role]}</>}
            {n.status === "online" && n.current_run_id && titles.has(n.current_run_id) && (
              <>
                {" "}
                <Link to="/runs/$id" params={{ id: n.current_run_id }}>
                  {titles.get(n.current_run_id)}
                </Link>
              </>
            )}
          </td>
          <td className="num r">{n.last_sps && n.status !== "offline" ? int(n.last_sps) : "—"}</td>
          <td className="num r">{cnText(n.evals_contributed)}</td>
          <td className="num r">{cnText(n.games_contributed)}</td>
          <td className="r">
            <Ago t={n.last_seen_at} />
          </td>
        </tr>
      ))}
    </Table>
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
        "自对弈评估",
        right("棋局"),
        right("评测对局"),
        right("GPU 小时"),
        right("在线节点"),
      ]}
    >
      {list.map((u, i) => (
        <tr key={u.user_id}>
          <td className="num rank-n">{i + 1}</td>
          <td>
            <b>{u.display_name}</b>
            {u.role === "admin" && <span className="quiet"> 管理员</span>}
          </td>
          <td className="rank-bar">
            <span className="num">{cnText(u.evals_contributed)}</span>
            <i style={{ width: `${((100 * u.evals_contributed) / max).toFixed(1)}%` }} />
          </td>
          <td className="num r">{cnText(u.games_contributed)}</td>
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
        <p className="quiet loading">{error ? `数据加载失败：${error.message}` : "正在加载节点…"}</p>
      )}
    </>
  );
}
