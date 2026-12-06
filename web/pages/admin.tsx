// 管理：全部设置的当前值和常用操作都在这里；风险大的改动先弹窗确认，所有修改由服务器写进操作记录。
// 标签写在网址里（?tab=），刷新不丢。接口说明见 docs/admin-api.md。始终连接真实服务。
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { GAME_CATALOG } from "../../src/games";
import { isAdminKey } from "../../src/domain";
import { adminAuditQuery, adminQuery, api, ladderTiersQuery } from "../api";
import { gameSpec } from "../boards";
import { FreshKey, KeyTable } from "../components/keys";
import { RunsTab } from "../components/admin-runs";
import { StoragePanel } from "../components/storage";
import { cnText, money, nodeHardware, parseJson, pct, REG_MODE, ROLE, VERIFICATION_MODE } from "../format";
import { useMe, usePoll, useTitle } from "../hooks";
import type { AdminTab } from "../loaders";
import type { AdminState, AdminUser, AuditEntry, CostCurrency, Invite, LadderTiers, Me, RegistrationMode, VerificationMode, WorkerRole } from "../types";
import { ActionButton, Ago, Field, Form, numeric, PagePending, Section, Stamp, Status, Table } from "../ui";

type AdminNode = AdminState["nodes"][number];

const TABS: readonly (readonly [AdminTab | undefined, string])[] = [
  [undefined, "待办"],
  ["people", "用户与机器"],
  ["runs", "训练线"],
  ["site", "站点设置"],
  ["ladder", "天梯"],
  ["storage", "存储"],
  ["audit", "操作记录"],
];
/** 这几个标签读管理状态，打开时每 30 秒刷新。 */
const STATE_TABS: (AdminTab | undefined)[] = [undefined, "people", "runs", "site"];

const settings = (body: Record<string, unknown>) => api("/api/v1/admin/settings", { method: "PATCH", body });

/** 数据到了才画；等待时落子占位，失败时写原因。 */
function Loaded<T>({ q, children }: { q: { data: T | undefined; error: Error | null }; children: (d: T) => ReactNode }) {
  if (q.data !== undefined) return <>{children(q.data)}</>;
  return q.error ? <p className="quiet loading">加载失败：{q.error.message}</p> : <PagePending inline />;
}

const useAdmin = () => useQuery({ ...adminQuery, refetchInterval: usePoll() });

/** 一行设置：名称（悬停看说明）、当前值、改的地方。 */
const SetRow = ({ label, tip, now, children }: { label: string; tip?: string; now: ReactNode; children?: ReactNode }) => (
  <div className="adm-set">
    <span className="adm-set-name" title={tip}>
      {label}
    </span>
    <b className="adm-set-now num">{now}</b>
    <div className="adm-set-edit">{children}</div>
  </div>
);

// ---------------------------------------------------------------- 用户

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
    const name = u.display_name;
    if (u.role === "admin") return <span className="quiet">管理员</span>;
    if (u.approval_status === "approved")
      return [
        learn
          ? act(u, "收回学习权限", "approved", { can_learn: false })
          : act(u, "授予学习权限", "approved", { can_learn: true }, "", `授予 ${name} 学习权限？有学习权限的账号能改动主力权重。`),
        u.can_evaluate
          ? act(u, "收回评测权限", "approved", { can_evaluate: false })
          : act(u, "授予评测权限", "approved", { can_evaluate: true }, "", `授予 ${name} 评测权限？它交的评测成绩会进战绩和天梯。`),
        act(u, "停用", "suspended", { can_learn: false, can_evaluate: false }, "danger", `停用 ${name}？名下机器将无法继续领取任务。`),
      ];
    if (u.approval_status === "pending")
      return [
        act(u, "通过", "approved", {}, "primary"),
        act(u, "拒绝", "rejected", { can_learn: false, can_evaluate: false }, "danger", `拒绝 ${name} 的注册？`),
      ];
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
              <Status s={u.approval_status} label={u.approval_status === "pending" ? "等待审批" : undefined} />
            </td>
            <td>{u.can_learn || u.role === "admin" ? "有" : "无"}</td>
            <td>{u.can_evaluate || u.role === "admin" ? "有" : "无"}</td>
            <td className="num r">{cnText(u.evals_contributed)}</td>
            <td>
              <Stamp t={u.created_at} />
            </td>
            <td className="btns">
              {actions(u)}
              {(u.verification_reason || u.verification_review) && (
                <>
                  <div>
                    {u.verification_reason ? "账号已停用" : "账号待复核"} · {u.verification_node} ·{" "}
                    {u.verification_reason ?? u.verification_review}
                  </div>
                  <ActionButton
                    confirm={`恢复 ${u.display_name} 并清零名下所有节点的证据？`}
                    run={() => api(`/api/v1/admin/users/${u.id}/verification/release`, { body: {} })}
                  >
                    解除校验限制
                  </ActionButton>
                </>
              )}
            </td>
          </tr>
        ))}
    </Table>
  );
}

