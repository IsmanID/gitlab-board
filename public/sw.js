// sw.js — service worker gitlab-board (PWA installable).
//
// KEAMANAN (jangan dilonggarkan): board ini di belakang login TOTP dan
// menampilkan data project kantor + status situs. Service worker HANYA
// meng-cache aset statis publik (ikon, manifest, pwa.js, qr.js, wa.js,
// halaman offline). Respons /api/*, halaman login/setup, dan HTML halaman
// terautentikasi TIDAK PERNAH masuk cache — navigasi selalu network-first
// dan saat offline jatuh ke /offline yang jujur ("tidak ada data live"),
// bukan data basi yang seolah-olah live.
//
// VERSION harus sama dengan APP_VERSION di lib/core.js: nama cache ikut
// versi, cache lama dibersihkan saat activate.
const VERSION = '0.9.0-alpha.14';
const CACHE = 'gb-static-' + VERSION;
const PRECACHE = [
  '/offline',
  '/manifest.webmanifest',
  '/pwa.js',
  '/qr.js',
  '/wa.js',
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
    pathname === '/wa.js' ||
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
// Payload dari server: {title, body, url, tag, actions?, wa_text?}
// dengan actions maks 2 tombol kontekstual [{action, title, url?}].
// URL hanya path internal board — payload aneh/rusak tidak bisa
// mengarahkan ke situs lain: url badan harus path lokal bersih,
// url tombol harus salah satu halaman board yang dikenal.
// Satu-satunya pengecualian tombol 'wa' (Kirim WA): payload TIDAK
// membawa URL eksternal, hanya wa_text kalimat alert; SW sendiri
// yang membangun URL WhatsApp-nya (intent URI lengkap di Android,
// deeplink whatsapp://send?text= di HP lain, https://wa.me/?text=
// di desktop/fallback) dari teks yang lolos validasi panjang +
// bentuk di bawah, di-encodeURIComponent.
function safePath(url) {
  return typeof url === 'string' && url.startsWith('/') &&
    !url.startsWith('//') && !url.includes('\\') &&
    !/[\s\x00-\x1f\x7f]/.test(url) ? url : '/summary';
}
const ACTION_PATHS = ['/', '/sites', '/summary', '/report'];

// Teks WA yang wajar: satu baris pendek (kalimat alert kita jauh
// di bawah 300 karakter), tanpa karakter kontrol dan tanpa URL
// berskema — tombol ini memforward kalimat status, bukan tautan
// sembarang dari payload. Tidak lolos = null (tombol WA dibuang).
function validWaText(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 300) return null;
  if (/[\x00-\x1f\x7f]/.test(text)) return null;
  if (/https?:\/\//i.test(text)) return null;
  return text;
}

// Validasi actions dari payload -> [{action, title, url?}] bersih,
// maks 2, id unik. Tombol 'wa' hanya lolos bila wa_text valid dan
// tidak membawa url apa pun. Bentuk rusak / url eksternal / id
// aneh dibuang diam-diam; notifikasi tetap tampil tanpa tombol itu.
function validActions(raw, waText) {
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
    if (!title) continue;
    if (action === 'wa') {
      if (!waText) continue;
      seen.add(action);
      out.push({ action, title });
      continue;
    }
    if (!ACTION_PATHS.includes(item.url)) continue;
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
  const waText = validWaText(data.wa_text);
  const actions = validActions(data.actions, waText).slice(0, maxActions());
  const options = {
    body: String(data.body || '').slice(0, 300),
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: String(data.tag || 'gb-push').slice(0, 80),
    data: {
      url: safePath(data.url),
      // Peta id tombol -> path internal, divalidasi ulang saat klik.
      // Tombol 'wa' tidak masuk peta ini; teksnya disimpan terpisah
      // dan divalidasi ulang saat klik sebelum jadi URL WhatsApp.
      actions: Object.fromEntries(
        actions.filter(a => a.url).map(a => [a.action, a.url])),
      ...(actions.some(a => a.action === 'wa') ? { wa_text: waText } : {}),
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
  // Tombol Kirim WA: URL dibangun di sini dari teks yang
  // divalidasi ulang — bukan URL mentah dari payload. Di Android
  // openWindow intent URI lengkap (action VIEW + category
  // BROWSABLE + package com.whatsapp + browser_fallback_url
  // wa.me) — format persis waIntentUrl di public/wa.js, jalur
  // yang sama dengan tombol halaman Sites sejak alpha.12,
  // setelah whatsapp:// polos terbukti jadi tab blank di
  // Chrome/PWA Android user. HP lain (iOS/mobile lain) tetap
  // deeplink whatsapp://send?text=…; desktop langsung wa.me
  // (WhatsApp Web/desktop). Tanpa halaman perantara
  // api.whatsapp.com. KONSEKUENSI package terkunci: WhatsApp
  // Business tidak ikut kebuka dari Android, jatuh ke wa.me.
  //
  // Batas jujur jalur SW: service worker tidak punya document,
  // jadi tidak ada pola visibilitychange/timer (jalur intent
  // Android di halaman Sites pun tanpa timer sejak alpha.13),
  // dan SW tidak bisa tahu aplikasi WhatsApp
  // terinstall atau tidak. Satu-satunya sinyal yang ada:
  // clients.openWindow menolak (promise reject) atau mengembalikan
  // null untuk skema yang tidak didukung browser — saat itu
  // fallback ke wa.me. Bila browser menerima intent/skema tapi
  // aplikasi ternyata tidak ada, browser_fallback_url (Android)
  // atau perilaku Android/browser yang menentukan akhirnya.
  if (event.action === 'wa') {
    const waText = validWaText(data.wa_text);
    if (waText) {
      const encoded = encodeURIComponent(waText);
      const webUrl = 'https://wa.me/?text=' + encoded;
      const ua = (self.navigator && self.navigator.userAgent) || '';
      // UA desktop yang jelas -> wa.me langsung. Android ->
      // intent lengkap. UA mobile lain/tidak terbaca (push
      // praktis selalu di HP) -> whatsapp://. Keduanya fallback
      // wa.me bila openWindow menolak/null.
      const desktopUa = ua &&
        !/Android|iPhone|iPad|iPod|Mobile|webOS|IEMobile/i.test(ua);
      const appUrl = /Android/i.test(ua)
        ? 'intent://send?text=' + encoded +
          '#Intent;scheme=whatsapp' +
          ';action=android.intent.action.VIEW' +
          ';category=android.intent.category.BROWSABLE' +
          ';package=com.whatsapp' +
          ';S.browser_fallback_url=' + encodeURIComponent(webUrl) +
          ';end'
        : 'whatsapp://send?text=' + encoded;
      event.waitUntil((async () => {
        if (!desktopUa) {
          try {
            const client = await self.clients.openWindow(appUrl);
            if (client) return;
          } catch (_) {
            // Intent/skema ditolak browser: fallback di bawah.
          }
        }
        await self.clients.openWindow(webUrl);
      })());
      return;
    }
    // Teks rusak/hilang: jatuh ke perilaku badan di bawah.
  }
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
