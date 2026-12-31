// gitlab-board — server Docker/lokal. Logika inti di lib/core.js,
// handler API di lib/handlers.js, frontend di public/.
// Target Vercel memakai api/*.js + middleware.js dengan kode yang sama.
//
// Env: lihat lib/core.js (GitLab) dan lib/auth.js (TOTP/sesi).
//   PORT default 8080
const http = require('http');
const fs = require('fs');
const path = require('path');
const core = require('./lib/core');
const auth = require('./lib/auth');
const handlers = require('./lib/handlers');

const PORT = parseInt(process.env.PORT || '8080', 10);
const PUBLIC = path.join(__dirname, 'public');
const PAGES = {
  '/': 'index.html',
  '/summary': 'summary.html',
  '/wa-test': 'wa-test.html',
  '/wa-forward': 'wa-forward.html',
  '/report': 'report.html',
  '/sites': 'sites.html',
  '/login': 'login.html',
  '/setup': 'setup.html',
  '/offline': 'offline.html',
  '/qr.js': 'qr.js',
  '/pwa.js': 'pwa.js',
  '/wa.js': 'wa.js',
  '/sw.js': 'sw.js',
  '/manifest.webmanifest': 'manifest.webmanifest',
  '/icons/icon-192.png': 'icons/icon-192.png',
  '/icons/icon-512.png': 'icons/icon-512.png',
  '/icons/icon-maskable-512.png': 'icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png': 'icons/apple-touch-icon.png',
};
// Aset PWA publik: manifest/ikon diambil Chrome tanpa cookie dan service
// worker harus bisa terdaftar sebelum login, jadi bebas gerbang auth.
// Isinya statis tanpa data; /summary + /wa-test + /wa-forward
// tetap di belakang TOTP.
const PUBLIC_ASSETS = new Set([
  '/offline', '/qr.js', '/pwa.js', '/wa.js', '/sw.js', '/manifest.webmanifest',
  '/icons/icon-192.png', '/icons/icon-512.png',
  '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png',
]);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
};
const API = {
  '/api/board': handlers.handleBoard,
  '/api/report': handlers.handleReport,
  '/api/login': handlers.handleLogin,
  '/api/logout': handlers.handleLogout,
  '/api/setup': handlers.handleSetup,
  '/api/sites': handlers.handleSites,
  '/api/sites/check': handlers.handleSitesCheck,
  '/api/wp': handlers.handleWp,           // alias lama
  '/api/wp/check': handlers.handleWpCheck,
  '/api/pantawlink-zip': handlers.handlePantawlinkZip,
  '/api/push': handlers.handlePush,
  '/api/cron/check': handlers.handleCronCheck,
};

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 65536) req.destroy(); // bulk import domain bisa panjang
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (_) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, out) {
  res.writeHead(out.status, out.headers);
  // Handler boleh balas binary (unduh zip Pantawlink), bukan cuma JSON.
  res.end(out.body ? out.body : JSON.stringify(out.json));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;

    if (pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
    if (pathname === '/wordpress') { // route lama -> Sites
      res.writeHead(307, { Location: '/sites' });
      return res.end();
    }

    if (API[pathname]) {
      const body = (req.method === 'POST' || req.method === 'DELETE')
        ? await readBody(req) : {};
      const out = await API[pathname]({
        method: req.method, headers: req.headers,
        query: Object.fromEntries(url.searchParams), body, socket: req.socket,
      });
      return sendJson(res, out);
    }

    const file = PAGES[pathname];
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Tidak ditemukan');
    }

    // Gerbang halaman (API sudah menjaga dirinya sendiri di handlers).
    const state = await auth.authStateAsync(req);
    const isAuthPage = pathname === '/login' || pathname === '/setup' ||
      PUBLIC_ASSETS.has(pathname);
    if (!isAuthPage) {
      if (state.mode === 'setup') {
        res.writeHead(307, { Location: '/setup' });
        return res.end();
      }
      if (state.mode === 'closed') {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('GitLab Board belum dikonfigurasi. Nyalakan ALLOW_SETUP=1 ' +
          'untuk pairing authenticator sekali di /setup.');
      }
      if (state.mode === 'configured' && !auth.hasValidSession(req, state.secret)) {
        // Sesi habis: login dulu, lalu kembali ke halaman tujuan
        // (mis. /wa-forward?text=... dari tombol notifikasi).
        // login.html memvalidasi next hanya path internal.
        const next = encodeURIComponent(pathname + url.search);
        res.writeHead(307, { Location: '/login?next=' + next });
        return res.end();
      }
    }

    const type = TYPES[path.extname(file)] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache' };
    if (pathname === '/sw.js') headers['Service-Worker-Allowed'] = '/';
    res.writeHead(200, headers);
    return res.end(fs.readFileSync(path.join(PUBLIC, file)));
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: String((e && e.message) || e) }));
  }
});

server.listen(PORT, async () => {
  const state = await auth.authStateAsync();
  console.log(`gitlab-board v${core.APP_VERSION} jalan di :${PORT} ` +
    `(mock=${core.MOCK}, auth=${state.mode}` +
    `${state.source ? '/' + state.source : ''}, kv=${state.kv}, blob=${state.blob})`);
});