// ---------------------------------------------------------------- 机器

const ROLES: WorkerRole[] = ["actor", "evaluator", "learner"];
const roleText = (roles: string[]) => (roles.length ? roles.map((r) => ROLE[r as WorkerRole] ?? r).join(" · ") : "不派活");

/** 管理员限定的角色：派活时和机器自己申报的取交集；改的时候整组重设。 */
function RoleLimit({ node }: { node: AdminNode }) {
  const declared = parseJson<string[]>(node.roles_json, []);
  const limit = node.admin_roles_json === null ? null : parseJson<string[]>(node.admin_roles_json, []);
  const url = `/api/v1/admin/nodes/${encodeURIComponent(node.id)}/roles`;
  return (
    <details className="adm-roles">
      <summary>{limit ? `只做 ${roleText(limit)}` : "不限角色"}</summary>
      <Form
        name={`roles-${node.id}`}
        className="adm-edit"
        confirm={(v) => !ROLES.some((r) => v[r]) && `${node.node_name} 将领不到任何任务。确定？`}
        onSubmit={async (v) => {
          await api(url, { method: "PATCH", body: { roles: ROLES.filter((r) => v[r]) } });
          return "已限定";
        }}
      >
        {(busy) => (
          <>
            {ROLES.map((r) => (
              <label key={r} className="adm-check">
                <input type="checkbox" name={r} defaultChecked={(limit ?? declared).includes(r)} />
                {ROLE[r]}
              </label>
            ))}
            <button className="btn small" disabled={busy}>
              限定
            </button>
          </>
        )}
      </Form>
      <ActionButton run={() => api(url, { method: "PATCH", body: { roles: null } })}>取消限制</ActionButton>
    </details>
  );
}

function Nodes({ list, comparisons }: { list: AdminNode[]; comparisons: AdminState["comparisons"] }) {
  if (!list.length) return <p className="quiet">还没有节点。</p>;
  return (
    <Table head={["节点", "归属", "硬件", "角色", "状态", "最近心跳", ""]}>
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
              <span title="机器自己申报的角色">{roleText(parseJson<string[]>(n.roles_json, []))}</span>
              <RoleLimit node={n} />
            </td>
            <td>
              <Status s={n.status} />
              {n.verification_reason && <div>{n.verification_reason}</div>}
              {n.verification_review && <div>待复核 · {n.verification_review}</div>}
              {n.self_check_failure && <div>最近自查失败 · {n.self_check_failure}</div>}
              {comparisons
                .filter((f) => f.node_id === n.id)
                .map((f) => (
                  <div key={f.run_id}>
                    {f.title} · 胜负分布异常，四倍抽查 · {f.games} 盘 · p={f.p.toExponential(2)}
                  </div>
                ))}
            </td>
            <td>
              <Ago t={n.last_seen_at} />
            </td>
            <td className="btns">
              <ActionButton
                className={out ? "btn small" : "btn small danger"}
                confirm={n.verification_review && !out ? `确认停用 ${n.node_name}？` : undefined}
                run={() =>
                  api(`/api/v1/admin/nodes/${encodeURIComponent(n.id)}/quarantine`, {
                    body: { quarantined: !out },
                  })
                }
              >
                {out ? "解除隔离" : n.verification_review ? "确认停用" : "隔离"}
              </ActionButton>
              {n.verification_review && (
                <ActionButton run={() => api(`/api/v1/admin/nodes/${n.id}/quarantine`, { body: { quarantined: false } })}>
                  解除校验限制
                </ActionButton>
              )}
            </td>
          </tr>
        );
      })}
    </Table>
  );
}

