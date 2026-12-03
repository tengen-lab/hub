// 管理：用户、训练线、公告、准入、单价、节点。始终连接真实服务。
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { adminQuery, api } from "../api";
import { cnText, NOTICE, REG_MODE } from "../format";
import { useMe, usePoll, useRealOverview, useTitle } from "../hooks";
import type { AdminState, AdminUser, ClusterNode, CostCurrency, Invite, Run } from "../types";
import { ActionButton, Ago, Command, Field, Form, Section, Stamp, Status, Table } from "../ui";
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
    <p className="quiet">还没有训练线，用下面的表单发布第一条。</p>
  );

const NoticeForm = ({ runs }: { runs: Run[] }) => (
  <Form
    name="notice"
    resetOnSuccess
    onSubmit={async (v) => {
      await api(`/api/v1/admin/runs/${encodeURIComponent(v.run)}/notices`, {
        body: { kind: v.kind, body: v.body, round: v.round === "" ? null : Number(v.round) },
      });
      return "已发布";
    }}
  >
    {(pending) => (
      <>
        <div className="grid3">
          <label className="field">
            <span>训练线</span>
            <select name="run" required>
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.title}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>类型</span>
            <select name="kind">
              {Object.entries(NOTICE).map(([k, text]) => (
                <option key={k} value={k}>
                  {text}
                </option>
              ))}
            </select>
          </label>
          <Field
            label="对应轮次"
            name="round"
            type="number"
            min={0}
            step={1}
            placeholder="可不填"
            hint="填写后会在训练曲线上标记"
          />
        </div>
        <label className="field">
          <span>公告内容</span>
          <textarea
            name="body"
            rows={4}
            maxLength={2000}
            required
            placeholder="简要说明发生了什么、原因以及当前状态。"
          />
          <small>发布后不能修改或删除，写错了就再发一条更正。</small>
        </label>
        <p className="btn-row">
          <button className="btn primary" disabled={pending || !runs.length}>
            发布公告
          </button>
        </p>
      </>
    )}
  </Form>
);

const RUN_NUMBERS = [
  ["target_rounds", "总轮数", 64],
  ["evals_per_round", "每轮评估次数", 32768],
  ["evals_per_shard", "每个分片评估次数", 16384],
  ["shards_per_round", "每轮吸收分片数", 2],
  ["milestone_interval", "每几轮评测一次", 8],
] as const;

function NewRunForm() {
  const games = useRealOverview().data?.games ?? [];
  return (
    <Form
      name="run"
      onSubmit={async (v) => {
        const numbers = Object.fromEntries(RUN_NUMBERS.map(([k]) => [k, Number(v[k])]));
        const { run } = await api<{ run: Run }>("/api/v1/admin/runs", {
          body: { title: v.title.trim(), game: v.game, arm: v.arm.trim(), ...numbers },
        });
        return `已发布，编号 ${run.id}`;
      }}
    >
      {(pending) => (
        <>
          <div className="grid3">
            <Field label="标题" name="title" required maxLength={80} placeholder="五子棋 b6c512 分布式扩训" />
            <label className="field">
              <span>棋种</span>
              <select name="game">
                {games.map((g) => (
                  <option key={g.game_id} value={g.game_id}>
                    {g.display_name}
                  </option>
                ))}
              </select>
            </label>
            <Field label="模型规格" name="arm" required defaultValue="b3c128" list="arms" />
            <datalist id="arms">
              {[...new Set(games.flatMap((g) => g.default_arms))].map((a) => (
                <option key={a} value={a} />
              ))}
            </datalist>
            {RUN_NUMBERS.map(([k, text, v]) => (
              <Field key={k} label={text} name={k} type="number" min={1} defaultValue={v} required />
            ))}
          </div>
          <p className="btn-row">
            <button className="btn primary" disabled={pending || !games.length}>
              发布训练线
            </button>
          </p>
        </>
      )}
    </Form>
  );
}

const patchSettings = (body: object) => api("/api/v1/admin/settings", { method: "PATCH", body });

/** 输入项用设置值作 key：设置在别处改了才重建，平时轮询不影响正在填的内容。 */
const ModeForm = ({ mode }: { mode: AdminState["settings"]["registration_mode"] }) => (
  <Form
    name="mode"
    onSubmit={async (v) => {
      await patchSettings({ registration_mode: v.registration_mode });
      return "已保存，立即生效";
    }}
  >
    {(pending) => (
      <>
        <fieldset className="choices" key={mode}>
          <legend>新用户加入方式</legend>
          {Object.entries(REG_MODE).map(([k, [name, desc]]) => (
            <label key={k}>
              <input type="radio" name="registration_mode" value={k} defaultChecked={k === mode} />
              <span>
                <b>{name}</b>
                {desc}
              </span>
            </label>
          ))}
        </fieldset>
        <p className="btn-row">
          <button className="btn primary" disabled={pending}>
            保存加入方式
          </button>
        </p>
      </>
    )}
  </Form>
);

