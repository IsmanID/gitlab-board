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
  '/report': 'report.html',
  '/sites': 'sites.html',
  '/login': 'login.html',
  '/setup': 'setup.html',
  '/qr.js': 'qr.js',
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
    const isAuthPage = pathname === '/login' || pathname === '/setup' || pathname === '/qr.js';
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
        res.writeHead(307, { Location: '/login' });
        return res.end();
      }
    }

    const type = file.endsWith('.js')
      ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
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
