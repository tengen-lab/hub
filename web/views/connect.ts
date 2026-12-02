// 接入：登录注册、终端设备授权、API Key、上手命令、我的节点。始终连接真实服务。
import type { AuthMeta, Ctx, Me, View } from "../types";
import {
  formValues,
  ago,
  api,
  cnText,
  errorText,
  esc,
  hours,
  int,
  REG_MODE,
  ROLE,
  section,
  setHtml,
  stamp,
  status,
} from "../util";

let mode = "login";
let userCode = "";
let deviceDone = false;
let newKey: string | null = null;

const field = (label: string, attrs: string, hint?: string) =>
  `<label class="field"><span>${label}</span><input ${attrs}>${hint ? `<small>${hint}</small>` : ""}</label>`;

function authPanel(ctx: Ctx) {
  const meta: Partial<AuthMeta> = ctx.authMeta ?? {};
  const reg = ctx.real?.summary?.registration_mode || meta.registration_mode || "approval";
  const tabs = `<div class="tabs" role="group" aria-label="登录或注册"><button data-action="auth-mode" data-value="login" aria-pressed="${mode === "login"}">登录</button><button data-action="auth-mode" data-value="signup" aria-pressed="${mode === "signup"}">注册</button></div>`;
  const oauth = (meta.providers || []).length
    ? `<div class="oauth"><p class="quiet">或使用第三方账号${reg === "invite" ? "（邀请制下仅限已注册过的账号）" : ""}</p><p class="btn-row">${meta.providers!.map((p) => `<button class="btn" data-action="oauth" data-provider="${esc(p)}">${p === "github" ? "GitHub" : p === "google" ? "Google" : esc(p)}</button>`).join("")}</p></div>`
    : "";
  const boot = meta.bootstrap_pending
    ? '<p class="note">这个站点还没有任何账号。按默认设置，第一个注册的人会成为管理员。</p>'
    : "";
  const form =
    mode === "login"
      ? `<form data-form="login" class="form">${field("邮箱", 'name="email" type="email" autocomplete="email" required')}${field("密码", 'name="password" type="password" autocomplete="current-password" required')}<p class="btn-row"><button class="btn primary">登录</button></p><p class="msg" role="status"></p></form>`
      : `<form data-form="signup" class="form">${field("昵称", 'name="name" autocomplete="nickname" required maxlength="40"', "会公开显示在贡献榜上")}${field("邮箱", 'name="email" type="email" autocomplete="email" required', "不会公开")}${field(
          "密码",
          'name="password" type="password" autocomplete="new-password" minlength="8" required',
          "至少 8 位",
        )}${
          reg === "invite"
            ? field(
                "邀请码",
                'name="invite" required placeholder="TG-XXXXXXXX" autocomplete="off"',
                "当前需要邀请码才能注册",
              )
            : ""
        }<p class="btn-row"><button class="btn primary">注册</button></p><p class="quiet">${reg === "approval" ? "注册后要等管理员通过，才能领取任务。" : reg === "open" ? "注册后马上可以接入机器。" : "邀请码有效即自动通过。"}</p><p class="msg" role="status"></p></form>`;
  return boot + tabs + form + oauth;
}

function accountPanel(me: Me) {
  const u = me.user;
  const approved = u.approval_status === "approved";
  return `<div class="who"><div><h3>${esc(u.name)}</h3><p class="quiet num">${esc(u.email)}</p></div><div>${status(u.approval_status, u.approval_status === "pending" ? "等待审批" : undefined)} <button class="btn small" data-action="logout">退出登录</button></div></div>${
    approved
      ? ""
      : `<div class="note"><p>账号还没有启用，暂时不能授权机器或创建 API Key。可以等管理员通过，也可以用邀请码立即启用。</p><form data-form="redeem" class="form row">${field("邀请码", 'name="code" required placeholder="TG-XXXXXXXX" autocomplete="off"')}<button class="btn primary">启用账号</button><p class="msg" role="status"></p></form></div>`
  }<dl class="facts"><div><dt>身份</dt><dd>${u.role === "admin" ? "管理员" : "贡献者"}</dd></div><div><dt>可做的任务</dt><dd>${u.allowed_roles.map((r) => ROLE[r]).join("、") || "暂无"}</dd></div><div><dt>贡献评估</dt><dd class="num">${cnText(u.evals_contributed)}</dd></div><div><dt>棋局</dt><dd class="num">${cnText(u.games_contributed)}</dd></div><div><dt>评测对局</dt><dd class="num">${int(u.eval_matches_contributed)}</dd></div><div><dt>GPU 小时</dt><dd class="num">${hours(u.gpu_seconds)}</dd></div></dl>`;
}

