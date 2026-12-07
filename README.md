# tengen-lab/hub

天元（Tengen）通用分布式棋类训练中心与实时进度网站：

- **技术栈**（全 TypeScript，一个 Worker 同时提供接口和页面）：
  - 接口：Cloudflare Workers + Hono + D1 (SQLite) + R2 + Better Auth（`@better-auth/api-key` + `deviceAuthorization`）
  - 页面：React 19 + TanStack Router + TanStack Query
  - 构建与测试：Vite + `@cloudflare/vite-plugin`，Vitest + `@cloudflare/vitest-plugin`（接口测试在 workerd 里用真实 D1 / R2 绑定运行）
- **支持三种注册准入**：管理员后台可实时切换 `approval`（审批制）/ `invite`（邀请码）/ `open`（开放注册）。
- **角色权限分级**：审批通过的账号可运行 `Actor`（自对弈产谱）。`Evaluator`（里程碑评测）与 `Learner`（校验数据、更新权重）分别需要评测权限和学习权限，管理员拥有全部权限。

## 本地开发与联调

```bash
npm ci
cp .dev.vars.example .dev.vars
npm run db:migrations:local
npm run dev
```

接口源码在 `src/`，页面源码在 `web/`。`npm run dev` 用一个 Vite 进程同时运行两者，改动即时生效。构建产物在 `dist/`，不进 git。界面取舍见 [docs/frontend-design-notes.md](docs/frontend-design-notes.md)。

`npm run dev` 时页脚有“示例预览”，用编造的数据查看全部页面。线上构建里没有这个入口，示例数据也不打包。

查看本机网页：`http://127.0.0.1:8787`。首个用 `ADMIN_EMAIL` 或本地 `BOOTSTRAP_FIRST_USER_ADMIN=true` 注册的账号自动成为管理员。

## 管理线上站点

日常管理（建训练线、发公告、审批、邀请码、单价等）可以在网页的管理页做，也可以让 agent 用管理密钥调接口，见 [docs/admin-api.md](docs/admin-api.md)。管理密钥在管理页生成和撤销。

权重和棋谱怎么上传、核对、清理，见 [产物文档](docs/artifacts.md)。学习节点训完一轮后怎么在后台交付、接着领下一轮，见 [学习轮接续](docs/learner-pipeline.md)。租约、校验停用与训练回退涉及的数据库规则，见 [D1 触发器](docs/d1-triggers.md)。

客户端安装包使用独立的 R2 桶 `tengen-releases`，建桶和发布步骤见[客户端发布](docs/releases.md)。

## 验证

```bash
npm run typecheck   # Worker 与前端两套 tsconfig
npm test
TENGEN_BIN=/path/to/tengen npm run test:e2e
```

## 部署

首次部署前：

1. `npx wrangler login`。
2. `npx wrangler d1 create tengen-hub`，把返回的 id 填进 `wrangler.jsonc`（仓库里是占位值）；`npx wrangler r2 bucket create tengen-hub-artifacts`。
3. 把 `wrangler.jsonc` 里的 `BETTER_AUTH_URL` 改成正式网址，`BOOTSTRAP_FIRST_USER_ADMIN` 改成 `"false"`，否则第一个注册的陌生人会成为管理员。没有开启邮件验证（`REQUIRE_EMAIL_VERIFICATION`）时，系统不核实邮箱归属，部署后请立刻自己用 `ADMIN_EMAIL` 注册，别让人抢先。
4. 运行 `npx wrangler secret put ADMIN_EMAIL`，输入管理员邮箱。再运行 `npx wrangler secret put BETTER_AUTH_SECRET`，输入至少 32 个字符的会话密钥。

之后每次线上发布由 GitHub Actions 自动完成：

1. 将改动合入 `main`（PR 和推送 `main` 会自动跑 `.github/workflows/ci.yml` 的类型检查、测试与构建）。
2. 在 `main` 的目标提交上打 `v*` 标签并推送（例如 `git tag v0.1.0 && git push origin v0.1.0`），触发 `.github/workflows/deploy.yml`：校验提交在 `main` 上、跑完检查后进入受保护的 `production` 环境，自动执行远程 D1 迁移、`vite build && wrangler deploy`，并探活校验 `https://tengen.atoma.one` 的 `x-hub-build` 响应头生效。
3. GitHub `production` 环境需配置 `CLOUDFLARE_API_TOKEN`（Account 级 `Workers Scripts: Edit`、`D1: Edit` 与 Zone 级 `Workers Routes: Edit`）和 `CLOUDFLARE_ACCOUNT_ID`。

如需本机应急手动部署，仍可执行：

```bash
npm run db:migrations:remote   # 先迁移，新代码依赖新表
npm run deploy                 # vite build && wrangler deploy
```

## 许可证

Copyright (c) 2026 zhiyue and tengen-lab contributors

本项目采用 [MIT 许可证](LICENSE)。第三方依赖的许可证和署名见 [THIRD_PARTY.md](THIRD_PARTY.md)。
