# tengen-lab/hub Agent 指南

1. 本仓库为天元分布式棋类训练中心与实时网站看板（Cloudflare Workers + D1 + R2 + SPA）。
2. 控制面只流转轻量 JSON，大模型权重、检查点与自对弈 `.npz` 分片全部通过 R2 或 HMAC 签名 Blob 端点直传。
3. 严禁提交 `.dev.vars`、`node_modules/`、`.wrangler/`、真实邮箱凭据、OAuth 密钥或 R2 私钥。
4. 代替管理员操作线上站点（建训练线、发公告、审批等）时，先读 [docs/admin-api.md](docs/admin-api.md)，其中“先问再做”的操作必须先得到站长同意。
5. 修改认证、注册模式或调度租约逻辑后，必须跑通 `npm run typecheck` 和 `npm test`（含本地 Miniflare / D1 回归）。
6. 修改训练方法、分片格式或客户端协议时，同步递增 engine 根目录的 `hub_client_version`。
7. 尚未在线上执行的数据库迁移可以修改或合并。已经在线上执行的迁移必须保留原样，后续变更新增迁移文件。
