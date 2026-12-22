// 生产构建里注册 service worker：新版本装好后只提示，点了才接管并刷新。
import { appUrl } from "./base-url.ts";

let ownRegistration: Promise<ServiceWorkerRegistration | null> | undefined;

function expectedScope(): string {
  return new URL(appUrl("./"), typeof document === "undefined" ? location.href : document.baseURI).href;
}

/** getRegistration 会退回到父路径的注册，只有 scope 完全匹配才能操作。 */
export async function hobRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !navigator.serviceWorker) return null;
  try {
    const scope = expectedScope();
    const registration = await (ownRegistration ?? navigator.serviceWorker.getRegistration(scope));
    return registration?.scope === scope && registration.active ? registration : null;
  } catch {
    return null;
  }
}

export function registerServiceWorker(markUpdateReady: () => void): void {
  if (!("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    ownRegistration = navigator.serviceWorker
      .register(appUrl("sw.js"), { scope: appUrl("./") })
      .then((registration) => {
        if (registration.scope !== expectedScope()) return null;
        const watch = (worker: ServiceWorker | null) => {
          if (!worker) return;
          worker.addEventListener("statechange", () => {
            // 父站也可能控制当前页面。已有本 scope 的活动版本才算升级。
            if (worker.state === "installed" && registration.active) markUpdateReady();
          });
        };
        watch(registration.installing);
        registration.addEventListener("updatefound", () => watch(registration.installing));
        // sw.js 每次构建都一样，浏览器查不出「有新版本」；手机主屏应用又能在内存里一挂好几天。
        // 所以回到前台时取一次服务器上的首页，入口脚本换了就提示刷新
        const current = document.querySelector<HTMLScriptElement>('script[type="module"][src*="assets/"]')?.getAttribute("src") ?? "";
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState !== "visible") return;
          void fetch(appUrl("./"), { cache: "no-store" })
            .then((response) => (response.ok ? response.text() : ""))
            .then((html) => { if (newerBuild(html, current)) markUpdateReady(); })
            .catch(() => undefined);
        });
        return registration;
      })
      .catch(() => null);
  });
}

/** 服务器上的首页引用的入口脚本和正在跑的不一样：有新构建了。 */
export function newerBuild(html: string, current: string): boolean {
  const latest = html.match(/<script[^>]*type="module"[^>]*src="((?:[^"]*\/)?assets\/[^"]+)"/)?.[1];
  return !!latest && !!current && latest !== current;
}

/** 点了「刷新」：让新 SW 立刻接管，接管完刷新页面。 */
export async function applyUpdate(): Promise<void> {
  if (!("serviceWorker" in navigator)) {
    location.reload();
    return;
  }
  const registration = await hobRegistration();
  if (!registration?.waiting) {
    location.reload();
    return;
  }
  let reloaded = false;
  const reload = () => {
    if (reloaded) return;
    reloaded = true;
    location.reload();
  };
  navigator.serviceWorker.addEventListener("controllerchange", reload, { once: true });
  registration.waiting.postMessage("skip-waiting");
  // 有的浏览器接管了也不发 controllerchange：不能让「刷新」点了没反应
  setTimeout(reload, 1200);
}

/** 监听 service worker 发来的通知跳转消息，直接在当前窗口内切页，避免整页重载往历史栈里堆旧记录。 */
export function listenServiceWorkerMessages(onNavigate: (url: string) => boolean): () => void {
  if (typeof navigator === "undefined" || !navigator.serviceWorker?.addEventListener) return () => undefined;
  const handler = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; url?: unknown } | null;
    if (data?.type !== "hob:navigate" || typeof data.url !== "string") return;
    const handled = onNavigate(data.url);
    const port = event.ports?.[0];
    if (port) port.postMessage({ handled });
  };
  navigator.serviceWorker.addEventListener("message", handler);
  return () => navigator.serviceWorker.removeEventListener("message", handler);
}
