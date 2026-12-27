const CACHE_NAME = 'jp27-adventure-v40';
// 核心頁面：一定要快取成功，PWA 才能離線使用
const CORE_SHELL = [
  './',
  './index.html'
];
// 次要資源：快取失敗也不影響 Service Worker 安裝（改用輕量圖示，省下約 830 KB）
const OPTIONAL_SHELL = [
  './manifest.webmanifest',
  './cloud-sync.js',
  './maps-route.js',
  './icon-180.png',
  './icon-192.png',
  './icon-512.webp'
];

// HTML 優先抓網路，超過此時間（毫秒）就先用快取，避免弱網假連線卡住
const NETWORK_TIMEOUT_MS = 4000;

// 安裝時快取核心頁面與圖示，並立即跳過等待
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(CORE_SHELL);
      await Promise.all(
        OPTIONAL_SHELL.map((url) => cache.add(url).catch(() => {}))
      );
    })
  );
  self.skipWaiting();
});

// 啟用時自動清除所有舊版快取，並立即接管所有分頁
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

// 安全寫入快取：失敗（例如空間不足）時靜默忽略
function putInCache(req, res) {
  return caches.open(CACHE_NAME)
    .then((cache) => cache.put(req, res))
    .catch(() => {});
}

// 帶逾時的網路請求
function fetchWithTimeout(req, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(req).then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // 只處理 GET 請求
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // 1. 外部 API 與第三方資源直接走網路，不快取（避免幹擾 Gemini API、天氣、匯率、翻譯）
  if (url.origin !== self.location.origin) {
    return;
  }

  // 同源動態 API 與健康檢查直接走網路，不寫入快取
  if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
    return;
  }

  // 2. HTML 頁面（導航請求或 index.html）：Network First（優先抓最新，斷網或逾時才用快取）
  const isHtml =
    req.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('.html');

  if (isHtml) {
    event.respondWith(
      fetchWithTimeout(req, NETWORK_TIMEOUT_MS)
        .then((res) => {
          if (res && res.status === 200) {
            putInCache(req, res.clone());
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((cached) => cached || caches.match('./index.html'))
        )
    );
    return;
  }

  // 3. 其他同源靜態檔案：Cache First（先讀快取，沒快取才抓網路並存起來）
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.status === 200) {
          putInCache(req, res.clone());
        }
        return res;
      });
    })
  );
});
