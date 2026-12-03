// 管理：只放应急操作（审批、暂停、隔离、管理密钥）。建训练线、发公告、准入、邀请码和单价走接口，见 docs/admin-api.md。始终连接真实服务。
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { isAdminKey } from "../../src/domain";
import { adminQuery, api } from "../api";
import { FreshKey, KeyTable } from "../components/keys";
import { cnText } from "../format";
import { useMe, usePoll, useTitle } from "../hooks";
import type { AdminUser, ClusterNode, Me, Run } from "../types";
import { ActionButton, Ago, Field, Form, Section, Stamp, Status, Table } from "../ui";
import { setRunStatus } from "./run";

const ORDER = { pending: 0, approved: 1, suspended: 2, rejected: 3 };

function Users({ list }: { list: AdminUser[] }) {
  const act = (
    u: AdminUser,
    text: string,
    approval_status: string,
    can_learn: boolean,
    cls = "",
    question?: string,
  ) => (
    <ActionButton
      key={text}
      className={`btn small ${cls}`}
      confirm={question}
      run={() =>
        api(`/api/v1/admin/users/${encodeURIComponent(u.id)}/approve`, {
          body: { approval_status, can_learn },
        })
      }
    >
      {text}
    </ActionButton>
  );
  const actions = (u: AdminUser) => {
    const learn = Boolean(u.can_learn);
    if (u.role === "admin") return <span className="quiet">管理员</span>;
    if (u.approval_status === "approved")
      return [
        act(u, learn ? "收回学习权限" : "授予学习权限", "approved", !learn),
        act(u, "停用", "suspended", false, "danger", "确定停用该账号？名下机器将无法继续领取任务。"),
      ];
    if (u.approval_status === "pending")
      return [act(u, "通过", "approved", learn, "primary"), act(u, "拒绝", "rejected", false, "danger")];
    return act(u, "重新启用", "approved", learn, "primary");
  };
  return (
    <Table head={["用户", "邮箱", "状态", "学习权限", "贡献评估", "注册时间", ""]}>
      {list
        .toSorted((a, b) => ORDER[a.approval_status] - ORDER[b.approval_status])
        .map((u) => (
          <tr key={u.id}>
            <td>
              <b>{u.display_name}</b>
            </td>
            <td className="num">{u.email}</td>
            <td>
              <Status
                s={u.approval_status}
                label={u.approval_status === "pending" ? "等待审批" : undefined}
              />
            </td>
            <td>{u.can_learn || u.role === "admin" ? "有" : "无"}</td>
            <td className="num">{cnText(u.evals_contributed)}</td>
            <td>
              <Stamp t={u.created_at} />
            </td>
            <td className="btns">{actions(u)}</td>
          </tr>
        ))}
    </Table>
  );
}

const Runs = ({ list }: { list: Run[] }) =>
  list.length ? (
    <Table head={["训练线", "规格", "进度", "状态", ""]}>
      {list.map((r) => (
        <tr key={r.id}>
          <td>
            <Link to="/runs/$id" params={{ id: r.id }}>
              {r.title}
            </Link>
          </td>
          <td className="num">
            {r.game} · {r.arm}
          </td>
          <td className="num">
            {r.current_round} / {r.target_rounds}
          </td>
          <td>
            <Status s={r.status} />
          </td>
          <td className="btns">
            {r.status === "active" && (
              <ActionButton run={() => setRunStatus(r.id, "paused")}>暂停</ActionButton>
            )}
            {r.status === "paused" && (
              <ActionButton run={() => setRunStatus(r.id, "active")}>恢复</ActionButton>
            )}
            {r.status !== "archived" && (
              <ActionButton
                className="btn small danger"
                confirm="归档后不再显示在首页，档案和数据仍会保留。确定继续吗？"
                run={() => setRunStatus(r.id, "archived")}
              >
                归档
              </ActionButton>
            )}
          </td>
        </tr>
      ))}
    </Table>
  ) : (
    <p className="quiet">还没有训练线。</p>
  );