// ---------------------------------------------------------------- 待办

function todo(d: AdminState) {
  const pending = d.users.filter((u) => u.approval_status === "pending");
  const held = d.users.filter((u) => u.role !== "admin" && (u.verification_reason || u.verification_review));
  const review = d.nodes.filter((n) => n.verification_review);
  const count = pending.length + held.length + review.length + d.disputes.length + d.blocked_evaluations.length + (d.gate.opened_at ? 1 : 0);
  return { pending, held, review, count };
}

function Todo() {
  return (
    <Loaded q={useAdmin()}>
      {(d) => {
        const { pending, held, review, count } = todo(d);
        if (!count)
          return (
            <div className="empty">
              <h3>没有待办</h3>
              <p>注册审批、有争议的评测和被拦下的评测会出现在这里。</p>
            </div>
          );
        return (
          <>
            {d.gate.opened_at && (
              <Section title="自动停用已暂停" id="a-gate">
                <p>{d.gate.reason}</p>
                <ActionButton
                  confirm="恢复自动停用？待复核节点仍需单独处理。"
                  run={() => api("/api/v1/admin/verification/release", { body: {} })}
                >
                  恢复自动停用
                </ActionButton>
              </Section>
            )}
            {pending.length > 0 && (
              <Section title="等待审批" id="a-pending">
                <Users list={pending} />
              </Section>
            )}
            {held.length > 0 && (
              <Section title="账号校验" id="a-held">
                <Users list={held} />
              </Section>
            )}
            {review.length > 0 && (
              <Section title="机器待复核" id="a-review">
                <Nodes list={review} comparisons={d.comparisons} />
              </Section>
            )}
            {d.disputes.length > 0 && (
              <Section title="有争议的评测" id="a-disputes">
                {d.disputes.map((e) => (
                  <div key={e.id} className="adm-item">
                    <p>
                      {e.title} · 第 {e.milestone} 轮{e.repeat_p != null && <> · p={e.repeat_p.toExponential(2)}</>}
                    </p>
                    {(
                      [
                        [e.first_node, e.first_matches],
                        [e.second_node, e.second_matches],
                      ] as const
                    ).map(([n, matches]) => (
                      <p key={n} className="num">
                        {n} ·{" "}
                        {parseJson<{ anchor: string; wins: number; draws: number; losses: number }[]>(matches, [])
                          .map((m) => `${m.anchor} ${m.wins} 胜 ${m.draws} 和 ${m.losses} 负`)
                          .join(" / ")}
                      </p>
                    ))}
                    {(
                      [
                        ["first", "采用初测"],
                        ["second", "采用复测"],
                        ["discard", "全部作废"],
                      ] as const
                    ).map(([decision, label]) => (
                      <ActionButton
                        key={decision}
                        confirm={`确定${label}？`}
                        run={() => api(`/api/v1/admin/evaluations/${e.id}/resolve`, { body: { decision } })}
                      >
                        {label}
                      </ActionButton>
                    ))}
                  </div>
                ))}
              </Section>
            )}
            {d.blocked_evaluations.length > 0 && (
              <Section title="被拦下的评测" id="a-retry">
                {d.blocked_evaluations.map((e) => (
                  <p key={e.id} className="adm-item">
                    {e.title} · 第 {e.milestone} 轮 · 连续三次未通过 · {e.rejection_reason}{" "}
                    <ActionButton
                      confirm={`让 ${e.title} 第 ${e.milestone} 轮的评测重新排队？`}
                      run={() => api(`/api/v1/admin/evaluations/${e.id}/retry`, { body: {} })}
                    >
                      重新排队
                    </ActionButton>
                  </p>
                ))}
              </Section>
            )}
          </>
        );
      }}
    </Loaded>
  );
}

