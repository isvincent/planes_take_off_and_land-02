/**
 * Service Worker：離線支援
 * - 網站檔案：網路優先（逾時或離線改用快取），上傳新版後使用者下次開啟即更新
 * - Google 字體：快取優先
 * - 航班與氣象 API：不經過快取，避免把舊資料誤當成即時資料
 */
const CACHE_PREFIX = 'tsa-spotter-';
const SHELL_CACHE = `${CACHE_PREFIX}shell-v2`;
const FONT_CACHE = `${CACHE_PREFIX}fonts-v1`;
const NETWORK_TIMEOUT_MS = 3000;

const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './js/flights-data.js',
  './js/api-service.js',
  './js/app.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      // 只清除本網站的舊快取；同網域下的其他 GitHub Pages 專案不受影響
      .then((keys) => Promise.all(keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== SHELL_CACHE && key !== FONT_CACHE)
        .map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

async function networkFirst(event) {
  const { request } = event;
  const cache = await caches.open(SHELL_CACHE);

  const network = fetch(request).then(async (response) => {
    if (response.ok) await cache.put(request, response.clone());
    return response;
  });
  // 逾時改用快取後，仍讓下載在背景完成
  event.waitUntil(network.catch(() => {}));

  const timeout = new Promise((resolve) => { setTimeout(resolve, NETWORK_TIMEOUT_MS); });
  const response = await Promise.race([network, timeout]).catch(() => undefined);
  if (response) return response;

  const cached = await cache.match(request, { ignoreSearch: true })
    || (request.mode === 'navigate' ? await cache.match('./index.html') : undefined);
  return cached || network;
}

async function cacheFirst(request) {
  const cache = await caches.open(FONT_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok || response.type === 'opaque') await cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const { origin, hostname } = new URL(request.url);
  if (origin === self.location.origin) {
    event.respondWith(networkFirst(event));
  } else if (hostname === 'fonts.googleapis.com' || hostname === 'fonts.gstatic.com') {
    event.respondWith(cacheFirst(request));
  }
});
