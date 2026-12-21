/* ON AIR DESK 서비스 워커 — 앱 화면 파일만 캐시한다 (네트워크 우선)
 *
 * - 같은 출처의 GET만 처리한다. 네트워크 응답이 오면 캐시를 갱신하고 그대로 돌려준다
 *   → 배포하면 다음 접속(새로고침·앱 다시 실행)부터 바로 새 버전.
 * - 네트워크가 실패할 때만 캐시로 응답한다. 오프라인이면 앱 화면만 열린다(방송·다시 듣기는 GAS가 필요).
 * - 다른 출처(GAS, CDN, Hugging Face 음성 모델)와 Range 요청은 건드리지 않는다.
 *   음성 모델은 tts-worker.js가 자기 캐시(onair-supertonic3-…)에 저장하며, 여기서는 그 캐시를 지우지 않는다.
 */
const CACHE = "onair-shell-v1";
const CACHE_PREFIX = "onair-shell-";
const SHELL = [
  "./",
  "index.html",
  "css/style.css",
  "js/app.js",
  "js/config.js",
  "js/gas-client.js",
  "js/tts-manager.js",
  "js/tts-worker.js",
  "js/audio-engine.js",
  "js/cover-art.js",
  "manifest.webmanifest",
  "assets/icon-180.png",
  "assets/icon-192.png",
  "assets/icon-512.png",
  "assets/icon-maskable-512.png",
];

const scopeUrl = (path) => new URL(path, self.registration.scope).href;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL.map((path) => new Request(scopeUrl(path), { cache: "reload" })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.headers.has("range")) return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(new URL(self.registration.scope).pathname)) return; // 같은 도메인의 다른 사이트
  event.respondWith(networkFirst(event, req, url.origin + url.pathname));
});

async function networkFirst(event, req, key) {
  try {
    const res = await fetch(req);
    if (res && res.ok && res.type === "basic") {
      const copy = res.clone();
      event.waitUntil(caches.open(CACHE).then((cache) => cache.put(key, copy)).catch(() => {}));
    }
    return res;
  } catch (err) {
    const cache = await caches.open(CACHE);
    let cached = await cache.match(key);
    if (!cached && req.mode === "navigate") {
      cached = (await cache.match(scopeUrl("index.html"))) || (await cache.match(scopeUrl("./")));
    }
    if (!cached) throw err;
    // 리다이렉트를 거친 응답은 페이지 이동에 그대로 쓸 수 없다 → 본문만 새 응답으로
    return cached.redirected
      ? new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: cached.headers })
      : cached;
  }
}