const CostForm = ({ s }: { s: AdminState["settings"] }) => (
  <Form
    name="cost"
    onSubmit={async (v) => {
      await patchSettings({
        gpu_hour_rate: v.rate === "" ? null : Number(v.rate),
        cost_currency: v.currency as CostCurrency,
        cost_basis: v.basis,
      });
      return v.rate === "" ? "已清空单价，不再显示估算花费" : "已保存，将按新单价估算花费";
    }}
  >
    {(pending) => (
      <>
        <div className="grid3" key={`${s.gpu_hour_rate}|${s.cost_currency}|${s.cost_basis}`}>
          <Field
            label="每 GPU 小时单价"
            name="rate"
            type="number"
            min={0}
            max={10000}
            step={0.01}
            placeholder="留空则不显示花费"
            defaultValue={s.gpu_hour_rate ?? ""}
          />
          <label className="field">
            <span>货币</span>
            <select name="currency" defaultValue={s.cost_currency}>
              <option value="CNY">人民币 ¥</option>
              <option value="USD">美元 $</option>
            </select>
          </label>
          <Field
            label="定价依据"
            name="basis"
            maxLength={200}
            placeholder="例如：云端 2080 Ti 按量价"
            defaultValue={s.cost_basis}
            hint="会公开显示在花费旁边"
          />
        </div>
        <p className="btn-row">
          <button className="btn primary" disabled={pending}>
            保存单价
          </button>
        </p>
      </>
    )}
  </Form>
);

function Invites({ list }: { list: Invite[] }) {
  const [last, setLast] = useState<string>();
  return (
    <>
      <div>
        <h4>生成邀请码</h4>
        <Form
          name="invite"
          resetOnSuccess
          onSubmit={async (v) => {
            const { code } = await api<{ code: string }>("/api/v1/admin/invites", {
              body: {
                note: v.note.trim(),
                max_uses: Number(v.max_uses),
                grants_learn: v.grants_learn === "on",
              },
            });
            setLast(code);
          }}
        >
          {(pending) => (
            <>
              <div className="grid3">
                <Field label="备注" name="note" maxLength={60} placeholder="备注用途或对象" />
                <Field
                  label="可用次数"
                  name="max_uses"
                  type="number"
                  min={1}
                  max={1000}
                  defaultValue={5}
                  required
                />
                <label className="field check">
                  <input type="checkbox" name="grants_learn" />
                  <span>同时授予学习权限</span>
                </label>
              </div>
              <p className="btn-row">
                <button className="btn" disabled={pending}>
                  生成邀请码
                </button>
              </p>
            </>
          )}
        </Form>
        {last && (
          <div className="note strong" id="last-invite">
            <p>新邀请码：</p>
            <Command text={last} />
          </div>
        )}
      </div>
      <div className="wide">
        {list.length ? (
          <Table head={["邀请码", "备注", "已用", "学习权限", "创建时间"]}>
            {list.map((i) => (
              <tr key={i.code} className={i.used_count >= i.max_uses ? "dim" : undefined}>
                <td className="num">
                  <b>{i.code}</b>
                </td>
                <td>{i.note || "—"}</td>
                <td className="num">
                  {i.used_count} / {i.max_uses}
                </td>
                <td>{i.grants_learn ? "授予" : "无"}</td>
                <td>
                  <Stamp t={i.created_at} />
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <p className="quiet">还没有邀请码。</p>
        )}
      </div>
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
      {d && (
        <>
          <Section id="a-users" title="用户">
            <Users list={d.users} />
          </Section>
          <Section id="a-runs" title="训练线">
            <Runs list={d.runs} />
          </Section>
          <Section id="a-notice" title="发布公告">
            <NoticeForm runs={d.runs} />
          </Section>
          <Section id="a-new" title="新训练线">
            <NewRunForm />
          </Section>
          <Section id="a-access" title="准入">
            <div className="two">
              <ModeForm mode={d.settings.registration_mode} />
              <Invites list={d.invites} />
            </div>
          </Section>
          <Section id="a-cost" title="花费">
            <CostForm s={d.settings} />
          </Section>
          <Section id="a-nodes" title="节点" note="隔离后，该节点无法再领取任务；已提交的棋谱不受影响。">
            <Nodes list={d.nodes} />
          </Section>
        </>
      )}
    </>
  );
}
