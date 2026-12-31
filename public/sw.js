// sw.js — service worker gitlab-board (PWA installable).
//
// KEAMANAN (jangan dilonggarkan): board ini di belakang login TOTP dan
// menampilkan data project kantor + status situs. Service worker HANYA
// meng-cache aset statis publik (ikon, manifest, pwa.js, qr.js, halaman
// offline). Respons /api/*, halaman login/setup, dan HTML halaman
// terautentikasi TIDAK PERNAH masuk cache — navigasi selalu network-first
// dan saat offline jatuh ke /offline yang jujur ("tidak ada data live"),
// bukan data basi yang seolah-olah live.
//
// VERSION harus sama dengan APP_VERSION di lib/core.js: nama cache ikut
// versi, cache lama dibersihkan saat activate.
const VERSION = '0.9.0-alpha.6';
const CACHE = 'gb-static-' + VERSION;
const PRECACHE = [
  '/offline',
  '/manifest.webmanifest',
  '/pwa.js',
  '/qr.js',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];
// Aset statis publik yang boleh cache-first (selain precache di atas).
function isStaticAsset(pathname) {
  return pathname === '/manifest.webmanifest' ||
    pathname === '/pwa.js' ||
    pathname === '/qr.js' ||
    pathname === '/offline' ||
    pathname.startsWith('/icons/');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // API: network saja, tidak pernah di-cache (data terautentikasi).
  if (url.pathname.startsWith('/api/')) return;

  // Navigasi halaman: network-first, tanpa menyimpan HTML-nya.
  // Offline -> halaman /offline dari precache (tanpa data apa pun).
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() =>
        caches.match('/offline').then((hit) => hit || Response.error()))
    );
    return;
  }

  // Aset statis publik: cache-first, isi dari network bila belum ada.
  if (isStaticAsset(url.pathname)) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      }))
    );
  }
  // Sisanya: biarkan browser ambil dari network seperti biasa.
});

// ---------- push notification ----------
// Payload dari server: {title, body, url, tag}. URL hanya path lokal
// (diawali "/") — payload aneh tidak bisa mengarahkan ke situs lain.
function safePath(url) {
  return typeof url === 'string' && url.startsWith('/') &&
    !url.startsWith('//') ? url : '/summary';
}

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = String(data.title || 'GitLab Board').slice(0, 120);
  event.waitUntil(self.registration.showNotification(title, {
    body: String(data.body || '').slice(0, 300),
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: String(data.tag || 'gb-push').slice(0, 80),
    data: { url: safePath(data.url) },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = safePath(event.notification.data &&
    event.notification.data.url);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          if (new URL(client.url).origin === self.location.origin) {
            if ('navigate' in client) client.navigate(target).catch(() => {});
            return client.focus();
          }
        }
        return self.clients.openWindow(target);
      })
  );
});

// Browser mengganti subscription (rotasi endpoint): daftar ulang ke
// server dengan kunci yang sama, hapus endpoint lama. Cookie sesi
// ikut terkirim same-origin; tanpa sesi server menolak dan user
// mengaktifkan ulang dari /summary.
self.addEventListener('pushsubscriptionchange', (event) => {
  const oldSub = event.oldSubscription;
  const key = oldSub && oldSub.options &&
    oldSub.options.applicationServerKey;
  if (!key) return;
  event.waitUntil(
    self.registration.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: key,
    }).then(async (sub) => {
      if (oldSub && oldSub.endpoint !== sub.endpoint) {
        await fetch('/api/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'unsubscribe', endpoint: oldSub.endpoint,
          }),
        }).catch(() => {});
      }
      await fetch('/api/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'subscribe', subscription: sub.toJSON(),
        }),
      }).catch(() => {});
    }).catch(() => {})
  );
});