function devicePanel(ctx: Ctx) {
  if (deviceDone)
    return '<div class="device done"><h2>已授权</h2><p>可以关掉这个页面，回终端继续。之后想收回权限，在下面的 API Key 里撤销即可。</p><p class="btn-row"><button class="btn" data-action="device-again">再授权一台</button></p></div>';
  const u = ctx.me?.user;
  const ready = u?.approval_status === "approved";
  const why = !u
    ? "请先在下面登录，登录后这里会保留授权码。"
    : ready
      ? `授权后，这台机器会以 <b>${esc(u.name)}</b> 的身份领取${u.allowed_roles.map((r) => ROLE[r]).join("、")}任务。`
      : "账号通过审批后才能授权机器。";
  return (
    `<div class="device${userCode ? " hot" : ""}"><div><h2>${userCode ? "终端正在请求接入" : "授权一台终端"}</h2><p>${userCode ? "请核对下面的授权码和终端里显示的一致。不是你自己发起的，请不要授权。" : "在终端执行 <code>tengen login</code> 后，把它显示的授权码填在这里。"}</p></div><form data-form="device" class="form row"><label class="field"><span>授权码</span><input name="code" class="num code-input" id="deviceUserCodeInput" required autocomplete="off" spellcheck="false" placeholder="ABCD-1234" value="${esc(userCode)}"></label><button class="btn primary" id="approveDeviceBtn"${ready ? "" : " disabled"}>授权这台机器</button>` +
    `<p class="quiet">${why}</p><p class="msg" role="status"></p></form></div>`
  );
}

function keysPanel(me: Me) {
  const ok = me.user.approval_status === "approved";
  return `<p class="sec-note">一般用 <code>tengen login</code> 授权即可。没有浏览器的环境（如 Colab）可以创建 API Key，用 <code>tengen login --token</code> 登录。</p>${
    newKey
      ? `<div class="note strong"><p>新的 API Key 只显示这一次，请马上复制保存。</p><div class="cmd"><code id="new-key">${esc(newKey)}</code><button class="btn small" data-action="copy" data-target="new-key">复制</button></div></div>`
      : ""
  }<form data-form="key" class="form row">${field("名称", `name="name" placeholder="Colab L4" maxlength="60" required${ok ? "" : " disabled"}`)}<button class="btn"${ok ? "" : " disabled"}>创建 API Key</button><p class="msg" role="status"></p></form>${
    me.keys.length
      ? `<div class="scroll"><table class="ledger"><thead><tr><th>名称</th><th>开头</th><th>创建</th><th>最近使用</th><th></th></tr></thead><tbody>${me.keys.map((k) => `<tr><td>${esc(k.name || "未命名")}</td><td class="num">${esc(k.start || "tengen_")}…</td><td>${stamp(k.createdAt)}</td><td>${k.lastRequest ? ago(k.lastRequest) : "未使用"}</td><td class="btns"><button class="btn small danger" data-action="revoke" data-id="${esc(k.id)}" data-name="${esc(k.name || "")}">撤销</button></td></tr>`).join("")}</tbody></table></div>`
      : '<p class="quiet">还没有 API Key。</p>'
  }`;
}

