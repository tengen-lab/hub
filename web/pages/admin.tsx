import { StoragePanel } from "../components/storage";
// 管理：只放应急操作（审批、暂停、隔离、管理密钥）。建训练线、发公告、准入、邀请码和单价走接口，见 docs/admin-api.md。始终连接真实服务。
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { isAdminKey } from "../../src/domain";
import { adminQuery, api } from "../api";
import { FreshKey, KeyTable } from "../components/keys";
import { cnText, nodeHardware, roundText } from "../format";
import { useMe, usePoll, useTitle } from "../hooks";
import type { AdminState, AdminUser, Me } from "../types";
import { ActionButton, Ago, Field, Form, numeric, Section, Seg, Stamp, Status, Table } from "../ui";
import { setRunStatus } from "./run";

const ORDER = { pending: 0, approved: 1, suspended: 2, rejected: 3 };

function Users({ list }: { list: AdminUser[] }) {
  const act = (
    u: AdminUser,
    text: string,
    approval_status: string,
    permissions: { can_learn?: boolean; can_evaluate?: boolean },
    cls = "",
    question?: string,
  ) => (
    <ActionButton
      key={text}
      className={`btn small ${cls}`}
      confirm={question}
      run={() =>
        api(`/api/v1/admin/users/${encodeURIComponent(u.id)}/approve`, {
          body: { approval_status, ...permissions },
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
        act(u, learn ? "收回学习权限" : "授予学习权限", "approved", { can_learn: !learn }),
        act(u, u.can_evaluate ? "收回评测权限" : "授予评测权限", "approved", { can_evaluate: !u.can_evaluate }),
        act(u, "停用", "suspended", { can_learn: false, can_evaluate: false }, "danger", "确定停用该账号？名下机器将无法继续领取任务。"),
      ];
    if (u.approval_status === "pending")
      return [act(u, "通过", "approved", {}, "primary"), act(u, "拒绝", "rejected", { can_learn: false, can_evaluate: false }, "danger")];
    return act(u, "重新启用", "approved", {}, "primary");
  };
  return (
    <Table head={["用户", "邮箱", "状态", "学习权限", "评测权限", numeric("贡献评估"), "注册时间", ""]}>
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
            <td>{u.can_evaluate || u.role === "admin" ? "有" : "无"}</td>
            <td className="num r">{cnText(u.evals_contributed)}</td>
            <td>
              <Stamp t={u.created_at} />
            </td>
            <td className="btns">{actions(u)}
              {(u.verification_reason || u.verification_review) && <>
                <div>{u.verification_reason ? "账号已停用" : "账号待复核"} · {u.verification_node} · {u.verification_reason ?? u.verification_review}</div>
                <ActionButton confirm="恢复此账号并清零名下所有节点的证据？"
                  run={() => api(`/api/v1/admin/users/${u.id}/verification/release`, { body: {} })}>解除校验限制</ActionButton>
              </>}
            </td>
          </tr>
        ))}
    </Table>
  );
}

