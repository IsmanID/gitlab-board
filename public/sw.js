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
const VERSION = '0.9.0-alpha.7';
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
// Payload dari server: {title, body, url, tag, actions?} dengan
// actions maks 2 tombol kontekstual [{action, title, url}].
// URL hanya path internal board — payload aneh/rusak tidak bisa
// mengarahkan ke situs lain: url badan harus path lokal bersih,
// url tombol harus salah satu halaman board yang dikenal.
function safePath(url) {
  return typeof url === 'string' && url.startsWith('/') &&
    !url.startsWith('//') && !url.includes('\\') &&
    !/[\s\x00-\x1f\x7f]/.test(url) ? url : '/summary';
}
const ACTION_PATHS = ['/', '/sites', '/summary', '/report'];

// Validasi actions dari payload -> [{action, title, url}] bersih,
// maks 2, id unik. Bentuk rusak / url eksternal / id aneh dibuang
// diam-diam; notifikasi tetap tampil tanpa tombol itu.
function validActions(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (out.length >= 2) break;
    if (!item || typeof item !== 'object') continue;
    const action = item.action;
    const title = typeof item.title === 'string'
      ? item.title.trim().slice(0, 32) : '';
    if (typeof action !== 'string' ||
        !/^[a-z0-9_-]{1,32}$/i.test(action) || seen.has(action)) continue;
    if (!title || !ACTION_PATHS.includes(item.url)) continue;
    seen.add(action);
    out.push({ action, title, url: item.url });
  }
  return out;
}

// Batas tombol perangkat ini. Tanpa Notification.maxActions yang
// valid (browser lama / tidak mendukung actions) -> 0, artinya
// notifikasi biasa tanpa tombol, bukan error.
function maxActions() {
  const n = typeof Notification !== 'undefined'
    ? Notification.maxActions : undefined;
  return Number.isFinite(n) && n > 0 ? Math.min(2, Math.floor(n)) : 0;
}

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {
    data = { body: event.data ? event.data.text() : '' };
  }
  if (!data || typeof data !== 'object') data = {};
  const title = String(data.title || 'GitLab Board').slice(0, 120);
  const actions = validActions(data.actions).slice(0, maxActions());
  const options = {
    body: String(data.body || '').slice(0, 300),
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: String(data.tag || 'gb-push').slice(0, 80),
    data: {
      url: safePath(data.url),
      // Peta id tombol -> path, divalidasi ulang saat klik.
      actions: Object.fromEntries(actions.map(a => [a.action, a.url])),
    },
  };
  if (actions.length) {
    // showNotification hanya menerima {action, title}; url disimpan
    // di data di atas, bukan di definisi tombolnya.
    options.actions = actions.map(a => ({ action: a.action, title: a.title }));
  }
  event.waitUntil(
    self.registration.showNotification(title, options)
      .catch(() => {
        // Browser menolak options.actions: tampilkan notifikasi
        // biasa daripada tidak tampil sama sekali.
        if (!options.actions) throw new Error('showNotification gagal');
        delete options.actions;
        return self.registration.showNotification(title, options);
      })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  // Klik tombol: buka URL aksi itu (divalidasi ulang). Klik badan
  // (event.action kosong) / aksi tak dikenal: perilaku lama.
  const actionUrl = event.action && data.actions &&
    typeof data.actions === 'object'
    ? data.actions[event.action] : undefined;
  const target = ACTION_PATHS.includes(actionUrl)
    ? actionUrl : safePath(data.url);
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