function AdminKeys({ me }: { me: Me }) {
  const [fresh, setFresh] = useState<string>();
  const list = me.keys.filter((k) => isAdminKey(k.permissions));
  return (
    <>
      {fresh && <FreshKey id="new-admin-key" label="新的管理密钥" value={fresh} />}
      <Form
        name="admin-key"
        className="form row"
        resetOnSuccess
        onSubmit={async (v) =>
          setFresh(
            (
              await api<{ key: string }>("/api/v1/account/keys", {
                body: { kind: "admin", name: v.name.trim(), expires_in_days: Number(v.days) },
              })
            ).key,
          )
        }
      >
        {(pending) => (
          <>
            <Field label="名称" name="name" placeholder="日常管理 agent" maxLength={60} required />
            <Field label="有效天数" name="days" type="number" min={1} max={365} defaultValue={90} required />
            <button className="btn" disabled={pending}>
              生成管理密钥
            </button>
          </>
        )}
      </Form>
      {list.length ? (
        <KeyTable list={list} consequence="使用它的 agent 会立刻失去管理权限。" />
      ) : (
        <p className="quiet">还没有管理密钥。</p>
      )}
    </>
  );
}

const Nodes = ({ list }: { list: ClusterNode[] }) =>
  list.length ? (
    <Table head={["节点", "归属", "硬件", "状态", "最近心跳", ""]}>
      {list.map((n) => {
        const out = n.status === "quarantined";
        return (
          <tr key={n.id}>
            <td>
              <b>{n.node_name}</b>
              <div className="num quiet">{n.id}</div>
            </td>
            <td>{n.owner_name}</td>
            <td className="num">{n.gpu_name || "CPU"}</td>
            <td>
              <Status s={n.status} />
            </td>
            <td>
              <Ago t={n.last_seen_at} />
            </td>
            <td className="btns">
              <ActionButton
                className={out ? "btn small" : "btn small danger"}
                run={() =>
                  api(`/api/v1/admin/nodes/${encodeURIComponent(n.id)}/quarantine`, {
                    body: { quarantined: !out },
                  })
                }
              >
                {out ? "解除隔离" : "隔离"}
              </ActionButton>
            </td>
          </tr>
        );
      })}
    </Table>
  ) : (
    <p className="quiet">还没有节点。</p>
  );

export function Admin() {
  useTitle("管理");
  const { me, isAdmin } = useMe();
  const q = useQuery({ ...adminQuery, enabled: isAdmin, refetchInterval: usePoll() });
  const d = isAdmin ? q.data : undefined;
  const waiting = d?.users.filter((u) => u.approval_status === "pending").length;
  return (
    <>
      <div className="page-head">
        <h1>管理</h1>
        <p>
          {me === undefined ? (
            "正在确认权限…"
          ) : me === null ? (
            <>
              请先用管理员账号<Link to="/connect">登录</Link>。
            </>
          ) : !isAdmin ? (
            "当前账号没有管理员权限。"
          ) : !d ? (
            (q.error?.message ?? "正在加载…")
          ) : waiting ? (
            `有 ${waiting} 个账号等待审批。`
          ) : (
            "没有待处理的审批。"
          )}
        </p>
      </div>
      {d && me && (
        <>
          <Section id="a-users" title="用户">
            <Users list={d.users} />
          </Section>
          <Section id="a-runs" title="训练线">
            <Runs list={d.runs} />
          </Section>
          <Section id="a-nodes" title="节点" note="隔离后，该节点无法再领取任务；已提交的棋谱不受影响。">
            <Nodes list={d.nodes} />
          </Section>
          <Section
            id="a-keys"
            title="管理密钥"
            note="交给 agent 代为管理站点，权限与管理员相同。不要放到显卡机器上；接入机器用的 Key 在接入页。"
          >
            <AdminKeys me={me} />
          </Section>
        </>
      )}
    </>
  );
}
