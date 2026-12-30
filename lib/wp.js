// lib/wp.js — monitoring WordPress Fase 1: registry situs + probe eksternal.
// Tanpa dependency, tanpa agent/plugin di situs target (itu Fase 2).
//
// Registry persisten (urutan): Blob private gitlab-board/wp.json
// (TERPISAH dari state auth gitlab-board/state.json, tidak disentuh),
// lalu KV key gb:wp_sites bila ada, lalu file data/wp.json (Docker/lokal).
// Di Vercel tanpa Blob/KV tidak ada penyimpanan persisten -> error jelas,
// bukan diam-diam in-memory yang hilang tiap instance.
//
// Probe per situs (budget total 8 detik, pool konkurensi 6):
//   GET homepage (redirect diikuti manual, maks 5) -> up/down, HTTP code,
//   latency, URL final, meta generator; GET /wp-json/ (fallback
//   ?rest_route=/) -> deteksi WordPress, versi (generator), WooCommerce
//   (namespace wc/*); sisa hari SSL dari sertifikat TLS koneksi HTTPS.
// SSRF guard: hanya http/https ke host publik. Hostname di-resolve dulu,
// SEMUA alamat hasil DNS wajib publik, lalu koneksi di-pin ke IP hasil
// validasi (lookup override) supaya DNS rebinding tidak bisa menukar IP
// di antara validasi dan koneksi. Redirect divalidasi ulang tiap hop.
// WP_PROBE_ALLOW_PRIVATE=1 hanya untuk harness test stub lokal —
// JANGAN pernah diset di produksi.
const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const zlib = require('zlib');
const kv = require('./kv');
const blob = require('./blob');

const WP_PATHNAME = process.env.BLOB_WP_PATHNAME || 'gitlab-board/wp.json';
const KV_WP_KEY = 'gb:wp_sites';
const PROBE_TIMEOUT_MS = 8000;
const PROBE_CONCURRENCY = 6;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_SITES = 300;
const STALE_MS = 10 * 60 * 1000; // cache hasil probe dianggap basi >10 menit
const USER_AGENT = 'gitlab-board-wp-monitor/0.7 (+probe eksternal Fase 1)';

function allowPrivate(opts) {
  if (opts && typeof opts.allowPrivate === 'boolean') return opts.allowPrivate;
  return process.env.WP_PROBE_ALLOW_PRIVATE === '1';
}

// ---------- normalisasi URL situs ----------
function normalizeSiteUrl(input) {
  let s = String(input || '').trim().replace(/^["'<]+|["'>]+$/g, '').trim();
  if (!s) throw new Error('URL kosong');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch (_) { throw new Error(`URL tidak valid: ${input}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Hanya http/https yang didukung');
  }
  if (u.username || u.password) throw new Error('URL dengan kredensial tidak diterima');
  const hostname = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) throw new Error('Hostname kosong');
  const pathname = u.pathname.replace(/\/+$/, '');
  const url = `${u.protocol}//${u.host}${pathname}`;
  return { url, hostname, pathname, protocol: u.protocol };
}

// Satu baris bulk -> satu entri. Toleransi skema, path, bullet, koma.
function parseBulk(text) {
  return String(text || '')
    .split(/[\r\n]+/)
    .flatMap(line => line.split(/[,;\t]+/))
    .map(s => s.trim().replace(/^[-*•]\s*/, '').trim())
    .filter(Boolean);
}

// ---------- SSRF guard ----------
function isPrivateIp(ip) {
  const fam = net.isIP(ip);
  if (fam === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;           // this-net, privat, loopback
    if (a === 169 && b === 254) return true;                     // link-local
    if (a === 172 && b >= 16 && b <= 31) return true;            // privat
    if (a === 192 && b === 168) return true;                     // privat
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF special / TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true;        // benchmarking
    if (a === 198 && b === 51 && c === 100) return true;         // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true;           // TEST-NET-3
    if (a >= 224) return true;                                   // multicast + reserved
    return false;
  }
  if (fam === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return true;
    if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7)); // v4-mapped
    const first = parseInt(s.split(':')[0] || '0', 16);
    if ((first & 0xffc0) === 0xfe80) return true;                // fe80::/10 link-local
    if ((first & 0xfe00) === 0xfc00) return true;                // fc00::/7 ULA
    if ((first & 0xff00) === 0xff00) return true;                // multicast
    if (s.startsWith('2001:db8:') || s === '2001:db8::') return true; // dokumentasi
    return false;
  }
  return true; // bukan IP valid = tolak
}

function assertPublicHostname(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') ||
      h.endsWith('.internal') || h.endsWith('.home.arpa') || h.endsWith('.lan') ||
      h.endsWith('.intranet') || h.endsWith('.corp')) {
    throw new Error(`Host tidak publik ditolak: ${hostname}`);
  }
  if (!net.isIP(h) && !h.includes('.')) {
    throw new Error(`Hostname tanpa domain ditolak: ${hostname}`);
  }
}

// Resolve + validasi; balikin {ip, family} untuk pinning koneksi.
async function resolvePublic(hostname, opts) {
  const priv = allowPrivate(opts);
  if (!priv) assertPublicHostname(hostname);
  const fam = net.isIP(hostname);
  if (fam) {
    if (!priv && isPrivateIp(hostname)) {
      throw new Error(`IP privat/reserved ditolak: ${hostname}`);
    }
    return { ip: hostname, family: fam };
  }
  const addrs = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  if (!addrs.length) throw new Error(`DNS tidak menemukan ${hostname}`);
  if (!priv) {
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        throw new Error(`DNS ${hostname} mengarah ke IP privat ${a.address}, ditolak`);
      }
    }
  }
  return { ip: addrs[0].address, family: addrs[0].family };
}

