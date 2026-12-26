import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// web 是前端根目录；开发时 /api 代理到 server（HOB_PORT，默认 30148）
export default defineConfig({
  base: "./",
  root: "web",
  plugins: [react()],
  // 预打包依赖用 es2022：@novnc/novnc 顶层有 await，默认目标（chrome87 等）编不过
  // entries：build 里写了入口以后，开发服务默认只扫那几个网页的依赖；测试用的页面也要先打包好，否则打开时会中途刷新
  optimizeDeps: { entries: ["**/*.html"], esbuildOptions: { target: "es2022" } },
  // card.html 是只显示一张卡的小页面：聊天软件里的链接和手机应用打开它，不用加载整个界面
  build: { outDir: "../dist/web", emptyOutDir: true, target: "es2022", rollupOptions: { input: ["web/index.html", "web/card.html"] } },
  server: {
    port: Number(process.env.HOB_WEB_PORT ?? 5173),
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.HOB_PORT ?? 30148}`,
        changeOrigin: true,
        ws: true,
        // changeOrigin 把 Host 改成了后端地址；同源校验（改动请求和 WebSocket 握手）要拿浏览器看到的 host 比 Origin
        configure: (proxy) => {
          const forwardHost = (proxyReq: { setHeader: (name: string, value: string) => void }, req: { headers: { host?: string } }) => { if (req.headers.host) proxyReq.setHeader("x-forwarded-host", req.headers.host); };
          proxy.on("proxyReq", forwardHost);
          proxy.on("proxyReqWs", forwardHost);
        },
      },
    },
  },
});