const Runs = ({ list }: { list: AdminState["runs"] }) =>
  list.length ? (
    <Table head={["训练线", "规格", numeric("进度"), "状态", ""]}>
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
          <td className="num r">
            {roundText(r)}
          </td>
          <td>
            <Status s={r.status} />{r.verification_pause_reason && <div>{r.verification_pause_reason}</div>}
          </td>
          <td className="btns">
            {r.status === "active" && (
              <ActionButton run={() => setRunStatus(r.id, "paused")}>暂停</ActionButton>
            )}
            {r.import_pending===1 && <span>等待导入文件</span>}
            {r.restore_blocked===1 && <span>文件已清理，无法恢复</span>}
            {!r.import_pending && (r.status === "paused" || (r.status==="archived" && !r.restore_blocked)) && (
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

const Nodes = ({ list, comparisons }: { list: AdminState["nodes"]; comparisons: AdminState["comparisons"] }) =>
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
            <td className="num">{nodeHardware(n)}</td>
            <td>
              <Status s={n.status} />
              {n.verification_reason && <div>{n.verification_reason}</div>}
              {n.verification_review && <div>待复核 · {n.verification_review}</div>}
              {n.self_check_failure && <div>最近自查失败 · {n.self_check_failure}</div>}
              {comparisons.filter((f) => f.node_id === n.id).map((f) => (
                <div key={f.run_id}>{f.title} · 胜负分布异常，四倍抽查 · {f.games} 盘 · p={f.p.toExponential(2)}</div>
              ))}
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
                {out ? "解除隔离" : n.verification_review ? "确认停用" : "隔离"}
              </ActionButton>
              {n.verification_review && <ActionButton run={() => api(`/api/v1/admin/nodes/${n.id}/quarantine`,
                { body: { quarantined: false } })}>解除校验限制</ActionButton>}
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
  const [tab,setTab]=useState<"admin"|"storage">("admin");
  const q = useQuery({ ...adminQuery, enabled: isAdmin && tab==="admin", refetchInterval: usePoll() });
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
          ) : tab==="storage" ? null : !d ? (
            (q.error?.message ?? "正在加载…")
          ) : waiting ? (
            `有 ${waiting} 个账号等待审批。`
          ) : (
            "没有待处理的审批。"
          )}
        </p>
      </div>
      {isAdmin && <Seg<"admin"|"storage"> label="管理" value={tab} onChange={setTab} options={[["admin","站点"],["storage","存储"]]} />}
      {isAdmin && tab==="storage" && <StoragePanel/>}
      {tab==="admin" && d && me && (
        <>
          {d.gate.opened_at && <Section title="自动停用已暂停" id="a-gate">
            <p>{d.gate.reason}</p>
            <ActionButton confirm="恢复自动停用？待复核节点仍需单独处理。"
              run={() => api("/api/v1/admin/verification/release", { body: {} })}>恢复自动停用</ActionButton>
          </Section>}
          {d.blocked_evaluations.length > 0 && <Section title="评测重排" id="a-retry">
            {d.blocked_evaluations.map((e) => <p key={e.id}>{e.title} · 第 {e.milestone} 轮 · 连续三次未通过 · {e.rejection_reason}{" "}
              <ActionButton run={() => api(`/api/v1/admin/evaluations/${e.id}/retry`, { body: {} })}>重新排队</ActionButton></p>)}
          </Section>}
          <Section id="a-version" title="客户端">
            <Form name="minimum-version" className="form row" onSubmit={async (v) => {
              await api("/api/v1/admin/settings", { method: "PATCH", body: { min_client_version: Number(v.version) } });
            }}>
              {(busy) => <>
                <Field label="最低版本" name="version" type="number" min={0} required defaultValue={d.settings.min_client_version} />
                <button className="btn" disabled={busy}>保存</button>
              </>}
            </Form>
          </Section>
          {d.disputes.length > 0 && <Section title="有争议的评测" id="a-disputes">
            {d.disputes.map((e) => <div key={e.id}>
              <p>{e.title} · 第 {e.milestone} 轮 · p={e.repeat_p.toExponential(2)}</p>
              {[[e.first_node, e.first_matches], [e.second_node, e.second_matches]].map(([n, matches]) => <p key={n}>
                {n} · {(JSON.parse(matches) as { anchor: string; wins: number; draws: number; losses: number }[]).map(
                  (m) => `${m.anchor} ${m.wins} 胜 ${m.draws} 和 ${m.losses} 负`).join(" / ")}
              </p>)}
              {([["first", "采用初测"], ["second", "采用复测"], ["discard", "全部作废"]] as const).map(([decision, label]) =>
                <ActionButton key={decision} confirm={`确定${label}？`}
                  run={() => api(`/api/v1/admin/evaluations/${e.id}/resolve`, { body: { decision } })}>{label}</ActionButton>)}
            </div>)}
          </Section>}
          <Section id="a-users" title="用户">
            <Users list={d.users} />
          </Section>
          <Section id="a-runs" title="训练线">
            <Runs list={d.runs} />
          </Section>
          <Section id="a-nodes" title="节点">
            <Nodes list={d.nodes} comparisons={d.comparisons} />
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
