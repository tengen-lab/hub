// 接入：登录注册、终端设备授权、API Key、上手命令、我的节点。始终连接真实服务。
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { api, authMetaQuery } from "../api";
import { cnText, hours, int, REG_MODE, ROLE } from "../format";
import { useMe, useRealOverview, useTitle } from "../hooks";
import type { Me } from "../types";
import { ActionButton, Ago, Command, Facts, Field, Form, Section, Stamp, Status, Table } from "../ui";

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
      {u.approval_status !== "approved" && (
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
          ["身份", u.role === "admin" ? "管理员" : "贡献者"],
          ["可用角色", u.allowed_roles.map((r) => ROLE[r]).join("、") || "暂无"],
          ["贡献评估", cnText(u.evals_contributed)],
          ["棋局", cnText(u.games_contributed)],
          ["评测对局", int(u.eval_matches_contributed)],
          ["GPU 小时", hours(u.gpu_seconds)],
        ]}
      />
    </>
  );
}

// ---------------------------------------------------------------- 终端设备授权

function DevicePanel({ me }: { me: Me | null }) {
  const { user_code: fromUrl } = useSearch({ strict: false });
  const navigate = useNavigate();
  const [done, setDone] = useState(false);
  const user = me?.user;
  const ready = user?.approval_status === "approved";

  if (done)
    return (
      <div className="device done">
        <h2>授权成功</h2>
        <p>现在可以关闭此页面，回到终端继续操作。之后如需收回权限，在下方 API Key 列表中撤销即可。</p>
        <p className="btn-row">
          <button type="button" className="btn" onClick={() => setDone(false)}>
            再授权一台
          </button>
        </p>
      </div>
    );
  return (
    <div className={fromUrl ? "device hot" : "device"}>
      <div>
        <h2>{fromUrl ? "终端正在请求授权" : "授权机器"}</h2>
        {fromUrl ? (
          <p>请核对授权码是否与终端中显示的一致。如果不是你本人发起的请求，请勿授权。</p>
        ) : (
          <p>
            在终端执行 <code>tengen login</code> 后，将显示的授权码填在这里。
          </p>
        )}
      </div>
      <Form
        key={fromUrl ?? ""}
        name="device"
        className="form row"
        onSubmit={async (v) => {
          const userCode = v.code.trim();
          await api(`/api/auth/device?user_code=${encodeURIComponent(userCode)}`);
          await api("/api/auth/device/approve", { body: { userCode } });
          setDone(true);
          void navigate({ to: "/connect", search: {}, replace: true });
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
              />
            </label>
            <button className="btn primary" id="approveDeviceBtn" disabled={!ready || pending}>
              授权这台机器
            </button>
            <p className="quiet">
              {!user ? (
                "请先在下方登录，登录后授权码会自动保留。"
              ) : ready ? (
                <>
                  授权后，这台机器会以 <b>{user.name}</b> 的身份领取
                  {user.allowed_roles.map((r) => ROLE[r]).join("、")}任务。
                </>
              ) : (
                "账号启用后才能授权机器。"
              )}
            </p>
          </>
        )}
      </Form>
    </div>
  );
}

// ---------------------------------------------------------------- API Key 与我的机器

function Keys({ me }: { me: Me }) {
  const [fresh, setFresh] = useState<string>();
  const ok = me.user.approval_status === "approved";
  return (
    <>
      <p className="sec-note">
        一般用 <code>tengen login</code> 授权即可。没有浏览器的环境（如 Colab）可以创建 API Key，用{" "}
        <code>tengen login --token</code> 登录。
      </p>
      {fresh && (
        <div className="note strong" id="new-key">
          <p>新的 API Key 只显示这一次，请马上复制保存。</p>
          <Command text={fresh} />
        </div>
      )}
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
      {me.keys.length ? (
        <Table head={["名称", "前缀", "创建时间", "最近使用", ""]}>
          {me.keys.map((k) => (
            <tr key={k.id}>
              <td>{k.name || "未命名"}</td>
              <td className="num">{k.start || "tengen_"}…</td>
              <td>
                <Stamp t={k.createdAt} />
              </td>
              <td>{k.lastRequest ? <Ago t={k.lastRequest} /> : "未使用"}</td>
              <td className="btns">
                <ActionButton
                  className="btn small danger"
                  confirm={`确定撤销“${k.name || "未命名"}”？使用该 Key 的机器会立刻断开连接。`}
                  run={() => api(`/api/v1/account/keys/${encodeURIComponent(k.id)}`, { method: "DELETE" })}
                >
                  撤销
                </ActionButton>
              </td>
            </tr>
          ))}
        </Table>
      ) : (
        <p className="quiet">还没有 API Key。</p>
      )}
    </>
  );
}