// ---------- HTTP(S) mentah dengan pinning + cap body + cert ----------
function rawRequest(url, pinned, timeoutMs, insecure) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const req = lib.request({
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/json,*/*;q=0.8',
        'Accept-Encoding': 'identity',
      },
      lookup: (host, o, cb) => cb(null, pinned.ip, pinned.family),
      servername: isHttps && !net.isIP(url.hostname.replace(/^\[|\]$/g, ''))
        ? url.hostname.replace(/^\[|\]$/g, '') : undefined,
      rejectUnauthorized: !insecure,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        let body = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc.includes('gzip')) body = zlib.gunzipSync(body);
          else if (enc.includes('deflate')) body = zlib.inflateSync(body);
          else if (enc.includes('br')) body = zlib.brotliDecompressSync(body);
        } catch (_) { /* body terpotong/korup: pakai apa adanya */ }
        let cert = null;
        if (isHttps && res.socket && res.socket.getPeerCertificate) {
          const c = res.socket.getPeerCertificate();
          if (c && c.valid_to) {
            cert = {
              valid_to: c.valid_to,
              authorized: !!res.socket.authorized,
              auth_error: res.socket.authorizationError
                ? String(res.socket.authorizationError) : null,
            };
          }
        }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: body.toString('utf8'),
          cert,
        });
      };
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size <= MAX_BODY_BYTES) chunks.push(chunk);
        if (size > MAX_BODY_BYTES) { res.destroy(); finish(); }
      });
      res.on('end', finish);
      res.on('error', finish);
    });
    req.on('timeout', () => {
      const e = new Error('Timeout');
      e.code = 'WP_TIMEOUT';
      req.destroy(e);
    });
    req.on('error', reject);
    req.end();
  });
}

const CERT_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO|ERR_TLS|HOSTNAME/i;

// GET mengikuti redirect manual; tiap hop divalidasi SSRF lagi.
// Sertifikat bermasalah: ulangi sekali tanpa verifikasi supaya situs
// tetap ter-probe dan sisa hari SSL tetap terbaca (ssl_valid=false).
async function fetchFollow(startUrl, deadline, opts) {
  let current = new URL(startUrl);
  let cert = null;
  let insecure = false;
  for (let hop = 0; hop <= 5; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new Error(`Redirect ke skema tidak didukung: ${current.protocol}`);
    }
    const hostname = current.hostname.replace(/^\[|\]$/g, '');
    const pinned = await resolvePublic(hostname, opts);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const e = new Error('Timeout'); e.code = 'WP_TIMEOUT'; throw e;
    }
    let res;
    try {
      res = await rawRequest(current, pinned, remaining, insecure);
    } catch (e) {
      if (!insecure && current.protocol === 'https:' &&
          CERT_ERROR.test(String(e.code || e.message))) {
        insecure = true;
        res = await rawRequest(current, pinned,
          Math.max(1, deadline - Date.now()), true);
      } else throw e;
    }
    if (res.cert) cert = { ...res.cert, authorized: res.cert.authorized && !insecure };
    const loc = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.status) && loc) {
      if (hop === 5) throw new Error('Redirect terlalu banyak');
      current = new URL(loc, current);
      continue;
    }
    return { ...res, final_url: current.toString(), cert };
  }
  throw new Error('Redirect terlalu banyak');
}

