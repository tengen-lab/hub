import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), cloudflare({ viteEnvironment: { name: "worker" } })],
  environments: {
    // Worker 的 source map 随部署上传给 Workers Logs；前端的不公开
    worker: { build: { sourcemap: true } },
  },
});