function People() {
  return (
    <Loaded q={useAdmin()}>
      {(d) => (
        <>
          <Section id="a-users" title="用户">
            <Users list={d.users} />
          </Section>
          <Section id="a-nodes" title="机器">
            <Nodes list={d.nodes} comparisons={d.comparisons} />
          </Section>
        </>
      )}
    </Loaded>
  );
}

// ---------------------------------------------------------------- 站点设置

const SaveButton = ({ busy }: { busy: boolean }) => (
  <button className="btn small" disabled={busy}>
    保存
  </button>
);

function Invites({ list }: { list: Invite[] }) {
  return (
    <>
      {list.length > 0 && (
        <Table head={["邀请码", "备注", numeric("已用"), "学习权限", "创建时间"]}>
          {list.map((i) => (
            <tr key={i.code}>
              <td className="num">
                <b>{i.code}</b>
              </td>
              <td>{i.note}</td>
              <td className="num r">
                {i.used_count}/{i.max_uses}
              </td>
              <td>{i.grants_learn ? "授予" : "—"}</td>
              <td>
                <Stamp t={i.created_at} />
              </td>
            </tr>
          ))}
        </Table>
      )}
      <Form
        name="invite"
        className="form row adm-invite"
        resetOnSuccess
        confirm={(v) => v.learn && "用这个邀请码注册的账号会直接拿到学习权限，能改动主力权重。确定？"}
        onSubmit={async (v) => {
          const r = await api<{ code: string }>("/api/v1/admin/invites", {
            body: { note: v.note.trim(), max_uses: Number(v.uses), grants_learn: Boolean(v.learn), ...(v.code.trim() ? { code: v.code.trim() } : {}) },
          });
          return `已建好：${r.code}`;
        }}
      >
        {(busy) => (
          <>
            <Field label="备注" name="note" maxLength={60} placeholder="给谁" />
            <Field label="可用次数" name="uses" type="number" min={1} max={1000} step={1} defaultValue={5} required />
            <Field label="邀请码" name="code" maxLength={40} placeholder="不填自动生成" />
            <label className="adm-check">
              <input type="checkbox" name="learn" />
              授予学习权限
            </label>
            <button className="btn" disabled={busy}>
              建邀请码
            </button>
          </>
        )}
      </Form>
    </>
  );
}

/** 各型号单价整组保存：接口收到的是整张表。 */
function GpuRates({ s }: { s: AdminState["settings"] }) {
  const [rows, setRows] = useState(() => Object.entries(s.gpu_rates).map(([gpu, rate], id) => ({ id, gpu, rate })));
  const [next, setNext] = useState(rows.length);
  return (
    <Form
      name="gpu-rates"
      className="adm-rates"
      onSubmit={async (v) => {
        const rates: Record<string, number> = {};
        for (const { id } of rows) {
          const gpu = v[`gpu-${id}`].trim();
          if (gpu) rates[gpu] = Number(v[`rate-${id}`]);
        }
        await settings({ gpu_rates: rates });
        return "已保存";
      }}
    >
      {(busy) => (
        <>
          {rows.map((r) => (
            <div key={r.id} className="adm-rate">
              <input name={`gpu-${r.id}`} defaultValue={r.gpu} aria-label="显卡型号" placeholder="显卡型号，可写一部分" required />
              <input name={`rate-${r.id}`} defaultValue={r.rate} aria-label="每小时单价" type="number" min={0} max={10000} step="any" required />
              <button type="button" className="btn small" onClick={() => setRows(rows.filter((x) => x.id !== r.id))}>
                删除
              </button>
            </div>
          ))}
          <div className="btn-row">
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setRows([...rows, { id: next, gpu: "", rate: 0 }]);
                setNext(next + 1);
              }}
            >
              加一种显卡
            </button>{" "}
            <SaveButton busy={busy} />
          </div>
        </>
      )}
    </Form>
  );
}

