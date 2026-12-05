import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 同一次构建里网页和 Worker 用同一个构建号，网页靠它发现服务器已换了新版本
// 这个文件在一次构建里会被读不止一次（网页、Worker 各一次），存进环境变量保证两边一样
const HUB_BUILD = (process.env.HUB_BUILD ??= String(Date.now()));

export default defineConfig({
  define: { __HUB_BUILD__: JSON.stringify(HUB_BUILD) },
  plugins: [react(), cloudflare({ viteEnvironment: { name: "worker" } })],
  environments: {
    // Worker 的 source map 随部署上传给 Workers Logs；前端的不公开
    worker: { build: { sourcemap: true } },
  },
});
