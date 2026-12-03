// 算力：分工、节点、贡献榜。
import { Link } from "@tanstack/react-router";
import { cnText, hours, int, parseJson, ROLE } from "../format";
import { useOverview, useTitle } from "../hooks";
import type { Overview, WorkerRole } from "../types";
import { Ago, Section, Status, Table } from "../ui";

const JOBS: [WorkerRole, string][] = [
  ["actor", "用当前权重进行自对弈，上传生成的棋谱分片"],
  ["learner", "吸收棋谱分片，更新并发布新权重；每条训练线同时只有一个学习节点"],
  ["evaluator", "用里程碑权重与固定对手对局，评测当前棋力"],
];

const right = (text: string) => ({ text, right: true }) as const;

const Jobs = ({ ov }: { ov: Overview }) => (
  <ol className="jobs">
    {JOBS.map(([r, desc]) => {
      const on = ov.nodes.filter((n) => n.status === "online" && n.current_role === r);
      return (
        <li key={r} className={`role-${r}`}>
          <h3>
            <i />
            {ROLE[r]}
            <b className="num">{on.length}</b>
          </h3>
          <p>{desc}</p>
          <p className="num quiet">{on.map((n) => n.node_name).join("、") || "当前没有节点"}</p>
        </li>
      );
    })}
  </ol>
);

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
        "最近心跳",
      ]}
    >
      {ov.nodes.map((n) => (
        <tr key={n.id} className={n.status === "offline" ? "dim" : undefined}>
          <td>
            <b>{n.node_name}</b>
          </td>
          <td>{n.owner_name}</td>
          <td className="num">{n.gpu_name || "CPU"}</td>
          <td>
            {parseJson<WorkerRole[]>(n.roles_json, [])
              .map((r) => ROLE[r] ?? r)
              .join("、")}
          </td>
          <td>
            <Status s={n.status} />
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
          <td>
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
  if (!list.length) return <p className="quiet">还没有贡献记录。完成第一个任务后，名字会立刻出现在这里。</p>;
  const max = Math.max(...list.map((u) => u.evals_contributed), 1);
  return (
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
          <Section id="jobs" title="分工">
            <Jobs ov={ov} />
          </Section>
          <Section id="node-list" title="节点">
            <NodeTable ov={ov} />
          </Section>
          <Section id="rank" title="贡献榜" note="按自对弈评估次数排序，只统计已完成并提交结果的任务。">
            <Leaderboard ov={ov} />
          </Section>
        </>
      ) : (
        <p className="quiet loading">{error ? `数据加载失败：${error.message}` : "正在加载节点…"}</p>
      )}
    </>
  );
}
