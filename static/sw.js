/* 오프라인 지원: 화면 파일, 마지막 메모 목록, 열어본 첨부파일을 휴대폰에 보관 */
const VER = 'v5';
const SHELL = 'memo-shell-' + VER;
const SHELL_FILES = [
  '/', '/static/style.css', '/static/app.js', '/static/icon.svg', '/static/icon-192.png', '/manifest.webmanifest',
  '/static/vendor/pdfjs/pdf.min.mjs', '/static/vendor/pdfjs/pdf.worker.min.mjs',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('memo-shell-') && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

function markCached(res) {
  const h = new Headers(res.headers);
  h.set('X-From-Cache', '1');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function networkFirst(req, cacheName) {
  try {
    const res = await fetch(req);
    if (res.status === 200) (await caches.open(cacheName)).put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await caches.match(req, { cacheName });
    if (hit) return markCached(hit);
    throw err;
  }
}

async function cacheFirst(req, cacheName) {
  const hit = await caches.match(req, { cacheName });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.status === 200) (await caches.open(cacheName)).put(req, res.clone());
  return res;
}

// 화면 파일: PC에 연결되면 최신 파일(3초 안에), 안 되면 휴대폰에 보관된 파일
async function shellFirst(req) {
  const cache = await caches.open(SHELL);
  const key = req.mode === 'navigate' ? '/' : req;
  const net = fetch(req).then((res) => {
    if (res.status === 200 && res.type === 'basic') cache.put(key, res.clone());
    return res;
  });
  const timeout = new Promise((r) => setTimeout(r, 3000, null));
  try {
    const res = await Promise.race([net, timeout]);
    if (res) return res;
  } catch (_) {}
  net.catch(() => {});
  const hit = await cache.match(key, { ignoreSearch: req.mode === 'navigate' });
  return hit || net;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const p = url.pathname;
  if (p === '/api/memos' || p === '/api/status') return e.respondWith(networkFirst(req, 'memo-data'));
  if (p.startsWith('/api/')) return; // 그 외 API는 항상 PC에서 직접
  if (p.startsWith('/files/')) {
    if (req.headers.has('range')) return;
    return e.respondWith(cacheFirst(req, 'memo-files'));
  }
  if (p === '/connect') return;
  if (req.mode === 'navigate' && p !== '/') return;
  e.respondWith(shellFirst(req));
});
