import { createRoot } from "react-dom/client";
import { App, Crashed } from "./App.tsx";
import { ImageViewerHost } from "./components/FilePreview.tsx";
import { MessageTextReaderHost } from "./components/MessageTextReader.tsx";
import { startHistory } from "./history.ts";
import { listenServiceWorkerMessages, registerServiceWorker } from "./pwa.ts";
import { markUpdateReady, openNotificationUrl } from "./store.ts";
// 文件预览里的文档排版用 GitHub 的样式表；颜色在 styles.css 里换成 Hob 自己的
import "github-markdown-css/github-markdown.css";
import "./styles.css";
import "simple-intelligent-ui/styles.css";

createRoot(document.getElementById("root")!).render(<Crashed><App /><MessageTextReaderHost /><ImageViewerHost /></Crashed>);

// 手机上侧滑 / 返回键退回上一层页面
startHistory();

// 已打开的 PWA 窗口收到通知点击时直接应用内跳转，避免整页重载和历史栈错乱
listenServiceWorkerMessages(openNotificationUrl);

// iOS Safari 不认 user-scalable=no：双指缩放在这里拦掉，页面像 App 一样固定
document.addEventListener("gesturestart", (event) => event.preventDefault());

// iOS Safari 需要页面上有 touchstart 监听才会触发元素的 :active 按下反馈
document.addEventListener("touchstart", () => {}, { passive: true });

// 只在生产构建里注册：开发时免得 Vite 的热更新被缓存的旧壳挡住
if (import.meta.env.PROD) registerServiceWorker(markUpdateReady);

// 部署会删掉旧构建的分块文件；手机上挂在后台的旧页面再去按需加载（比如右栏的云桌面小窗）就拿不到，
// React 整页卸掉成白屏。这时直接刷新到新版本；一分钟内只刷一次，新版本里真缺文件也不会来回刷
window.addEventListener("vite:preloadError", (event) => {
  const last = Number(sessionStorage.getItem("hob.chunk-reload") ?? 0);
  if (Date.now() - last < 60_000) return;
  sessionStorage.setItem("hob.chunk-reload", String(Date.now()));
  event.preventDefault();
  location.reload();
});


