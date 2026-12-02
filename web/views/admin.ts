// 管理：准入、单价、邀请码、用户、训练线、公告、节点。始终连接真实服务。
import type { AdminState, AdminUser, ClusterNode, GameCatalogEntry, Invite, Run, View } from "../types";
import {
  type ApiResult,
  formValues,
  ago,
  api,
  cnText,
  errorText,
  esc,
  NOTICE,
  REG_MODE,
  section,
  setHtml,
  stamp,
  status,
} from "../util";

let lastInvite: string | null = null;

const opt = (v: string, label: string, sel = false) =>
  `<option value="${esc(v)}"${sel ? " selected" : ""}>${esc(label)}</option>`;
const inp = (label: string, attrs: string, hint?: string) =>
  `<label class="field"><span>${label}</span><input ${attrs}>${hint ? `<small>${hint}</small>` : ""}</label>`;
const msg = '<p class="msg" role="status"></p>';

function regForm(s: AdminState["settings"]) {
  return `<form data-form="mode" class="form"><fieldset class="choices"><legend>新用户怎么加入</legend>${Object.entries(
    REG_MODE,
  )
    .map(
      ([k, [t, d]]) =>
        `<label><input type="radio" name="registration_mode" value="${k}"${s.registration_mode === k ? " checked" : ""}><span><b>${t}</b>${d}</span></label>`,
    )
    .join(
      "",
    )}</fieldset><p class="btn-row"><button class="btn primary">保存加入方式</button></p>${msg}</form>`;
}
function costForm(s: AdminState["settings"]) {
  return `<form data-form="cost" class="form"><div class="grid3">${inp(
    "每 GPU 小时单价",
    `name="rate" type="number" min="0" max="10000" step="0.01" placeholder="留空则不显示花费" value="${s.gpu_hour_rate ?? ""}"`,
  )}<label class="field"><span>货币</span><select name="currency">${opt("CNY", "人民币 ¥", s.cost_currency === "CNY")}${opt("USD", "美元 $", s.cost_currency === "USD")}</select></label>${inp("这个价是怎么定的", `name="basis" maxlength="200" placeholder="例如：云端 2080 Ti 按量价" value="${esc(s.cost_basis)}"`, "会公开显示在花费旁边")}</div><p class="btn-row"><button class="btn primary">保存单价</button></p>${msg}</form>`;
}
function invites(list: Invite[]) {
  return (
    (lastInvite
      ? `<div class="note strong"><p>新邀请码：</p><div class="cmd"><code id="last-invite">${esc(lastInvite)}</code><button class="btn small" data-action="copy" data-target="last-invite">复制</button></div></div>`
      : "") +
    (list.length
      ? `<div class="scroll"><table class="ledger"><thead><tr><th>邀请码</th><th>备注</th><th>已用</th><th>学习权限</th><th>创建</th></tr></thead><tbody>${list.map((i) => `<tr class="${i.used_count >= i.max_uses ? "dim" : ""}"><td class="num"><b>${esc(i.code)}</b></td><td>${esc(i.note || "—")}</td><td class="num">${i.used_count} / ${i.max_uses}</td><td>${i.grants_learn ? "授予" : "无"}</td><td>${stamp(i.created_at)}</td></tr>`).join("")}</tbody></table></div>`
      : '<p class="quiet">还没有邀请码。</p>')
  );
}
function users(list: AdminUser[]) {
  const order = { pending: 0, approved: 1, suspended: 2, rejected: 3 };
  const btn = (u: AdminUser, st: string, learn: boolean, label: string, cls = "") =>
    `<button class="btn small ${cls}" data-action="user" data-id="${esc(u.id)}" data-status="${st}" data-learn="${learn}">${label}</button>`;
  return `<div class="scroll"><table class="ledger"><thead><tr><th>用户</th><th>邮箱</th><th>状态</th><th>学习权限</th><th>贡献评估</th><th>注册</th><th></th></tr></thead><tbody>${list
    .slice()
    .sort((a, b) => order[a.approval_status] - order[b.approval_status])
    .map((u) => {
      const admin = u.role === "admin";
      const acts = admin
        ? '<span class="quiet">管理员</span>'
        : u.approval_status === "approved"
          ? btn(u, "approved", !u.can_learn, u.can_learn ? "收回学习权限" : "授予学习权限") +
            btn(u, "suspended", false, "停用", "danger")
          : btn(
              u,
              "approved",
              !!u.can_learn,
              u.approval_status === "pending" ? "通过" : "重新启用",
              "primary",
            ) + (u.approval_status === "pending" ? btn(u, "rejected", false, "拒绝", "danger") : "");
      return `<tr><td><b>${esc(u.display_name)}</b></td><td class="num">${esc(u.email)}</td><td>${status(u.approval_status, u.approval_status === "pending" ? "等待审批" : undefined)}</td><td>${u.can_learn || admin ? "有" : "无"}</td><td class="num">${cnText(u.evals_contributed)}</td><td>${stamp(u.created_at)}</td><td class="btns">${acts}</td></tr>`;
    })
    .join("")}</tbody></table></div>`;
}
function runs(list: Run[]) {
  if (!list.length) return '<p class="quiet">还没有训练线，用下面的表单发布第一条。</p>';
  const b = (r: Run, st: string, label: string, cls = "") =>
    `<button class="btn small ${cls}" data-action="run-status" data-run="${esc(r.id)}" data-status="${st}">${label}</button>`;
  return `<div class="scroll"><table class="ledger"><thead><tr><th>训练线</th><th>规格</th><th>进度</th><th>状态</th><th></th></tr></thead><tbody>${list
    .map(
      (r) =>
        `<tr><td><a href="/runs/${encodeURIComponent(r.id)}" data-link>${esc(r.title)}</a></td><td class="num">${esc(r.game)} · ${esc(r.arm)}</td><td class="num">${r.current_round} / ${r.target_rounds}</td><td>${status(r.status)}</td><td class="btns">${r.status === "active" ? b(r, "paused", "暂停") : r.status === "paused" ? b(r, "active", "恢复") : ""}${r.status === "archived" ? "" : b(r, "archived", "归档", "danger")}</td></tr>`,
    )
    .join("")}</tbody></table></div>`;
}
const noticeForm = (list: { id: string; title: string }[]) =>
  `<form data-form="notice" class="form"><div class="grid3"><label class="field"><span>训练线</span><select name="run" required>${list.map((r) => opt(r.id, r.title)).join("")}</select></label><label class="field"><span>类型</span><select name="kind">${Object.entries(
    NOTICE,
  )
    .map(([k, v]) => opt(k, v))
    .join("")}</select></label>${inp(
    "发生在第几轮",
    'name="round" type="number" min="0" step="1" placeholder="可不填"',
    "填了会标在曲线上",
  )}</div><label class="field"><span>发生了什么</span><textarea name="body" rows="4" maxlength="2000" required placeholder="写给外行看：发生了什么、为什么、现在怎么样了。"></textarea><small>发布后不能修改或删除，写错了就再发一条更正。</small></label><p class="btn-row"><button class="btn primary"${list.length ? "" : " disabled"}>发布公告</button></p>${msg}</form>`;

