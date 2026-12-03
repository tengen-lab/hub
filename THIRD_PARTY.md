# 第三方内容

Hub 使用以下直接依赖。各包保留上游的版权声明和许可条款。直接与间接依赖的确切版本及许可证标识见 [package-lock.json](package-lock.json)。

## 运行时依赖

| npm 包 | 许可证 | 上游版权声明 |
| --- | --- | --- |
| `better-auth`、`@better-auth/api-key` | MIT | Copyright (c) 2024 - present, Bereket Engida |
| `hono` | MIT | Copyright (c) 2021 - present, Yusuke Wada and Hono contributors |
| `react`、`react-dom` | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. |
| `@tanstack/react-query`、`@tanstack/react-router` | MIT | Copyright (c) 2021-present Tanner Linsley |

## 开发、构建与测试依赖

| npm 包 | 上游声明的许可证 |
| --- | --- |
| `@cloudflare/vite-plugin`、`@cloudflare/vitest-plugin` | MIT |
| `@cloudflare/workers-types`、`wrangler` | MIT OR Apache-2.0 |
| `@types/node`、`@types/react`、`@types/react-dom` | MIT |
| `vite`、`@vitejs/plugin-react`、`vitest` | MIT |
| `prettier` | MIT |
| `typescript` | Apache-2.0 |

随包发布的许可证文件保留完整条款。Prettier 和 TypeScript 在各自的 `THIRD-PARTY-NOTICES.md` 和 `ThirdPartyNoticeText.txt` 中另列其包含的第三方内容。

## 示例棋谱

围棋示例由 KataGo 在本地低访问数自对弈生成。五子棋、象棋和黑白棋示例由项目脚本生成，均使用天元引擎逐手校验。生成方式见 [web/demo-games.ts](web/demo-games.ts)。