function Site() {
  const { me } = useMe();
  return (
    <Loaded q={useAdmin()}>
      {(d) => {
        const s = d.settings;
        const cur = (v: number | null) => (v === null ? "不兜底" : money(v, s.cost_currency));
        return (
          <>
            <Section id="a-reg" title="注册">
              <SetRow label="注册方式" tip={REG_MODE[s.registration_mode][1]} now={REG_MODE[s.registration_mode][0]}>
                <Form
                  name="registration"
                  className="adm-edit"
                  confirm={(v) => v.mode === "open" && s.registration_mode !== "open" && "改成开放注册？任何人注册后就能接入机器、领任务，不用审批。"}
                  onSubmit={async (v) => {
                    if (v.mode === s.registration_mode) return "没有改动";
                    await settings({ registration_mode: v.mode });
                    return "已保存";
                  }}
                >
                  {(busy) => (
                    <>
                      <select name="mode" aria-label="注册方式" defaultValue={s.registration_mode} key={s.registration_mode}>
                        {(Object.entries(REG_MODE) as [RegistrationMode, [string, string]][]).map(([k, [text]]) => (
                          <option key={k} value={k}>
                            {text}
                          </option>
                        ))}
                      </select>
                      <SaveButton busy={busy} />
                    </>
                  )}
                </Form>
              </SetRow>
              <h4 className="adm-sub">邀请码</h4>
              <Invites list={d.invites} />
            </Section>
            <Section id="a-client" title="机器">
              <SetRow label="最低客户端版本" tip="低于这个版本的机器不能注册，也领不到任务" now={s.min_client_version}>
                <Form
                  name="minimum-version"
                  className="adm-edit"
                  confirm={(v) =>
                    Number(v.version) > s.min_client_version &&
                    `把最低客户端版本从 ${s.min_client_version} 提到 ${v.version}？低于 ${v.version} 的机器会立刻领不到任务，要先升级。`
                  }
                  onSubmit={async (v) => {
                    await settings({ min_client_version: Number(v.version) });
                    return "已保存";
                  }}
                >
                  {(busy) => (
                    <>
                      <input name="version" aria-label="最低客户端版本" type="number" min={0} step={1} required defaultValue={s.min_client_version} key={s.min_client_version} />
                      <SaveButton busy={busy} />
                    </>
                  )}
                </Form>
              </SetRow>
              <SetRow label="校验范围" tip={VERIFICATION_MODE[s.verification_mode][1]} now={VERIFICATION_MODE[s.verification_mode][0]}>
                <Form
                  name="verification-mode"
                  className="adm-edit"
                  confirm={(v) => v.mode === "off" && s.verification_mode !== "off" && "改成全部关闭？外部节点交上来的棋谱树搜索和正式评测也将不再复核。"}
                  onSubmit={async (v) => {
                    if (v.mode === s.verification_mode) return "没有改动";
                    await settings({ verification_mode: v.mode });
                    return "已保存";
                  }}
                >
                  {(busy) => (
                    <>
                      <select name="mode" aria-label="校验范围" defaultValue={s.verification_mode} key={s.verification_mode}>
                        {(Object.entries(VERIFICATION_MODE) as [VerificationMode, [string, string]][]).map(([k, [text]]) => (
                          <option key={k} value={k}>
                            {text}
                          </option>
                        ))}
                      </select>
                      <SaveButton busy={busy} />
                    </>
                  )}
                </Form>
              </SetRow>
              <SetRow label="复测比例" tip="正式评测通过后，请另一台评测机器复测的概率" now={pct(s.spot_check_prob)}>
                <Form
                  name="spot-check"
                  className="adm-edit"
                  onSubmit={async (v) => {
                    await settings({ spot_check_prob: Number(v.percent) / 100 });
                    return "已保存";
                  }}
                >
                  {(busy) => (
                    <>
                      <span className="adm-unit">
                        <input name="percent" aria-label="复测比例（百分比）" type="number" min={0} max={100} step="any" required defaultValue={+(s.spot_check_prob * 100).toFixed(4)} key={s.spot_check_prob} />
                        <span>%</span>
                      </span>
                      <SaveButton busy={busy} />
                    </>
                  )}
                </Form>
              </SetRow>
            </Section>
            <Section id="a-cost" title="花费">
              <SetRow label="币种" now={s.cost_currency === "USD" ? "美元" : "人民币"}>
                <Form
                  name="currency"
                  className="adm-edit"
                  onSubmit={async (v) => {
                    await settings({ cost_currency: v.currency as CostCurrency });
                    return "已保存";
                  }}
                >
                  {(busy) => (
                    <>
                      <select name="currency" aria-label="币种" defaultValue={s.cost_currency} key={s.cost_currency}>
                        <option value="CNY">人民币</option>
                        <option value="USD">美元</option>
                      </select>
                      <SaveButton busy={busy} />
                    </>
                  )}
                </Form>
              </SetRow>
              <SetRow label="兜底单价" tip="没有对上型号的显卡按这个价，每 GPU 小时；空着表示不估算" now={cur(s.gpu_hour_rate)}>
                <Form
                  name="fallback-rate"
                  className="adm-edit"
                  onSubmit={async (v) => {
                    await settings({ gpu_hour_rate: v.rate.trim() === "" ? null : Number(v.rate) });
                    return "已保存";
                  }}
                >
                  {(busy) => (
                    <>
                      <input name="rate" aria-label="兜底单价" type="number" min={0} max={10000} step="any" placeholder="不兜底" defaultValue={s.gpu_hour_rate ?? ""} key={String(s.gpu_hour_rate)} />
                      <SaveButton busy={busy} />
                    </>
                  )}
                </Form>
              </SetRow>
              <SetRow label="单价依据" tip="会公开显示在花费旁边" now={s.cost_basis || "—"}>
                <Form
                  name="cost-basis"
                  className="adm-edit"
                  onSubmit={async (v) => {
                    await settings({ cost_basis: v.basis });
                    return "已保存";
                  }}
                >
                  {(busy) => (
                    <>
                      <input name="basis" aria-label="单价依据" maxLength={200} defaultValue={s.cost_basis} key={s.cost_basis} />
                      <SaveButton busy={busy} />
                    </>
                  )}
                </Form>
              </SetRow>
              <SetRow
                label="各型号单价"
                tip="每 GPU 小时；型号可以只写一部分，按精确或包含匹配"
                now={Object.entries(s.gpu_rates).map(([gpu, rate]) => (
                  <span key={gpu} className="adm-rate-now">
                    {gpu.replace(/^NVIDIA (GeForce )?/, "")} {money(rate, s.cost_currency)}
                  </span>
                ))}
              >
                <GpuRates s={s} key={JSON.stringify(s.gpu_rates)} />
              </SetRow>
              <p className="adm-stamp quiet">
                设置更新于 <Stamp t={s.updated_at} />
              </p>
            </Section>
            {me && (
              <Section id="a-keys" title="管理密钥" note="交给 agent 代为管理站点，权限与管理员相同。不要放到显卡机器上；接入机器用的 Key 在接入页。">
                <AdminKeys me={me} />
              </Section>
            )}
          </>
        );
      }}
    </Loaded>
  );
}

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

