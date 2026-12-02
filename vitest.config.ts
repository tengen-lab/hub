import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        // 接口测试跑在 workerd 里，用真实的 D1 与 R2 绑定
        plugins: [
          cloudflareTest(async () => ({
            main: "./src/index.ts",
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: { bindings: { TEST_MIGRATIONS: await readD1Migrations("./migrations") } },
          })),
        ],
        test: { name: "worker", include: ["test/**/*.test.ts"] },
      },
      { test: { name: "web", include: ["web/**/*.test.ts"] } },
    ],
  },
});