function myNodes(me: Me) {
  const list = me.nodes;
  if (!list.length) return '<p class="quiet">还没有接入机器。按下面的步骤执行后，这里几秒内就会出现。</p>';
  return `<div class="scroll"><table class="ledger"><thead><tr><th>节点</th><th>硬件</th><th>状态</th><th class="r">速度（次/秒）</th><th class="r">累计评估</th><th>最近心跳</th></tr></thead><tbody>${list.map((n) => `<tr><td><b>${esc(n.node_name)}</b></td><td class="num">${esc(n.gpu_name || "CPU")}</td><td>${status(n.status)}${n.current_role ? ` ${ROLE[n.current_role]}` : ""}</td><td class="num r">${n.last_sps ? int(n.last_sps) : "—"}</td><td class="num r">${cnText(n.evals_contributed)}</td><td>${ago(n.last_seen_at)}</td></tr>`).join("")}</tbody></table></div>`;
}

const cmd = (id: string, text: string) =>
  `<div class="cmd"><code id="${id}">${esc(text)}</code><button class="btn small" data-action="copy" data-target="${id}">复制</button></div>`;

function steps(ctx: Ctx) {
  const learn = ctx.me?.user?.can_learn;
  const games = ctx.real?.games || [];
  return (
    `<ol class="steps"><li><h3>编译客户端</h3><p>在 engine 仓库里执行，需要 Rust。</p>${cmd("cmd1", "cargo build --release -p tengen-worker")}</li>` +
    `<li><h3>登录这台机器</h3><p>终端会显示一个网址和授权码。在浏览器打开，核对后点“授权这台机器”。</p>${cmd("cmd2", `./target/release/tengen login --hub ${location.origin}`)}</li>` +
    `<li><h3>开始领任务</h3><p>默认做对弈和评测。按 Ctrl-C 随时可以停，没做完的任务超时后会重新分派。</p>${cmd(
      "cmd3",
      "./target/release/tengen join --roles actor,evaluator --driver pytorch --device cuda:0",
    )}${learn ? `<p>你的账号可以做学习任务：</p>${cmd("cmd4", "./target/release/tengen join --roles learner --driver pytorch --device cuda:0")}` : '<p class="quiet">学习任务会改动主力权重，只开放给管理员授权的账号。</p>'}</li>` +
    `<li><h3>没有显卡，先试流程</h3><p>用 CPU 随机落子跑一个任务，不产生有用的棋谱，只确认能连通。</p>${cmd("cmd5", "./target/release/tengen join --driver rust-rollout --once")}</li></ol>${
      games.length
        ? `<h4>已支持的棋种</h4><ul class="plain-list">${games.map((g) => `<li><b>${esc(g.display_name.replace(/\s*\(.*\)$/, ""))}</b><span class="num">${esc(g.game_id)}</span><span class="num">${g.board_rows} × ${g.board_cols}</span><span class="num quiet">${esc((g.default_arms || []).join("、"))}</span></li>`).join("")}</ul>`
        : ""
    }`
  );
}

const say = (form: HTMLFormElement, text: string, bad = true) => {
  const m = form.querySelector(".msg");
  if (!m) return;
  m.textContent = text;
  m.classList.toggle("bad", bad && !!text);
};