function runForm(games: GameCatalogEntry[]) {
  const n = (label: string, name: string, v: number) =>
    inp(label, `name="${name}" type="number" min="1" value="${v}" required`);
  return `<form data-form="run" class="form"><div class="grid3">${inp("标题", 'name="title" required maxlength="80" placeholder="五子棋 b6c512 分布式扩训"')}<label class="field"><span>棋种</span><select name="game">${games.map((g) => opt(g.game_id, g.display_name)).join("")}</select></label>${inp(
    "模型规格",
    'name="arm" required value="b3c128" list="arms"',
  )}<datalist id="arms">${[...new Set(games.flatMap((g) => g.default_arms))].map((a) => opt(a, a)).join("")}</datalist>${n("总轮数", "target_rounds", 64)}${n("每轮评估次数", "evals_per_round", 32768)}${n("每个分片评估次数", "evals_per_shard", 16384)}${n("每轮吸收分片数", "shards_per_round", 2)}${n("每几轮评测一次", "milestone_interval", 8)}</div><p class="btn-row"><button class="btn primary">发布训练线</button></p>${msg}</form>`;
}
function nodeTable(list: ClusterNode[]) {
  if (!list.length) return '<p class="quiet">还没有节点。</p>';
  return `<div class="scroll"><table class="ledger"><thead><tr><th>节点</th><th>归属</th><th>硬件</th><th>状态</th><th>最近心跳</th><th></th></tr></thead><tbody>${list.map((n) => `<tr><td><b>${esc(n.node_name)}</b><div class="num quiet">${esc(n.id)}</div></td><td>${esc(n.owner_name)}</td><td class="num">${esc(n.gpu_name || "CPU")}</td><td>${status(n.status)}</td><td>${ago(n.last_seen_at)}</td><td class="btns"><button class="btn small ${n.status === "quarantined" ? "" : "danger"}" data-action="quarantine" data-id="${esc(n.id)}" data-on="${n.status !== "quarantined"}">${n.status === "quarantined" ? "解除隔离" : "隔离"}</button></td></tr>`).join("")}</tbody></table></div>`;
}