const MyNodes = ({ me }: { me: Me }) =>
  me.nodes.length ? (
    <Table head={["节点", "硬件", "状态", right("速度（次/秒）"), right("累计评估"), "最近心跳"]}>
      {me.nodes.map((n) => (
        <tr key={n.id}>
          <td>
            <b>{n.node_name}</b>
          </td>
          <td className="num">{n.gpu_name || "CPU"}</td>
          <td>
            <Status s={n.status} /> {n.current_role && ROLE[n.current_role]}
          </td>
          <td className="num r">{n.last_sps ? int(n.last_sps) : "—"}</td>
          <td className="num r">{cnText(n.evals_contributed)}</td>
          <td>
            <Ago t={n.last_seen_at} />
          </td>
        </tr>
      ))}
    </Table>
  ) : (
    <p className="quiet">还没有接入机器。按下面的步骤启动客户端后，机器会在几秒内出现在这里。</p>
  );

// ---------------------------------------------------------------- 上手步骤

function Steps({ canLearn }: { canLearn: boolean }) {
  const games = useRealOverview().data?.games ?? [];
  return (
    <>
      <ol className="steps">
        <li>
          <h3>编译客户端</h3>
          <p>在 engine 仓库中执行，需要安装 Rust 环境。</p>
          <Command text="cargo build --release -p tengen-worker" />
        </li>
        <li>
          <h3>登录这台机器</h3>
          <p>终端会显示网址和授权码。用浏览器打开链接，核对授权码无误后点击“授权这台机器”。</p>
          <Command text={`./target/release/tengen login --hub ${location.origin}`} />
        </li>
        <li>
          <h3>开始领任务</h3>
          <p>默认执行对弈和评测任务。按 Ctrl-C 可随时停止，未完成的任务超时后会自动重新分配。</p>
          <Command text="./target/release/tengen join --roles actor,evaluator --driver pytorch --device cuda:0" />
          {canLearn ? (
            <>
              <p>你的账号拥有学习权限，也可以运行学习节点：</p>
              <Command text="./target/release/tengen join --roles learner --driver pytorch --device cuda:0" />
            </>
          ) : (
            <p className="quiet">学习任务会更新主力权重，仅对管理员授权的账号开放。</p>
          )}
        </li>
        <li>
          <h3>没有显卡，先试流程</h3>
          <p>用 CPU 随机落子试跑一个任务，不产生有效棋谱，只用来确认能正常连通。</p>
          <Command text="./target/release/tengen join --driver rust-rollout --once" />
        </li>
      </ol>
      {games.length > 0 && (
        <>
          <h4>已支持的棋种</h4>
          <ul className="plain-list">
            {games.map((g) => (
              <li key={g.game_id}>
                <b>{g.display_name.replace(/\s*\(.*\)$/, "")}</b>
                <span className="num">{g.game_id}</span>
                <span className="num">
                  {g.board_rows} × {g.board_cols}
                </span>
                <span className="num quiet">{g.default_arms.join("、")}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

export function Connect() {
  useTitle("接入");
  const { me } = useMe();
  const reg = useRealOverview().data?.summary.registration_mode;
  return (
    <>
      <div className="page-head">
        <h1>接入</h1>
        <p>
          {reg && (
            <>
              当前加入方式：<b>{REG_MODE[reg][0]}</b>，{REG_MODE[reg][1]}。有显卡就能出一份力。
            </>
          )}
        </p>
      </div>
      {me === undefined ? (
        <p className="quiet loading">正在确认登录状态…</p>
      ) : (
        <>
          <DevicePanel me={me} />
          <Section id="account" title="账号">
            {me ? <AccountPanel me={me} /> : <AuthPanel />}
          </Section>
          {me && (
            <>
              <Section id="my-nodes" title="我的机器">
                <MyNodes me={me} />
              </Section>
              <Section id="keys" title="API Key">
                <Keys me={me} />
              </Section>
            </>
          )}
        </>
      )}
      <Section id="howto" title="上手步骤">
        <Steps canLearn={me?.user.can_learn ?? false} />
      </Section>
    </>
  );
}