// ---------------------------------------------------------------- 天梯

/** 有公开天梯的象棋排第一。 */
const LADDER_GAMES = GAME_CATALOG.map((g) => g.game_id).sort((a, b) => Number(b === "xiangqi") - Number(a === "xiangqi"));
const gameName = (id: string) => gameSpec(id)?.name ?? id;
const tierText = (evals: number[] | null) => (evals ? evals.map((e) => e.toLocaleString("en-US")).join(" · ") : "未设");

function parseTiers(text: string) {
  const evals = text.split(/[\s,，、·]+/).filter(Boolean).map(Number);
  if (!evals.length || evals.length > 8 || evals.some((e) => !Number.isSafeInteger(e) || e < 1 || e > 100000) || new Set(evals).size !== evals.length)
    throw new Error("填 1 到 8 个不重复的整数，每个 1 到 100000，用逗号或空格隔开");
  return evals.sort((a, b) => a - b);
}

function TierRow({ game, q }: { game: string; q: { data: LadderTiers | undefined; error: Error | null } }) {
  const t = q.data;
  const name = gameName(game);
  return (
    <SetRow label={name} tip="天元每一代在公开天梯上下哪几档（每步评估次数）" now={t ? tierText(t.current) : q.error ? "读取失败" : "…"}>
      {t && (
        <>
          <Form
            name={`tiers-${game}`}
            className="adm-edit"
            confirm={(v) => {
              // 填错时不问，交给提交时报错
              const next = (() => {
                try {
                  return parseTiers(v.evals);
                } catch {
                  return null;
                }
              })();
              return next && `把${name}天元的档位从 ${tierText(t.current)} 改成 ${tierText(next)}？立即生效：还没定级的那一代马上让位，已下的盘和分数保留。`;
            }}
            onSubmit={async (v) => {
              await api(`/api/v1/admin/ladder/${encodeURIComponent(game)}/tiers`, { method: "PUT", body: { evals: parseTiers(v.evals) } });
              return "已生效";
            }}
          >
            {(busy) => (
              <>
                <input name="evals" aria-label={`${name}的档位`} defaultValue={t.current?.join(", ") ?? ""} key={String(t.current)} placeholder="129, 1025" required />
                <SaveButton busy={busy} />
              </>
            )}
          </Form>
          {t.history.length > 0 && (
            <details className="twin adm-history">
              <summary>历史 {t.history.length} 次</summary>
              <ul>
                {t.history.toReversed().map((h) => (
                  <li key={h.since} className="num">
                    <Stamp t={h.since} /> 起 · {tierText(h.evals)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </SetRow>
  );
}

function Ladder() {
  const qs = useQueries({ queries: LADDER_GAMES.map((g) => ladderTiersQuery(g)) });
  return (
    <>
      <Section id="a-tiers" title="天元档位">
        {qs.every((q) => q.isPending) ? <PagePending inline /> : LADDER_GAMES.map((g, i) => <TierRow key={g} game={g} q={qs[i]} />)}
      </Section>
      <Section id="a-archive" title="棋谱归档">
        <Form
          name="ladder-archive"
          className="adm-edit"
          confirm={() => "把还没归档的天梯对局按月写进存储，并删掉超过 14 天的非精选明细？已归档的对局仍能查到。"}
          onSubmit={async () => {
            const r = await api<{ archived_games: number; pruned_games: number }>("/api/v1/admin/ladder/archive", { body: {} });
            return `归档 ${r.archived_games} 盘，清理明细 ${r.pruned_games} 盘`;
          }}
        >
          {(busy) => (
            <button className="btn" disabled={busy} title="每天 UTC 01:00 会自动做一次">
              现在归档
            </button>
          )}
        </Form>
      </Section>
    </>
  );
}

// ---------------------------------------------------------------- 操作记录

const ACTIONS: Record<string, string> = {
  "admin.settings.update": "改站点设置",
  "admin.user.update": "改账号",
  "admin.invite.create": "建邀请码",
  "admin.run.create": "建训练线",
  "admin.run.patch": "改训练线",
  "admin.notice.create": "发公告",
  "admin.node.quarantine": "隔离机器",
  "admin.node.roles": "限定机器角色",
  "admin.ladder.tiers": "改天梯档位",
  "admin.ladder.archive": "归档天梯棋谱",
  "admin.verification.release": "恢复自动停用",
  "admin.account.verification.release": "解除账号校验限制",
  "admin.eval.retry": "评测重新排队",
  "admin.eval.resolve": "裁定争议评测",
  "admin.storage.cleanup": "清理存储",
  "system.node.quarantine": "系统停用机器",
  "system.verification.pause": "系统暂停自动停用",
  "user.register": "注册",
  "account.redeem_invite": "用邀请码",
  "account.key.create": "建密钥",
  "account.key.revoke": "撤销密钥",
  "device.authorize": "授权机器登录",
  "node.register": "机器接入",
  "run.import.complete": "导入完成",
};

const detailText = (raw: string | null) => {
  const d = parseJson<Record<string, unknown> | null>(raw, null);
  if (!d || typeof d !== "object") return "";
  return Object.entries(d)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join(" · ");
};

function Audit() {
  const q = useInfiniteQuery(adminAuditQuery);
  // 对象写成名字：训练线、用户、机器的名字从管理状态里查，查不到就写原样的 id
  const d = useQuery(adminQuery).data;
  const entries = q.data?.pages.flatMap((p) => p.entries);
  if (!entries) return q.error ? <p className="quiet loading">加载失败：{q.error.message}</p> : <PagePending inline />;
  if (!entries.length) return <p className="quiet">还没有操作记录。</p>;
  const target = (e: AuditEntry) =>
    (e.target_type === "training_run" && d?.runs.find((r) => r.id === e.target_id)?.title) ||
    (e.target_type === "user" && d?.users.find((u) => u.id === e.target_id)?.display_name) ||
    (e.target_type === "worker_node" && d?.nodes.find((n) => n.id === e.target_id)?.node_name) ||
    (e.target_type === "ladder" && e.target_id !== "all" && gameName(e.target_id ?? "")) ||
    (e.target_type === "service_settings" ? "—" : e.target_id);
  return (
    <>
      <Table head={["时间", "操作人", "操作", "对象", "详情"]} className="adm-audit">
        {entries.map((e) => {
          const detail = detailText(e.detail_json);
          return (
            <tr key={e.id}>
              <td>
                <Stamp t={e.created_at} />
              </td>
              <td>
                {e.actor_name ?? (e.actor_user_id ? e.actor_user_id : "系统")}
                {e.actor_key_name && <div className="quiet">密钥 · {e.actor_key_name}</div>}
              </td>
              <td>{ACTIONS[e.action] ?? e.action}</td>
              <td className="adm-target" title={e.target_id ?? undefined}>
                {target(e)}
              </td>
              <td className="num">
                <div className="adm-detail" title={detail}>
                  {detail}
                </div>
              </td>
            </tr>
          );
        })}
      </Table>
      {q.hasNextPage && (
        <div className="more-games">
          <button type="button" className="btn small" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            {q.isFetchingNextPage ? "正在加载…" : q.error ? "加载失败，点此重试" : "更早的记录"}
          </button>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- 页面

const Head = ({ note }: { note?: ReactNode }) => (
  <div className="page-head">
    <h1>管理</h1>
    {note && <p>{note}</p>}
  </div>
);

export function Admin() {
  useTitle("管理");
  const { me, isAdmin, error } = useMe();
  const { tab } = useSearch({ from: "/admin" });
  // 待办的件数挂在标签上；读存储、天梯、操作记录时不为它另取管理状态，有缓存就显示
  const state = useQuery({ ...adminQuery, enabled: isAdmin && STATE_TABS.includes(tab) });
  // 窄屏时标签一行放不下，当前标签滑到看得见的地方
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const a = nav.current?.querySelector("[aria-current=page]");
    if (!nav.current || !a) return;
    const [r, n] = [a.getBoundingClientRect(), nav.current.getBoundingClientRect()];
    if (r.right > n.right) nav.current.scrollLeft += r.right - n.right + 16;
    else if (r.left < n.left) nav.current.scrollLeft -= n.left - r.left + 16;
  }, [tab, isAdmin]);
  if (me === undefined)
    return (
      <>
        <Head />
        {error ? <p className="quiet loading">登录状态读取失败：{error.message}</p> : <PagePending />}
      </>
    );
  if (!me)
    return (
      <Head
        note={
          <>
            请先用管理员账号<Link to="/connect">登录</Link>。
          </>
        }
      />
    );
  if (!isAdmin) return <Head note="当前账号没有管理员权限。" />;
  const count = state.data && todo(state.data).count;
  return (
    <>
      <Head />
      <nav className="tabs adm-tabs" aria-label="管理" ref={nav}>
        {TABS.map(([key, text]) => (
          <Link key={text} to="/admin" search={key ? { tab: key } : {}} replace resetScroll={false} activeOptions={{ exact: true, includeSearch: true }}>
            {text}
            {key === undefined && count ? <small className="adm-count num">{count}</small> : null}
          </Link>
        ))}
      </nav>
      <div className="ink-in" key={tab ?? "todo"}>
        {tab === "people" ? (
          <People />
        ) : tab === "runs" ? (
          <RunsTab />
        ) : tab === "site" ? (
          <Site />
        ) : tab === "ladder" ? (
          <Ladder />
        ) : tab === "storage" ? (
          <StoragePanel />
        ) : tab === "audit" ? (
          <Audit />
        ) : (
          <Todo />
        )}
      </div>
    </>
  );
}
