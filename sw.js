// 離線開啟：有網路時抓最新版並存一份，沒網路時用存的那份打開。
// 只處理本站網頁與掃碼套件，Apps Script 的請求一律不碰。
const CACHE = 'meal-card-v1';
const QR_LIB = 'https://cdnjs.cloudflare.com/ajax/libs/html5-qrcode/2.3.8/html5-qrcode.min.js';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all([
    c.addAll(['./', './index.html', './manifest.json', './icons/icon-192.png', './icons/apple-touch-icon.png']).catch(() => {}),
    c.add(QR_LIB).catch(() => {}),          // 舊手機沒有內建掃碼時要用，先存起來
  ])));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // 本站網頁：先抓網路（拿到最新版就順便存），失敗或 3 秒抓不到就用存的
  // （網路時好時壞時，抓網路可能一直不回也不失敗，不設時限會白畫面等很久）
  if (url.origin === self.location.origin) {
    const fromCache = () => caches.match(req, { ignoreSearch: true })
      .then(r => r || caches.match('./index.html'));
    const net = fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    });
    const slow = new Promise(ok => setTimeout(ok, 3000))
      .then(fromCache).then(r => r || net);          // 沒存過才繼續等網路
    e.respondWith(Promise.race([net.catch(fromCache), slow]).catch(fromCache));
    return;
  }

  // 掃碼套件（版本固定）：有存就用存的，沒有才下載
  if (req.url === QR_LIB) {
    e.respondWith(caches.match(req).then(r => r || fetch(req).then(res => {
      const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); return res;
    })));
  }
});