const say = (form: HTMLFormElement, text: string, bad = false) => {
  const m = form.querySelector(".msg");
  if (!m) return;
  m.textContent = text;
  m.classList.toggle("bad", bad);
};

export const admin: View = {
  title: "管理",
  mount(root) {
    lastInvite = null;
    root.innerHTML = `<div class="page-head"><h1>管理</h1><p id="a-gate">正在确认权限…</p></div><div id="a-main" hidden>${section(
      "a-users",
      "用户",
      "",
      '<div id="a-user-list"></div>',
    )}${section("a-runs", "训练线", "", '<div id="a-run-list"></div>')}${section(
      "a-notice",
      "发布公告",
      "",
      '<div id="a-notice-form"></div>',
    )}${section("a-new", "新训练线", "", '<div id="a-run-form"></div>')}${section(
      "a-access",
      "准入",
      "",
      `<div class="two"><div id="a-mode"></div><div><h4>生成邀请码</h4><form data-form="invite" class="form"><div class="grid3">${inp("备注", 'name="note" maxlength="60" placeholder="给谁用"')}${inp("可用次数", 'name="max_uses" type="number" min="1" max="1000" value="5" required')}<label class="field check"><input type="checkbox" name="grants_learn"><span>同时授予学习权限</span></label></div><p class="btn-row"><button class="btn">生成邀请码</button></p>${msg}</form></div></div><div id="a-invites"></div>`,
    )}${section("a-cost", "花费", "", '<div id="a-cost-form"></div>')}${section("a-nodes", "节点", "隔离后，这台机器不能再领任务；已经交来的棋谱不受影响。", '<div id="a-node-list"></div>')}</div>`;
  },
  async update(root, ctx) {
    if (ctx.me === undefined) return;
    const gate = root.querySelector("#a-gate");
    if (!ctx.isAdmin()) {
      root.querySelector<HTMLElement>("#a-main")!.hidden = true;
      return void setHtml(
        gate,
        ctx.me ? "这个账号不是管理员。" : '请先用管理员账号<a href="/connect" data-link>登录</a>。',
      );
    }
    const res = await api<AdminState>("/api/v1/admin/state");
    if (!root.isConnected) return;
    if (!res.ok || !res.data) return void setHtml(gate, esc(errorText(res, "读取失败")));
    const data = res.data;
    const waiting = data.users.filter((u) => u.approval_status === "pending").length;
    setHtml(gate, waiting ? `有 ${waiting} 个账号在等审批。` : "没有待处理的审批。");
    root.querySelector<HTMLElement>("#a-main")!.hidden = false;
    const games = ctx.real?.games || [];
    // 表单只在选项本身变化时重画，轮询不会冲掉正在填写的内容
    setHtml(root.querySelector("#a-mode"), regForm(data.settings));
    setHtml(root.querySelector("#a-cost-form"), costForm(data.settings));
    setHtml(root.querySelector("#a-invites"), invites(data.invites));
    setHtml(root.querySelector("#a-user-list"), users(data.users));
    setHtml(root.querySelector("#a-run-list"), runs(data.runs));
    setHtml(
      root.querySelector("#a-notice-form"),
      noticeForm(data.runs.map((r) => ({ id: r.id, title: r.title }))),
    );
    setHtml(root.querySelector("#a-run-form"), runForm(games));
    setHtml(root.querySelector("#a-node-list"), nodeTable(data.nodes));
  },
  async action(name, el, ctx) {
    let res: ApiResult<unknown>;
    if (name === "user") {
      if (el.dataset.status === "suspended" && !confirm("停用这个账号？它的机器会立刻领不到任务。"))
        return true;
      res = await api(`/api/v1/admin/users/${encodeURIComponent(el.dataset.id ?? "")}/approve`, {
        body: { approval_status: el.dataset.status, can_learn: el.dataset.learn === "true" },
      });
    } else if (name === "quarantine") {
      res = await api(`/api/v1/admin/nodes/${encodeURIComponent(el.dataset.id ?? "")}/quarantine`, {
        body: { quarantined: el.dataset.on === "true" },
      });
    } else return false;
    if (!res.ok) ctx.toast(errorText(res, "操作失败"));
    await ctx.refresh();
    return true;
  },
  async submit(name, form, ctx) {
    const v = formValues(form);
    say(form, "");
    let res: ApiResult<unknown>;
    let done = "";
    if (name === "mode") {
      res = await api("/api/v1/admin/settings", {
        method: "PATCH",
        body: { registration_mode: v.registration_mode },
      });
      done = "已保存，立即生效";
    } else if (name === "cost") {
      res = await api("/api/v1/admin/settings", {
        method: "PATCH",
        body: {
          gpu_hour_rate: v.rate === "" ? null : Number(v.rate),
          cost_currency: v.currency,
          cost_basis: v.basis,
        },
      });
      done = v.rate === "" ? "已清空单价，页面不再显示花费" : "已保存，首页按新单价估算";
    } else if (name === "invite") {
      res = await api("/api/v1/admin/invites", {
        body: { note: v.note.trim(), max_uses: Number(v.max_uses), grants_learn: v.grants_learn === "on" },
      });
      if (res.ok) lastInvite = (res.data as { code: string }).code;
      done = "已生成";
    } else if (name === "notice") {
      res = await api(`/api/v1/admin/runs/${encodeURIComponent(v.run)}/notices`, {
        body: { kind: v.kind, body: v.body, round: v.round === "" ? null : Number(v.round) },
      });
      if (res.ok) form.reset();
      done = "已发布";
    } else if (name === "run") {
      const body: Record<string, string | number> = {
        title: v.title.trim(),
        game: v.game,
        arm: v.arm.trim(),
      };
      for (const k of [
        "target_rounds",
        "evals_per_round",
        "evals_per_shard",
        "shards_per_round",
        "milestone_interval",
      ])
        body[k] = Number(v[k]);
      res = await api("/api/v1/admin/runs", { body });
      done = res.ok ? `已发布，编号 ${(res.data as { run: Run }).run.id}` : "";
    } else return;
    await ctx.refresh();
    // 刷新可能重画了表单，按名字重新找到它再写结果
    const live = ctx.root.querySelector<HTMLFormElement>(`[data-form="${name}"]`);
    if (live) say(live, res.ok ? done : errorText(res, "保存失败"), !res.ok);
  },
};