// ---------- parsing deteksi ----------
function versionFromGeneratorMeta(html) {
  const patterns = [
    /<meta[^>]+name=["']generator["'][^>]+content=["']WordPress\s*([\d.]+)?/i,
    /<meta[^>]+content=["']WordPress\s*([\d.]+)?["'][^>]+name=["']generator["']/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return { isWordpress: true, version: m[1] || null };
  }
  return { isWordpress: false, version: null };
}

function parseWpJson(text) {
  let data;
  try { data = JSON.parse(text); } catch (_) { return null; }
  if (!data || typeof data !== 'object') return null;
  const namespaces = Array.isArray(data.namespaces) ? data.namespaces : [];
  const generator = typeof data.generator === 'string' ? data.generator : '';
  const isWordpress = namespaces.includes('wp/v2') || /wordpress\.org/i.test(generator);
  if (!isWordpress) return null;
  const vm = generator.match(/[?&]v=([\d.]+)/);
  return {
    isWordpress: true,
    version: vm ? vm[1] : null,
    woocommerce: namespaces.some(ns => String(ns).startsWith('wc/')),
    namespaces,
  };
}

function sslDaysLeft(validTo, now = Date.now()) {
  const t = new Date(validTo).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.floor((t - now) / 86400e3);
}

// ---------- probe satu situs ----------
async function probeSite(site, opts = {}) {
  const started = Date.now();
  const deadline = started + PROBE_TIMEOUT_MS;
  const out = {
    checked_at: new Date().toISOString(),
    up: false,
    http_status: null,
    latency_ms: null,
    final_url: null,
    is_wordpress: false,
    wp_version: null,
    woocommerce: false,
    ssl_days_left: null,
    ssl_expires_at: null,
    ssl_valid: null,
    error: null,
  };
  let home = null;
  let homeError = null;
  try {
    const t0 = Date.now();
    home = await fetchFollow(site.url, deadline, opts);
    out.latency_ms = Date.now() - t0;
    out.http_status = home.status;
    out.final_url = home.final_url;
    out.up = home.status < 500;
    const meta = versionFromGeneratorMeta(home.body || '');
    if (meta.isWordpress) {
      out.is_wordpress = true;
      out.wp_version = meta.version;
    }
  } catch (e) {
    homeError = e;
    out.error = shortError(e);
  }

  // wp-json: basis dari origin URL final (kalau homepage berhasil) +
  // path terdaftar (WP bisa di subfolder), selain itu dari URL terdaftar.
  try {
    const registered = new URL(site.url);
    const basePath = registered.pathname.replace(/\/+$/, '');
    const origin = home ? new URL(home.final_url).origin : registered.origin;
    let wp = null;
    let res = await fetchFollow(`${origin}${basePath}/wp-json/`, deadline, opts)
      .catch(() => null);
    if (res) {
      if (res.cert && (!home || !home.cert)) home = { ...(home || {}), cert: res.cert };
      wp = parseWpJson(res.body || '');
      if (!wp && res.status === 404) {
        // Permalink polos: REST index lewat ?rest_route=/
        res = await fetchFollow(`${origin}${basePath}/?rest_route=/`, deadline, opts)
          .catch(() => null);
        if (res) wp = parseWpJson(res.body || '');
      }
    }
    if (wp) {
      out.is_wordpress = true;
      if (wp.version) out.wp_version = wp.version;
      out.woocommerce = wp.woocommerce;
      if (!home) { // homepage gagal tapi REST hidup: situs dianggap up
        out.up = true;
        out.http_status = res ? res.status : null;
        out.final_url = res ? res.final_url : site.url;
        out.error = null;
      }
    }
  } catch (_) { /* deteksi WP gagal != situs down; hasil homepage tetap dipakai */ }

  const cert = home && home.cert;
  if (cert && cert.valid_to) {
    out.ssl_expires_at = new Date(cert.valid_to).toISOString();
    out.ssl_days_left = sslDaysLeft(cert.valid_to);
    out.ssl_valid = cert.authorized;
  }
  if (!out.up && !out.error && out.http_status) {
    out.error = `HTTP ${out.http_status}`;
  }
  if (homeError && !out.up && !out.error) out.error = shortError(homeError);
  return out;
}

function shortError(e) {
  const code = e && e.code;
  if (code === 'WP_TIMEOUT') return 'Timeout (8 detik)';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'DNS tidak ditemukan';
  if (code === 'ECONNREFUSED') return 'Koneksi ditolak';
  if (code === 'ECONNRESET') return 'Koneksi terputus';
  const msg = String((e && e.message) || e || 'Gagal probe');
  return msg.slice(0, 160);
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  }));
  return out;
}

