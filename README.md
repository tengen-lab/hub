# tengen/hub

天元（Tengen）通用分布式棋类训练中心与实时进度网站：

- **技术栈**：Cloudflare Workers + D1 (SQLite) + R2 + Better Auth (`@better-auth/api-key` + `deviceAuthorization`) + 纯静态前端 SPA。
- **支持三种注册准入**：管理员后台可实时切换 `approval`（审批制）/ `invite`（邀请码）/ `open`（开放注册）。
- **角色权限分级**：普通审批通过节点可运行 `Actor`（自对弈产谱）与 `Evaluator`（里程碑评测）；`Learner`（吸收分片、更新并发布主力权重）仅限管理员或授权账号。

## 本地开发与联调

```bash
npm ci
cp .dev.vars.example .dev.vars
npx wrangler d1 migrations apply tengen-hub --local
npm run dev
```

查看本机网页：`http://127.0.0.1:8787`。首个用 `ADMIN_EMAIL` 或本地 `BOOTSTRAP_FIRST_USER_ADMIN=true` 注册的账号自动成为管理员。
