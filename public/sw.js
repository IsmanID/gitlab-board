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
const VERSION = '0.9.0-alpha.5';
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