async function probeMany(sites, opts = {}) {
  return pool(sites, PROBE_CONCURRENCY, site => probeSite(site, opts));
}

// ---------- registry persisten ----------
function dataDir() {
  return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}
function wpFile() { return path.join(dataDir(), 'wp.json'); }
function oidcOf(req) {
  return (req && req.headers && req.headers['x-vercel-oidc-token']) || undefined;
}

function storageMode(req) {
  if (blob.available(oidcOf(req))) return 'blob';
  if (kv.available()) return 'kv';
  if (!process.env.VERCEL) return 'file';
  return null;
}

function emptyRegistry() { return { sites: [] }; }
function sanitizeRegistry(data) {
  if (!data || !Array.isArray(data.sites)) return emptyRegistry();
  return {
    sites: data.sites.filter(s => s && s.id && s.url).map(s => ({
      id: String(s.id),
      name: String(s.name || s.url),
      url: String(s.url),
      created_at: s.created_at || null,
      last: s.last && typeof s.last === 'object' ? s.last : null,
    })),
  };
}

async function loadRegistry(req) {
  const mode = storageMode(req);
  if (mode === 'blob') {
    return sanitizeRegistry(await blob.readJson(WP_PATHNAME, oidcOf(req)));
  }
  if (mode === 'kv') {
    const raw = await kv.get(KV_WP_KEY);
    return sanitizeRegistry(raw ? JSON.parse(raw) : null);
  }
  if (mode === 'file') {
    try {
      return sanitizeRegistry(JSON.parse(fs.readFileSync(wpFile(), 'utf8')));
    } catch (_) { return emptyRegistry(); }
  }
  const e = new Error('Penyimpanan registry WordPress tidak tersedia: ' +
    'connect Blob store private atau KV store ke project Vercel.');
  e.code = 'WP_STORAGE_UNAVAILABLE';
  throw e;
}

async function saveRegistry(req, registry) {
  const mode = storageMode(req);
  const data = sanitizeRegistry(registry);
  if (mode === 'blob') { await blob.writeJson(WP_PATHNAME, data, oidcOf(req)); return mode; }
  if (mode === 'kv') { await kv.set(KV_WP_KEY, JSON.stringify(data)); return mode; }
  if (mode === 'file') {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(wpFile(), JSON.stringify(data, null, 2), { mode: 0o600 });
    return mode;
  }
  const e = new Error('Penyimpanan registry WordPress tidak tersedia.');
  e.code = 'WP_STORAGE_UNAVAILABLE';
  throw e;
}

function newSite(name, url) {
  const norm = normalizeSiteUrl(url);
  return {
    id: crypto.randomUUID(),
    name: String(name || '').trim().slice(0, 120) || norm.hostname,
    url: norm.url,
    created_at: new Date().toISOString(),
    last: null,
  };
}

function summary(sites) {
  return {
    total: sites.length,
    wordpress: sites.filter(s => s.last && s.last.is_wordpress).length,
    non_wordpress: sites.filter(s => s.last && !s.last.is_wordpress).length,
    down: sites.filter(s => s.last && !s.last.up).length,
    ssl_critical: sites.filter(s =>
      s.last && s.last.ssl_days_left !== null && s.last.ssl_days_left < 30).length,
    ssl_danger: sites.filter(s =>
      s.last && s.last.ssl_days_left !== null && s.last.ssl_days_left < 7).length,
    unchecked: sites.filter(s => !s.last).length,
  };
}

module.exports = {
  WP_PATHNAME, STALE_MS, MAX_SITES,
  normalizeSiteUrl, parseBulk, isPrivateIp, assertPublicHostname,
  versionFromGeneratorMeta, parseWpJson, sslDaysLeft,
  probeSite, probeMany, storageMode, loadRegistry, saveRegistry,
  newSite, summary,
};
