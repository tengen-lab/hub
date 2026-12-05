// 接入：登录注册、终端设备授权、API Key、上手命令、我的节点。始终连接真实服务。
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { isAdminKey } from "../../src/domain";
import { api, authMetaQuery } from "../api";
import { FreshKey, KeyTable } from "../components/keys";
import { cnText, hours, int, nodeHardware, ROLE } from "../format";
import { useMe, useTitle } from "../hooks";
import { toast } from "../store";
import type { Me } from "../types";
import { ActionButton, Ago, Command, Facts, Field, Form, PagePending, Section, Status, Table } from "../ui";

const right = (text: string) => ({ text, right: true }) as const;

// ---------------------------------------------------------------- 登录与注册

const signIn = (email: string, password: string) =>
  api("/api/auth/sign-in/email", { body: { email, password } });

function AuthPanel() {
  const meta = useQuery(authMetaQuery).data;
  const { token: resetToken, error: urlError } = useSearch({ strict: false });
  const navigate = useNavigate();
  const [mode, setMode] = useState<"login" | "signup" | "forgot" | "verify">("login");
  const [banner, setBanner] = useState<string>();
  const reg = meta?.registration_mode ?? "approval";
  const tab = (v: "login" | "signup", text: string) => (
    <button
      type="button"
      data-value={v}
      aria-pressed={mode === v}
      onClick={() => {
        setBanner(undefined);
        setMode(v);
      }}
    >
      {text}
    </button>
  );
  const oauth = async (provider: string) => {
    const { url } = await api<{ url: string }>("/api/auth/sign-in/social", {
      body: { provider, callbackURL: location.href },
    });
    location.href = url;
  };
  return (
    <>
      {meta?.bootstrap_pending && (
        <p className="note">站点目前还没有账号。按当前配置，第一个注册的账号将自动成为管理员。</p>
      )}
      {urlError && (
        <p className="note">
          {urlError === "INVALID_TOKEN"
            ? "邮件里的验证或重置链接已失效，请重新发送。"
            : `登录认证失败：${urlError}`}
        </p>
      )}
      {banner && <p className="note">{banner}</p>}
      {resetToken ? (
        <Form
          key={resetToken}
          name="reset"
          resetOnSuccess
          onSubmit={async (v) => {
            await api("/api/auth/reset-password", {
              body: { newPassword: v.password, token: resetToken },
            });
            setBanner("密码已更新，请用新密码登录。");
            setMode("login");
            void navigate({ to: "/connect", search: {}, replace: true });
          }}
        >
          {(pending) => (
            <>
              <p className="quiet">请设置新密码。</p>
              <Field
                label="新密码"
                name="password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                required
                hint="至少 8 位"
              />
              <p className="btn-row">
                <button className="btn primary" disabled={pending}>
                  保存新密码
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => void navigate({ to: "/connect", search: {}, replace: true })}
                >
                  取消并返回登录
                </button>
              </p>
            </>
          )}
        </Form>
      ) : (
        <>
          <div className="tabs" role="group" aria-label="登录或注册">
            {tab("login", "登录")}
            {tab("signup", "注册")}
          </div>
          {mode === "login" ? (
            <Form
              key="login"
              name="login"
              onSubmit={async (v) => {
                setBanner(undefined);
                await signIn(v.email.trim(), v.password);
              }}
            >
              {(pending) => (
                <>
                  <Field label="邮箱" name="email" type="email" autoComplete="email" required />
                  <Field label="密码" name="password" type="password" autoComplete="current-password" required />
                  <p className="btn-row">
                    <button className="btn primary" disabled={pending}>
                      登录
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => {
                        setBanner(undefined);
                        setMode("forgot");
                      }}
                    >
                      忘记密码？
                    </button>
                    {meta?.email_verification_required && (
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => {
                          setBanner(undefined);
                          setMode("verify");
                        }}
                      >
                        重发验证邮件
                      </button>
                    )}
                  </p>
                </>
              )}
            </Form>
          ) : mode === "forgot" ? (
            <Form
              key="forgot"
              name="forgot"
              onSubmit={async (v) => {
                await api("/api/auth/request-password-reset", {
                  body: { email: v.email.trim(), redirectTo: `${location.origin}/connect` },
                });
                return "如果该邮箱已注册，重置密码邮件已发送，请查收。";
              }}
            >
              {(pending) => (
                <>
                  <Field
                    label="注册邮箱"
                    name="email"
                    type="email"
                    autoComplete="email"
                    required
                    hint="重置链接 1 小时内有效"
                  />
                  <p className="btn-row">
                    <button className="btn primary" disabled={pending}>
                      发送重置邮件
                    </button>
                    <button type="button" className="btn small" onClick={() => setMode("login")}>
                      返回登录
                    </button>
                  </p>
                </>
              )}
            </Form>
          ) : mode === "verify" ? (
            <Form
              key="verify"
              name="resend-verify"
              onSubmit={async (v) => {
                await api("/api/auth/send-verification-email", {
                  body: { email: v.email.trim(), callbackURL: `${location.origin}/connect` },
                });
                return "如果该邮箱尚未完成验证，验证邮件已重新发送，请查收。";
              }}
            >
              {(pending) => (
                <>
                  <Field label="注册邮箱" name="email" type="email" autoComplete="email" required />
                  <p className="btn-row">
                    <button className="btn primary" disabled={pending}>
                      重发验证邮件
                    </button>
                    <button type="button" className="btn small" onClick={() => setMode("login")}>
                      返回登录
                    </button>
                  </p>
                </>
              )}
            </Form>
          ) : (
            <Form
              key="signup"
              name="signup"
              onSubmit={async (v) => {
                setBanner(undefined);
                const invite = (v.invite ?? "").trim();
                const email = v.email.trim();
                await api("/api/auth/sign-up/email", {
                  headers: invite ? { "x-tengen-invite-code": invite } : {},
                  body: { name: v.name.trim(), email, password: v.password },
                });
                try {
                  await signIn(email, v.password);
                } catch {
                  return "注册成功。验证邮件已发往你的邮箱，请先打开邮件里的链接完成验证，再回来登录。";
                }
              }}
            >
              {(pending) => (
                <>
                  <Field
                    label="昵称"
                    name="name"
                    autoComplete="nickname"
                    required
                    maxLength={40}
                    hint="会公开显示在贡献榜上"
                  />
                  <Field label="邮箱" name="email" type="email" autoComplete="email" required hint="不会公开" />
                  <Field
                    label="密码"
                    name="password"
                    type="password"
                    autoComplete="new-password"
                    minLength={8}
                    required
                    hint="至少 8 位"
                  />
                  {reg === "invite" && (
                    <Field
                      label="邀请码"
                      name="invite"
                      required
                      placeholder="TG-XXXXXXXX"
                      autoComplete="off"
                      hint="当前需要邀请码才能注册"
                    />
                  )}
                  <p className="btn-row">
                    <button className="btn primary" disabled={pending}>
                      注册
                    </button>
                  </p>
                  <p className="quiet">
                    {meta?.email_verification_required ? "注册后需先验证邮箱。" : ""}
                    {reg === "approval"
                      ? "新账号需管理员审批通过后才能接入机器。"
                      : reg === "open"
                        ? meta?.email_verification_required
                          ? "验证通过后即可接入机器。"
                          : "注册后即可接入机器。"
                        : "使用有效邀请码即可自动启用账号并接入机器。"}
                  </p>
                </>
              )}
            </Form>
          )}
        </>
      )}
      {meta && meta.providers.length > 0 && (
        <div className="oauth">
          <p className="quiet">或使用第三方账号登录{reg === "invite" && "（邀请制下仅限已注册账号）"}</p>
          <p className="btn-row">
            {meta.providers.map((p) => (
              <ActionButton key={p} className="btn" run={() => oauth(p)}>
                {p === "github" ? "GitHub" : p === "google" ? "Google" : p}
              </ActionButton>
            ))}
          </p>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- 账号

function AccountPanel({ me }: { me: Me }) {
  const u = me.user;
  return (
    <>
      <div className="who">
        <div>
          <h3>{u.name}</h3>
          <p className="quiet num">{u.email}</p>
        </div>
        <div>
          <Status s={u.approval_status} label={u.approval_status === "pending" ? "等待审批" : undefined} />
          <ActionButton run={() => api("/api/auth/sign-out", { body: {} })}>退出登录</ActionButton>
        </div>
      </div>
      {u.verification_reason && <div className="note"><p>账号已停止领任务。{u.verification_reason}</p></div>}
      {(u.approval_status === "suspended" || u.approval_status === "rejected") && (
        <div className="note">
          <p>账号{u.approval_status === "suspended" ? "已停用" : "未通过审批"}，不能授权机器或创建 API Key。如有疑问请联系管理员。</p>
        </div>
      )}
      {u.approval_status === "pending" && (
        <div className="note">
          <p>账号尚未启用，暂时不能授权机器或创建 API Key。可以等待管理员审批，也可以输入邀请码立即启用。</p>
          <Form
            name="redeem"
            className="form row"
            onSubmit={async (v) =>
              void (await api("/api/v1/account/redeem-invite", { body: { code: v.code.trim() } }))
            }
          >
            {(pending) => (
              <>
                <Field label="邀请码" name="code" required placeholder="TG-XXXXXXXX" autoComplete="off" />
                <button className="btn primary" disabled={pending}>
                  启用账号
                </button>
              </>
            )}
          </Form>
        </div>
      )}
      <Facts
        items={[
          ["可用角色", u.allowed_roles.map((r) => ROLE[r]).join("、") || "暂无"],
          ["贡献评估", cnText(u.evals_contributed)],
          ["棋局", cnText(u.games_contributed)],
          ["GPU 小时", hours(u.gpu_seconds)],
        ]}
      />
    </>
  );
}

// ---------------------------------------------------------------- 终端设备授权

/** 授权码输入：平时在上手步骤第 2 步里；从终端给的链接打开时，单独放到页面最上面。 */
function DeviceForm({ me, fromUrl, onDone }: { me: Me | null; fromUrl?: string; onDone(): void }) {
  const user = me?.user;
  const ready = user?.approval_status === "approved";
  return (
    <Form
      key={fromUrl ?? ""}
      name="device"
      className="form row"
      onSubmit={async (v) => {
        const userCode = v.code.trim();
        await api(`/api/auth/device?user_code=${encodeURIComponent(userCode)}`);
        await api("/api/auth/device/approve", { body: { userCode } });
        onDone();
      }}
    >
      {(pending) => (
        <>
          <label className="field">
            <span>授权码</span>
            <input
              name="code"
              className="num code-input"
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="ABCD-1234"
              defaultValue={fromUrl}
              disabled={!ready}
            />
          </label>
          <button className="btn primary" id="approveDeviceBtn" disabled={!ready || pending}>
            授权这台机器
          </button>
          {!ready && <p className="quiet">{user ? "账号启用后才能授权。" : "登录后才能授权。"}</p>}
        </>
      )}
    </Form>
  );
}

function DevicePanel({ me, code, onDone }: { me: Me | null; code: string; onDone(): void }) {
  return (
    <div className="device">
      <div>
        <h2>有一台机器请求接入</h2>
        <p>核对授权码和终端里显示的一致。不是你本人发起的，请勿授权。</p>
      </div>
      <DeviceForm me={me} fromUrl={code} onDone={onDone} />
    </div>
  );
}

// ---------------------------------------------------------------- API Key 与我的机器

function Keys({ me }: { me: Me }) {
  const [fresh, setFresh] = useState<string>();
  const ok = me.user.approval_status === "approved";
  const list = me.keys.filter((k) => !isAdminKey(k.permissions)); // 管理密钥在管理页
  return (
    <>
      <p className="sec-note">
        没有浏览器的环境（如 Colab）用 <code>tengen login --token</code> 登录，其他机器不需要。
      </p>
      {fresh && <FreshKey id="new-key" label="新的 API Key " value={fresh} />}
      <Form
        name="key"
        className="form row"
        resetOnSuccess
        onSubmit={async (v) =>
          setFresh(
            (await api<{ key: string }>("/api/v1/account/keys", { body: { name: v.name.trim() } })).key,
          )
        }
      >
        {(pending) => (
          <>
            <Field label="名称" name="name" placeholder="Colab L4" maxLength={60} required disabled={!ok} />
            <button className="btn" disabled={!ok || pending}>
              创建 API Key
            </button>
          </>
        )}
      </Form>
      {list.length ? (
        <KeyTable list={list} consequence="使用该 Key 的机器会立刻断开连接。" />
      ) : (
        <p className="quiet">还没有 API Key。</p>
      )}
    </>
  );
}

const MyNodeTable = ({ nodes }: { nodes: Me["nodes"] }) => (
  <Table head={["节点", "硬件", "状态", right("速度（次/秒）"), right("累计评估"), "最近心跳"]}>
    {nodes.map((n) => (
      <tr key={n.id} className={n.status === "offline" ? "dim" : undefined}>
        <td>
          <b>{n.node_name}</b>
        </td>
        <td className="num">{nodeHardware(n)}</td>
        <td>
          <Status s={n.status} />{" "}
          {n.status === "online" && n.ladder_game && !n.current_run_id && n.current_role === "evaluator"
            ? "天梯评测"
            : n.current_role && ROLE[n.current_role]}
        </td>
        <td className="num r">{n.last_sps ? int(n.last_sps) : "—"}</td>
        <td className="num r">{cnText(n.evals_contributed)}</td>
        <td>
          <Ago t={n.last_seen_at} />
        </td>
      </tr>
    ))}
  </Table>
);

const MyNodes = ({ me }: { me: Me }) => {
  const active = me.nodes.filter((n) => n.status !== "offline");
  const offline = me.nodes.filter((n) => n.status === "offline");
  if (!active.length) return <MyNodeTable nodes={offline} />;
  return (
    <>
      <MyNodeTable nodes={active} />
      {offline.length > 0 && (
        <details className="twin">
          <summary>离线节点（{offline.length} 台）</summary>
          <MyNodeTable nodes={offline} />
        </details>
      )}
    </>
  );
};

// ---------------------------------------------------------------- 上手步骤

export function InstallStep() {
  const installer = useQuery({
    queryKey: ["release-installer"],
    staleTime: 60_000,
    queryFn: async () => {
      const response = await fetch("/install.sh", { method: "HEAD" });
      if (response.status === 404) return false;
      if (!response.ok) throw new Error("安装包暂时无法访问");
      return true;
    },
  });
  return (
    <li>
      <h3>安装客户端</h3>
      <p>支持 Linux x86_64 和 NVIDIA 显卡，Windows 请使用 WSL2。无需编译环境或 Python。</p>
      {installer.data ? <Command text="curl -fsSL https://tengen.atoma.one/install.sh | sh" /> :
        <p className="quiet">{installer.isError ? "安装包暂时无法访问" : installer.isPending ? "正在检查安装包…" : "安装包准备中"}</p>}
      {(installer.data || installer.isError) && <a href="https://github.com/tengen-lab/engine/releases/latest">GitHub 备用下载</a>}
    </li>
  );
}

function Steps({ me, onDone }: { me: Me | null; onDone(): void }) {
  return (
    <ol className="steps">
      <InstallStep />
      <li>
        <h3>登录这台机器</h3>
        <Command text="tengen login --hub https://tengen.atoma.one" />
        <p>打开终端显示的网址，或在这里填写授权码。</p>
        <DeviceForm me={me} onDone={onDone} />
      </li>
      <li>
        <h3>开始领任务</h3>
        <Command text="tengen join" />
        <p>按 Ctrl-C 随时停止，没做完的任务会自动派给别人。</p>
      </li>
    </ol>
  );
}

export function Connect() {
  useTitle("接入");
  const { me, error } = useMe();
  const { user_code: code } = useSearch({ strict: false });
  const navigate = useNavigate();
  const onDone = () => {
    toast("授权成功，可以回到终端继续");
    if (code) void navigate({ to: "/connect", search: {}, replace: true });
  };
  return (
    <>
      <div className="page-head">
        <h1>接入</h1>
      </div>
      {me === undefined ? (
        error ? <p className="quiet loading">登录状态读取失败：{error.message}</p> : <PagePending />
      ) : (
        <>
          {code && <DevicePanel me={me} code={code} onDone={onDone} />}
          {me && me.nodes.length > 0 && (
            <Section id="my-nodes" title="我的机器">
              <MyNodes me={me} />
            </Section>
          )}
          <div className={me ? undefined : "split"}>
            {!me && (
              <Section id="account" title="账号">
                <AuthPanel />
              </Section>
            )}
            <Section id="howto" title="接入一台机器">
              <Steps me={me} onDone={onDone} />
            </Section>
          </div>
          {me && (
            <>
              <Section id="keys" title="API Key">
                <Keys me={me} />
              </Section>
              <Section id="account" title="账号">
                <AccountPanel me={me} />
              </Section>
            </>
          )}
        </>
      )}
    </>
  );
}
