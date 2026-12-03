/**
 * 离线入口的 Service Worker。
 *
 * 页面、脚本和样式必须作为一套完整入口出现：安装时先把整套资源放进
 * staging:<版本>，全部成功后才改名为 assets:<版本>；任何一步失败都只清理
 * 这次未完成的暂存，不触碰正在工作的旧版本缓存，旧标签可以继续读取。
 *
 * 版本号由构建脚本写入（与 index.html 中 main.js?v= 的值一致）。
 */
const VERSION = "1fc098f1";
const BUILD_TAG = "1fc098f1";
const PREFIX = "field-notebook:";
const ASSET_PREFIX = `${PREFIX}assets:`;
const STAGING_PREFIX = `${PREFIX}staging:`;
const FAILED_PREFIX = `${PREFIX}failed:`;
const SCOPE = self.registration.scope;
/** 构建占位符未替换时退回按作用域区分的开发版本，避免混用其他站点的缓存。 */
const version = VERSION.includes("c4ad5855")
  ? `dev-${SCOPE}`
  : VERSION;

const assetPaths = [
  "./index.html",
  "./desk.css",
  "./main.js",
  "./client.js",
  "./notebook-core.js",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
];
const assets = assetPaths.map((path) => {
  const url = new URL(path, SCOPE);
  // 页面引用的 main.js 带 ?v=，缓存键统一去掉查询串。
  url.search = "";
  return url.href;
});
const PAGE_URL = new URL("./index.html", SCOPE).href;
const stagingName = `${STAGING_PREFIX}${version}`;
const assetName = `${ASSET_PREFIX}${version}`;

/**
 * 安装：整套资源先落到 staging:<版本>，全部成功后再一次性改名。
 * 失败时只删这个暂存，旧版本缓存原样保留。
 */
self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(stagingName);
      try {
        await cache.addAll(assets);
      } catch (error) {
        // 未完成的暂存保留下来但不参与读取：离线缓存页可以据此说明
        // “这次更新仍待补齐”，并由“清理曾失败的下载”主动删除。
        // 完整的旧版本缓存完全不动，旧标签仍可继续工作。
        await caches
          .open(`${FAILED_PREFIX}${version}`)
          .then((failed) =>
            failed.put(
              new Request(`${new URL("./failed-download", SCOPE).href}?v=${version}`),
              new Response(
                JSON.stringify({
                  version,
                  build: BUILD_TAG,
                  failedAt: new Date().toISOString(),
                  message: error && error.message,
                }),
                { headers: { "content-type": "application/json" } },
              ),
            ),
          )
          .catch(() => {});
        throw error;
      }
      const previous = await caches.keys();
      // 先确认暂存完整，再改名；旧缓存不在此刻删除。
      await caches.delete(assetName).catch(() => {});
      await cache.keys().then(async (requests) => {
        const complete = await caches.open(assetName);
        for (const request of requests) {
          const response = await cache.match(request);
          if (response) await complete.put(request, response);
        }
      });
      await caches.delete(stagingName).catch(() => {});
      // 新版本已经完整，之前那次的失败标记可以一并清掉。
      await caches.delete(`${FAILED_PREFIX}${version}`).catch(() => {});
      const staleFailed = previous.filter((name) =>
        name.startsWith(FAILED_PREFIX),
      );
      await Promise.all(
        staleFailed.map((name) => caches.delete(name).catch(() => {})),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      const clients = await self
        .clients.matchAll({ type: "window", includeUncontrolled: true })
        .catch(() => []);
      clients.forEach((client) =>
        client.postMessage({ type: "version", version, build: BUILD_TAG }),
      );
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "SKIP_WAITING") {
    self.skipWaiting().catch(() => {});
    return;
  }
  if (data.type === "STATE" && event.ports && event.ports[0]) {
    event.ports[0].postMessage({
      type: "STATE",
      version,
      build: BUILD_TAG,
      staging: [stagingName],
      asset: assetName,
    });
  }
});

async function cachedResponse(request) {
  const cached = await caches
    .open(assetName)
    .then((cache) => cache.match(request, { ignoreSearch: true }))
    .catch(() => null);
  return cached || fetch(request);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  url.search = "";
  if (url.origin !== new URL(SCOPE).origin) return;
  const scopePath = new URL(SCOPE).pathname;
  const isPage =
    url.href === SCOPE ||
    url.href === PAGE_URL ||
    url.pathname === scopePath;
  if (!isPage && !assets.includes(url.href)) return;
  event.respondWith(cachedResponse(request));
});