export const connect: View = {
  title: "接入",
  mount(root) {
    const code = new URLSearchParams(location.search).get("user_code");
    if (code && code !== userCode) {
      userCode = code;
      deviceDone = false;
    }
    newKey = null;
    root.innerHTML = `<div class="page-head"><h1>接入</h1><p id="k-reg"></p></div><div id="k-device"></div>${section(
      "account",
      "账号",
      "",
      '<div id="k-account"></div>',
    )}<div id="k-mine" hidden>${section("my-nodes", "我的机器", "", '<div id="k-nodes"></div>')}${section("keys", "API Key", "", '<div id="k-keys"></div>')}</div>${section(
      "howto",
      "上手步骤",
      "",
      '<div id="k-steps"></div>',
    )}`;
  },
  update(root, ctx) {
    if (ctx.me === undefined) return;
    const reg = ctx.real?.summary?.registration_mode || ctx.authMeta?.registration_mode;
    setHtml(
      root.querySelector("#k-reg"),
      reg ? `当前加入方式：<b>${REG_MODE[reg][0]}</b>，${REG_MODE[reg][1]}。有显卡就能出一份力。` : "",
    );
    setHtml(root.querySelector("#k-device"), devicePanel(ctx));
    setHtml(root.querySelector("#k-account"), ctx.me ? accountPanel(ctx.me) : authPanel(ctx));
    root.querySelector<HTMLElement>("#k-mine")!.hidden = !ctx.me;
    if (ctx.me) {
      setHtml(root.querySelector("#k-nodes"), myNodes(ctx.me));
      setHtml(root.querySelector("#k-keys"), keysPanel(ctx.me));
    }
    setHtml(root.querySelector("#k-steps"), steps(ctx));
  },
  async action(name, el, ctx) {
    if (name === "auth-mode") {
      mode = el.dataset.value ?? "login";
      void this.update(ctx.root, ctx);
    } else if (name === "logout") {
      await api("/api/auth/sign-out", { body: {} });
      newKey = null;
      mode = "login";
      await ctx.refresh();
    } else if (name === "revoke") {
      if (!confirm(`撤销“${el.dataset.name}”？使用它的机器会立刻断开。`)) return true;
      const res = await api(`/api/v1/account/keys/${encodeURIComponent(el.dataset.id ?? "")}`, {
        method: "DELETE",
      });
      if (!res.ok) ctx.toast(errorText(res, "撤销失败"));
      await ctx.refresh();
    } else if (name === "device-again") {
      deviceDone = false;
      userCode = "";
      void this.update(ctx.root, ctx);
    } else if (name === "oauth") {
      const res = await api<{ url?: string }>("/api/auth/sign-in/social", {
        body: { provider: el.dataset.provider, callbackURL: location.href },
      });
      if (res.ok && res.data?.url) location.href = res.data.url;
      else ctx.toast(errorText(res, "无法跳转到第三方登录"));
    } else return false;
    return true;
  },
  async submit(name, form, ctx) {
    const v = formValues(form);
    if (name === "login" || name === "signup") {
      say(form, "");
      const email = v.email.trim();
      if (name === "signup") {
        const invite = (v.invite || "").trim();
        const res = await api("/api/auth/sign-up/email", {
          headers: invite ? { "x-tengen-invite-code": invite } : {},
          body: { name: v.name.trim(), email, password: v.password },
        });
        if (!res.ok) return say(form, errorText(res, "注册失败"));
      }
      const res = await api("/api/auth/sign-in/email", { body: { email, password: v.password } });
      if (!res.ok)
        return say(
          form,
          name === "signup" && res.status === 403
            ? "注册成功。请先点开验证邮件里的链接，再回来登录。"
            : errorText(res, "登录失败"),
          name !== "signup",
        );
      await ctx.refresh();
    } else if (name === "redeem") {
      const res = await api("/api/v1/account/redeem-invite", { body: { code: v.code.trim() } });
      if (!res.ok) return say(form, errorText(res, "启用失败"));
      ctx.toast("账号已启用");
      await ctx.refresh();
    } else if (name === "key") {
      const res = await api<{ key: string }>("/api/v1/account/keys", { body: { name: v.name.trim() } });
      if (!res.ok) return say(form, errorText(res, "创建失败"));
      newKey = res.data?.key ?? null;
      await ctx.refresh();
    } else if (name === "device") {
      const code = v.code.trim();
      userCode = code;
      say(form, "");
      const claim = await api(`/api/auth/device?user_code=${encodeURIComponent(code)}`);
      if (!claim.ok) return say(form, errorText(claim, "找不到这个授权码"));
      const res = await api("/api/auth/device/approve", { body: { userCode: code } });
      if (!res.ok) return say(form, errorText(res, "授权失败"));
      deviceDone = true;
      history.replaceState(null, "", "/connect");
      await ctx.refresh();
    }
  },
};
