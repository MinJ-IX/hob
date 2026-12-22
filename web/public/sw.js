// Hob 的 service worker（手写，无依赖）：只缓存界面壳和带哈希的静态文件，api/ 一律走网络。
// 升级不打断用户：新版本装好后等页面提示「有新版本 · 刷新」，点了才 skipWaiting。
// 图标和 manifest 不进缓存：系统添加到主屏幕时要拿到的是服务器上最新的那一份

// 以 SW 自身注册 scope（或 sw.js 所在目录）为基路径，兼容根路径（/）和反向代理子路径（如 /assistant-app/）
const SCOPE_URL = new URL(
  (self.registration && self.registration.scope) ||
    (self.location && self.location.href ? new URL("./", self.location.href).href : `${self.location.origin}/`),
);
const SCOPE_PATH = SCOPE_URL.pathname.endsWith("/") ? SCOPE_URL.pathname : `${SCOPE_URL.pathname}/`;
const SHELL_URL = SCOPE_URL.href;
// CacheStorage 是同源共享的。路径整体编码，避免父站激活时清掉子站的缓存。
const CACHE_PREFIX = `hob-shell:${encodeURIComponent(SCOPE_PATH)}:v`;
const CACHE = `${CACHE_PREFIX}6`;

function obsoleteCache(key) {
  if (SCOPE_PATH === "/" && /^hob-shell-v[1-6]$/.test(key)) return true;
  return key.startsWith(CACHE_PREFIX) && key !== CACHE;
}

function isShellPath(relPath) {
  return relPath === "" || relPath === "index.html";
}

function resolveInScope(target) {
  if (!target) return SHELL_URL;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) return target;
  // 服务端推送的 target 可能是 "/"、"/#/group/g1"、"/?a=hob" 或相对路径 "./#/..."，统一解析在当前 scope 下
  const clean = target.replace(/^(?:\.\/|\/)+/, "");
  return new URL(clean, SCOPE_URL).href;
}

function relativePathname(pathname) {
  if (!pathname.startsWith(SCOPE_PATH)) return null;
  return pathname.slice(SCOPE_PATH.length);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    precache().then(() => {
      // 第一次装（之前没有 SW 在管）直接接管；已有旧版本就等用户点刷新
      if (!self.registration.active) return self.skipWaiting();
      return undefined;
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter(obsoleteCache).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "skip-waiting") void self.skipWaiting();
});

// 装的时候就把壳和构建产物一起缓存下来：构建后的文件名带哈希，从 index.html 里抠出来
async function precache() {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(SHELL_URL, { cache: "reload" });
    if (!response.ok) return;
    const html = await response.clone().text();
    await cache.put(SHELL_URL, response.clone());
    const urls = new Set(
      [...html.matchAll(/(?:src|href)="((?:\.\/|\/)?assets\/[^"]+)"/g)].map((match) => resolveInScope(match[1])),
    );
    await Promise.all(
      [...urls].map(async (url) => {
        const asset = await fetch(url);
        if (asset.ok) await cache.put(url, asset);
      }),
    );
  } catch {
    // 离线时装不上就先有壳，等联网后再缓存
  }
}

function isStatic(relPath) {
  return relPath.startsWith("assets/") || relPath.startsWith("fonts/");
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) cache.put(request, response.clone());
  return response;
}

// 导航：先走网络拿最新的 index.html，断网时用缓存里的界面壳
async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(SHELL_URL, response.clone());
    return response;
  } catch {
    const hit = (await cache.match(request)) || (await cache.match(SHELL_URL));
    if (hit) return hit;
    return new Response("连不上 Hob，而且这台设备还没有缓存过界面。", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== SCOPE_URL.origin) return;
  const relPath = relativePathname(url.pathname);
  if (relPath === null) return;
  // 一律不拦：接口要实时的，缓存了就是给用户看假数据
  if (relPath.startsWith("api/")) return;
  if (request.mode === "navigate") {
    if (isShellPath(relPath)) event.respondWith(networkFirst(request));
    return;
  }
  if (isStatic(relPath)) event.respondWith(cacheFirst(request));
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const title = payload.title || "Hob";
  const target = payload.url || "./";
  // 同一个对话的通知只留最新一条：服务端把对话的 target 放在 tag 里，新的顶掉旧的，替换时照样提醒
  const tag = typeof payload.tag === "string" ? payload.tag : "";
  const options = {
    body: payload.body || "",
    icon: resolveInScope("icons/icon-192.png"),
    badge: resolveInScope("icons/favicon-32.png"),
    data: { url: target },
    ...(tag ? { tag, renotify: true } : {}),
    // Safari（iOS 18.4+）认这个字段：点通知时由它自己在应用窗口里打开这个地址，不走 notificationclick。
    // 走 clients.openWindow 的话，iPhone 会在一个空白窗口上叠一个新窗口，侧滑退到头就露出空白页
    navigate: resolveInScope(target),
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

async function navigateClientInPlace(client, url) {
  if (typeof client.postMessage !== "function" || typeof MessageChannel !== "function") return false;
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      channel.port1.onmessage = null;
      channel.port1.close();
      resolve(ok);
    };
    const timer = typeof setTimeout === "function" ? setTimeout(() => done(false), 300) : undefined;
    channel.port1.onmessage = (msg) => done(Boolean(msg.data && msg.data.handled));
    try {
      client.postMessage({ type: "hob:navigate", url }, [channel.port2]);
    } catch {
      done(false);
    }
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "./";
  const url = resolveInScope(targetUrl);
  event.waitUntil(
    (async () => {
      if (self.registration.getNotifications) {
        const existing = await self.registration.getNotifications().catch(() => []);
        for (const item of existing) {
          if (item.data && item.data.url === targetUrl) item.close();
        }
      }
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        const page = new URL(client.url);
        if (page.origin !== SCOPE_URL.origin || !isShellPath(relativePathname(page.pathname))) continue;
        await client.focus();
        // 优先通过 postMessage 让已打开的窗口应用内切换，避免整页重载与历史栈堆叠；旧页面或未响应时退回 navigate
        if (await navigateClientInPlace(client, url)) return;
        if (client.navigate) await client.navigate(url);
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
