// lib/wp.js — monitoring Sites: registry situs + probe eksternal.
// (Nama file/pathname blob tetap wp.* demi data registry yang sudah ada.)
// Tanpa dependency, tanpa agent/plugin di situs target (itu Fase 2).
//
// Fase 2 (v0.9): situs bisa dinonaktifkan (disabled: tidak diprobe,
// keluar dari KPI/breakdown), punya grup manual, dan pairing agent
// Pantawlink (plugin WP): board menyimpan HANYA hash SHA-256 kode
// koneksi — hash itu sekaligus kunci HMAC dua sisi (plugin menyimpan
// hash yang sama), jadi kode asli tidak tersimpan di mana pun.
// Agent gagal dihubungi TIDAK membuat situs down; up/down tetap murni
// dari probe eksternal.
//
// Registry persisten (urutan): Blob private gitlab-board/wp.json
// (TERPISAH dari state auth gitlab-board/state.json, tidak disentuh),
// lalu KV key gb:wp_sites bila ada, lalu file data/wp.json (Docker/lokal).
// Di Vercel tanpa Blob/KV tidak ada penyimpanan persisten -> error jelas,
// bukan diam-diam in-memory yang hilang tiap instance.
//
// Probe per situs (alpha.19: situs lambat tapi sehat TIDAK divonis
// down — drmwear.id TTFB ~5,3 dtk dan rally-base ~8 dtk terbukti
// kena timeout budget lama 6 dtk cron / 8 dtk manual):
//   GET homepage (redirect diikuti manual, maks 5) -> up/down DARI
//   KETERJANGKAUAN HOMEPAGE (HTTP <500 = up), HTTP code, latency, URL
//   final, header server/x-powered-by, deteksi tech stack dari
//   header+HTML. Homepage dapat budget SENDIRI (manual 10 dtk,
//   cron 8 dtk); timeout/koneksi-reset di-retry SEKALI dengan budget
//   lebih lama (20/15 dtk) di dalam budget total bulk (50/45 dtk)
//   supaya 61 situs tetap jauh di bawah batas function 60 dtk.
//   GET /wp-json/ (fallback ?rest_route=/) budget terpisah 5 dtk ->
//   deteksi
//   WordPress, versi (generator), plugin yang terekspos dari namespace
//   REST + aset /wp-content/plugins/<slug>/ di homepage; sisa hari SSL
//   dari sertifikat TLS koneksi HTTPS. Kegagalan deteksi WP/tech stack
//   TIDAK PERNAH membuat situs sehat jadi down.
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
const PROBE_TIMEOUT_MS = 10000; // budget homepage percobaan pertama (manual)
const PROBE_RETRY_TIMEOUT_MS = 20000; // retry sekali khusus timeout/reset
const PROBE_BUDGET_MS = 50000; // budget total satu bulk check manual
const WP_JSON_TIMEOUT_MS = 5000; // deteksi WP: budget sendiri, bukan penentu up/down
const PROBE_CONCURRENCY = 20;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_SITES = 300;
const STALE_MS = 10 * 60 * 1000; // cache hasil probe dianggap basi >10 menit
const USER_AGENT = 'gitlab-board-sites-monitor/0.9 (+probe eksternal + Pantawlink)';
// Naikkan tiap logika probe berubah: cache hasil probe versi lama
// dianggap basi dan halaman otomatis probe ulang saat dibuka.
const PROBE_VERSION = 3; // alpha.19: timeout+retry, cache lama wajib cek ulang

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
// dns.lookup tidak punya timeout sendiri — balapan dengan deadline
// supaya DNS yang menggantung tidak melewati budget probe.
async function resolvePublic(hostname, opts, deadline) {
  if (!deadline) return resolvePublicInner(hostname, opts);
  const remaining = deadline - Date.now();
  if (remaining <= 0) { const e = new Error('Timeout'); e.code = 'WP_TIMEOUT'; throw e; }
  let timer;
  try {
    return await Promise.race([
      resolvePublicInner(hostname, opts),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error('Timeout'); e.code = 'WP_TIMEOUT'; reject(e);
        }, remaining);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function resolvePublicInner(hostname, opts) {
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
function rawRequest(url, pinned, deadline, insecure, extraHeaders) {
  return new Promise((resolve, reject) => {
    // Deadline TOTAL: timer keras menghancurkan request tepat di
    // deadline walau body menetes pelan (socket timeout Node hanya
    // menghitung idle, jadi body trickle bisa melewati budget).
    const remaining = Math.max(1, deadline - Date.now());
    let settled = false;
    const hardTimer = setTimeout(() => {
      const e = new Error('Timeout'); e.code = 'WP_TIMEOUT';
      req.destroy(e);
    }, remaining);
    const settle = fn => v => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      fn(v);
    };
    const ok = settle(resolve);
    const fail = settle(reject);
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
        ...(extraHeaders || {}),
      },
      // Node >=20 (autoSelectFamily/happy-eyeballs) memanggil lookup
      // dengan {all:true} dan mengharapkan ARRAY [{address,family}].
      // Callback format tunggal di situ bikin Node membaca address
      // undefined -> "Invalid IP address: undefined" untuk SEMUA situs
      // (akar bug down-semua v0.7). Pinning tetap dipertahankan.
      lookup: (host, o, cb) => {
        if (o && o.all) cb(null, [{ address: pinned.ip, family: pinned.family }]);
        else cb(null, pinned.ip, pinned.family);
      },
      servername: isHttps && !net.isIP(url.hostname.replace(/^\[|\]$/g, ''))
        ? url.hostname.replace(/^\[|\]$/g, '') : undefined,
      rejectUnauthorized: !insecure,
      timeout: remaining,
    }, (res) => {
      const chunks = [];
      let size = 0;
      let done = false;
      // Tangkap sertifikat SEKARANG (socket masih hidup): setelah body
      // selesai socket bisa sudah tertutup dan getPeerCertificate()
      // balikin objek kosong -> sisa hari SSL hilang.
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
        ok({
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
    req.on('error', fail);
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
    const pinned = await resolvePublic(hostname, opts, deadline);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const e = new Error('Timeout'); e.code = 'WP_TIMEOUT'; throw e;
    }
    let res;
    try {
      res = await rawRequest(current, pinned, deadline, insecure, opts && opts.headers);
    } catch (e) {
      if (!insecure && current.protocol === 'https:' &&
          CERT_ERROR.test(String(e.code || e.message))) {
        insecure = true;
        res = await rawRequest(current, pinned, deadline, true,
          opts && opts.headers);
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
    plugins: detectPlugins(namespaces, ''),
  };
}

function sslDaysLeft(validTo, now = Date.now()) {
  const t = new Date(validTo).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.floor((t - now) / 86400e3);
}

// ---------- deteksi tech stack dari sinyal eksternal ----------
// Hanya dari yang benar-benar terekspos: header, cookie, meta generator,
// path aset khas di HTML. confidence: 'pasti' (sinyal khas tak ambigu)
// atau 'dugaan' (sinyal lemah, ditandai di UI). Tidak mengarang.
const PLUGIN_NAMES = {
  'woocommerce': 'WooCommerce', 'elementor': 'Elementor',
  'elementor-pro': 'Elementor Pro', 'contact-form-7': 'Contact Form 7',
  'wordpress-seo': 'Yoast SEO', 'seo-by-rank-math': 'Rank Math SEO',
  'jetpack': 'Jetpack', 'wordfence': 'Wordfence',
  'wpforms-lite': 'WPForms', 'gravityforms': 'Gravity Forms',
  'advanced-custom-fields': 'ACF', 'advanced-custom-fields-pro': 'ACF Pro',
  'akismet': 'Akismet', 'really-simple-ssl': 'Really Simple SSL',
  'updraftplus': 'UpdraftPlus', 'litespeed-cache': 'LiteSpeed Cache',
  'wp-rocket': 'WP Rocket', 'revslider': 'Slider Revolution',
  'js_composer': 'WPBakery', 'divi-builder': 'Divi Builder',
  'mailchimp-for-wp': 'MC4WP', 'google-site-kit': 'Site Kit by Google',
  'really-simple-captcha': 'Really Simple CAPTCHA',
  'duplicator': 'Duplicator', 'all-in-one-wp-migration': 'All-in-One WP Migration',
  'cookie-law-info': 'CookieYes', 'complianz-gdpr': 'Complianz',
  'fluentform': 'Fluent Forms', 'ninja-forms': 'Ninja Forms',
  'the-events-calendar': 'The Events Calendar', 'buddypress': 'BuddyPress',
  'bbpress': 'bbPress', 'learnpress': 'LearnPress', 'tutor': 'Tutor LMS',
  'wp-fastest-cache': 'WP Fastest Cache', 'autoptimize': 'Autoptimize',
  'redirection': 'Redirection', 'broken-link-checker': 'Broken Link Checker',
};
// Namespace REST -> plugin. Namespace core WP (wp/v2, oembed, dst) dilewati.
const NAMESPACE_PLUGINS = [
  [/^wc(\/|$)/, 'woocommerce'], [/^wc-admin(\/|$)/, 'woocommerce'],
  [/^wc-analytics(\/|$)/, 'woocommerce'], [/^wc-store(\/|$)/, 'woocommerce'],
  [/^yoast(\/|$)/, 'wordpress-seo'], [/^rankmath(\/|$)/, 'seo-by-rank-math'],
  [/^elementor(\/|$)/, 'elementor'],
  [/^contact-form-7(\/|$)/, 'contact-form-7'],
  [/^jetpack(\/|$)/, 'jetpack'], [/^wordfence(\/|$)/, 'wordfence'],
  [/^wpforms(\/|$)/, 'wpforms-lite'], [/^gf(\/|$)/, 'gravityforms'],
  [/^acf(\/|$)/, 'advanced-custom-fields'],
  [/^google-site-kit(\/|$)/, 'google-site-kit'],
  [/^mailchimp(\/|$)/, 'mailchimp-for-wp'],
  [/^fluentform(\/|$)/, 'fluentform'], [/^ninja-forms(\/|$)/, 'ninja-forms'],
  [/^tribe(\/|$)/, 'the-events-calendar'],
  [/^buddypress(\/|$)/, 'buddypress'], [/^bbpress(\/|$)/, 'bbpress'],
  [/^litespeed(\/|$)/, 'litespeed-cache'],
  [/^redirection(\/|$)/, 'redirection'],
];
const CORE_NAMESPACES = /^(wp\/v2|oembed\/1\.0|wp-site-health\/v1|wp-block-editor\/v1|wp-abilities\/v1)$/;

function prettySlug(slug) {
  return PLUGIN_NAMES[slug] ||
    slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

// Plugin dari namespace wp-json + aset /wp-content/plugins/<slug>/.
// Ini daftar SEBAGIAN (yang terekspos dari luar); daftar lengkap
// menunggu agent Fase 2.
function detectPlugins(namespaces, html) {
  const found = new Map();
  for (const ns of namespaces || []) {
    const n = String(ns);
    if (CORE_NAMESPACES.test(n)) continue;
    const hit = NAMESPACE_PLUGINS.find(([re]) => re.test(n));
    if (hit && !found.has(hit[1])) {
      found.set(hit[1], { slug: hit[1], name: prettySlug(hit[1]), source: 'wp-json' });
    }
  }
  const re = /\/wp-content\/plugins\/([a-z0-9][a-z0-9_-]*)\//gi;
  let m;
  while ((m = re.exec(html || '')) !== null) {
    const slug = m[1].toLowerCase();
    if (!found.has(slug)) {
      found.set(slug, { slug, name: prettySlug(slug), source: 'aset' });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function headerVal(headers, name) {
  const v = headers && headers[name];
  return Array.isArray(v) ? v.join(', ') : (v ? String(v) : null);
}

// headers: objek header lowercase Node; html: body homepage (tercap).
// Balikin {stack:[{name,confidence}], server, powered_by}
function detectTech(headers, html) {
  const h = headers || {};
  const body = html || '';
  const server = headerVal(h, 'server');
  const poweredBy = headerVal(h, 'x-powered-by');
  const cookie = headerVal(h, 'set-cookie') || '';
  const gen = (body.match(/<meta[^>]+name=["']generator["'][^>]+content=["']([^"']+)/i) ||
    body.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']generator["']/i) ||
    [])[1] || '';
  const stack = [];
  const add = (name, confidence = 'pasti') => {
    if (!stack.some(s => s.name === name)) stack.push({ name, confidence });
  };

  // CMS / framework — urutan dari sinyal paling khas.
  if (/^WordPress/i.test(gen) || /\/wp-(content|includes)\//.test(body)) add('WordPress');
  if (/cdn\.shopify\.com|Shopify\.theme|x-shopify/i.test(body) ||
      headerVal(h, 'x-shopify-stage') || /shopify/i.test(poweredBy || '')) add('Shopify');
  if (/\/_next\/static\/|__NEXT_DATA__/.test(body) ||
      /next\.js/i.test(poweredBy || '')) add('Next.js');
  if (/\/_nuxt\/|__NUXT__|data-n-head/.test(body)) add('Nuxt');
  if (/__sveltekit|\/_app\/immutable\//.test(body)) add('SvelteKit');
  if (/^Astro/i.test(gen) || /data-astro-/.test(body)) add('Astro');
  if (/^Ghost/i.test(gen) || /content=["']Ghost/i.test(body)) add('Ghost');
  if (/^Drupal/i.test(gen) || headerVal(h, 'x-drupal-cache') ||
      /\/sites\/default\/files\//.test(body)) add('Drupal');
  if (/^Joomla/i.test(gen) || /\/media\/jui\/|\/media\/system\/js\//.test(body)) add('Joomla');
  if (/static\.wixstatic\.com|X-Wix/i.test(body) || headerVal(h, 'x-wix-request-id')) add('Wix');
  if (/squarespace/i.test(gen) || /static1\.squarespace\.com/.test(body)) add('Squarespace');
  if (/^Hugo/i.test(gen)) add('Hugo');
  if (/^Jekyll/i.test(gen)) add('Jekyll');
  if (/^Gatsby/i.test(gen) || /\/page-data\/|___gatsby/.test(body)) add('Gatsby');
  if (/ng-version=/.test(body)) add('Angular');
  if (/livewire(\.js|:)|\bwire:(id|model|click)/.test(body)) add('Laravel Livewire');
  else if (/laravel_session=/.test(cookie)) add('Laravel');
  else if (/name=["']csrf-token["']/.test(body) && /PHP/.test(poweredBy || '')) {
    add('Laravel', 'dugaan');
  }
  if (/express/i.test(poweredBy || '')) add('Express');
  if (/ASP\.NET/i.test(poweredBy || '') || headerVal(h, 'x-aspnet-version')) add('ASP.NET');
  if (/^PHP/i.test(poweredBy || '') && !stack.some(s => s.name.startsWith('Laravel'))) {
    add('PHP');
  }
  // Platform/CDN di depan situs (info tambahan, bukan CMS).
  if (headerVal(h, 'x-vercel-id') || /vercel/i.test(server || '')) add('Vercel');
  if (headerVal(h, 'x-nf-request-id') || /netlify/i.test(server || '')) add('Netlify');
  if (headerVal(h, 'cf-ray') || /cloudflare/i.test(server || '')) add('Cloudflare');
  if (/litespeed/i.test(server || '')) add('LiteSpeed');
  return { stack, server, powered_by: poweredBy };
}

// ---------- probe satu situs ----------
// opts.timeoutMs: budget HOMEPAGE satu percobaan (manual 10 dtk,
// cron 8 dtk). opts.wpJsonTimeoutMs: budget deteksi WP terpisah
// sesudah homepage — wp-json lambat tidak pernah mengubah up/down.
// opts.deadlineAt: batas absolut budget bulk (probeMany) yang
// memotong kedua budget di atas. opts.skipWpJson: hanya homepage
// (up/down + SSL) — deteksi WP/plugin tidak diperbarui, jadi
// pemanggil wajib menggabungkan hasil ini ke `last` lama, bukan
// menimpanya.
async function probeSite(site, opts = {}) {
  const started = Date.now();
  const cap = opts.deadlineAt || Infinity;
  const deadline = Math.min(started + (opts.timeoutMs || PROBE_TIMEOUT_MS), cap);
  const out = {
    checked_at: new Date().toISOString(),
    probe_version: PROBE_VERSION,
    up: false,
    http_status: null,
    latency_ms: null,
    final_url: null,
    is_wordpress: false,
    wp_version: null,
    woocommerce: false,
    stack: [],
    server: null,
    powered_by: null,
    plugins: [],
    ssl_days_left: null,
    ssl_expires_at: null,
    ssl_valid: null,
    error: null,
    attempts: 1,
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
    const tech = detectTech(home.headers, home.body || '');
    out.stack = tech.stack;
    out.server = tech.server;
    out.powered_by = tech.powered_by;
    out.plugins = detectPlugins([], home.body || '');
  } catch (e) {
    homeError = e;
    out.error = shortError(e);
  }

  // wp-json: basis dari origin URL final (kalau homepage berhasil) +
  // path terdaftar (WP bisa di subfolder), selain itu dari URL terdaftar.
  if (!opts.skipWpJson) try {
    // Budget wp-json mulai dari sekarang, bukan sisa budget homepage:
    // homepage lambat yang akhirnya menjawab tidak boleh membuat
    // deteksi WP langsung timeout, dan sebaliknya wp-json yang
    // menggantung tidak menahan vonis up/down.
    const wpBudget = opts.wpJsonTimeoutMs || WP_JSON_TIMEOUT_MS;
    const wpDeadline = Math.min(Date.now() + wpBudget, cap);
    if (wpDeadline - Date.now() < Math.min(1000, wpBudget / 2)) {
      throw new Error('budget habis');
    }
    const registered = new URL(site.url);
    const basePath = registered.pathname.replace(/\/+$/, '');
    const origin = home ? new URL(home.final_url).origin : registered.origin;
    let wp = null;
    let res = await fetchFollow(`${origin}${basePath}/wp-json/`, wpDeadline, opts)
      .catch(() => null);
    if (res) {
      if (res.cert && (!home || !home.cert)) home = { ...(home || {}), cert: res.cert };
      wp = parseWpJson(res.body || '');
      if (!wp && res.status === 404) {
        // Permalink polos: REST index lewat ?rest_route=/
        res = await fetchFollow(`${origin}${basePath}/?rest_route=/`, wpDeadline, opts)
          .catch(() => null);
        if (res) wp = parseWpJson(res.body || '');
      }
    }
    if (wp) {
      out.is_wordpress = true;
      if (wp.version) out.wp_version = wp.version;
      out.woocommerce = wp.woocommerce;
      // Gabung plugin dari namespace + aset homepage (dedupe per slug).
      const bySlug = new Map(out.plugins.map(pl => [pl.slug, pl]));
      for (const pl of wp.plugins) if (!bySlug.has(pl.slug)) bySlug.set(pl.slug, pl);
      out.plugins = [...bySlug.values()]
        .sort((a, b) => a.name.localeCompare(b.name));
      if (!out.stack.some(t => t.name === 'WordPress')) {
        out.stack.unshift({ name: 'WordPress', confidence: 'pasti' });
      }
      if (wp.woocommerce && !out.stack.some(t => t.name === 'WooCommerce')) {
        const i = out.stack.findIndex(t => t.name === 'WordPress');
        out.stack.splice(i + 1, 0, { name: 'WooCommerce', confidence: 'pasti' });
      }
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
  if (code === 'WP_TIMEOUT') return 'Timeout';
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

// Bulk check dua fase di dalam budget total (opts.budgetMs, manual
// 50 dtk / cron 45 dtk — di bawah batas function 60 dtk):
//   fase 1: semua situs, budget homepage opts.timeoutMs;
//   fase 2: HANYA yang timeout/koneksi-reset di-retry sekali dengan
//     budget lebih lama (opts.retryTimeoutMs), dipotong sisa budget
//     bulk. DNS gagal / koneksi ditolak / HTTP 5xx tidak di-retry:
//     itu kegagalan nyata yang cepat, retry cuma membuang budget.
// Situs lambat tapi sehat (TTFB 5–9 dtk) jadi up di fase 2 dengan
// attempts=2 + latency aslinya; yang tetap diam sesudah retry
// error-nya jujur menyebut 2x coba. Bila sisa budget bulk <8 dtk
// retry dilewati (hasil fase 1 dipertahankan) supaya function
// tidak mati di tengah dan hasil bulk tetap tersimpan.
const RETRYABLE_ERROR = /^(Timeout|Koneksi terputus)$/;
async function probeMany(sites, opts = {}) {
  const started = Date.now();
  const budgetMs = opts.budgetMs || PROBE_BUDGET_MS;
  const deadlineAt = started + budgetMs;
  const concurrency = opts.concurrency || PROBE_CONCURRENCY;
  const results = await pool(sites, concurrency,
    site => probeSite(site, { ...opts, deadlineAt }));

  const retryIdx = results
    .map((r, i) => (!r.up && RETRYABLE_ERROR.test(r.error || '') ? i : -1))
    .filter(i => i >= 0);
  const remaining = deadlineAt - Date.now();
  if (retryIdx.length && remaining >= 8000) {
    const retryTimeoutMs = Math.min(
      opts.retryTimeoutMs || PROBE_RETRY_TIMEOUT_MS, remaining);
    const retried = await pool(retryIdx, concurrency, i =>
      probeSite(sites[i], { ...opts, timeoutMs: retryTimeoutMs, deadlineAt }));
    retryIdx.forEach((siteIdx, k) => {
      const r = retried[k];
      r.attempts = 2;
      if (!r.up && r.error === 'Timeout') {
        r.error = `Timeout (dicoba 2x, terakhir >${Math.round(retryTimeoutMs / 1000)} dtk tidak merespons)`;
      }
      results[siteIdx] = r;
    });
  }
  return results;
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
function sanitizeAgent(agent) {
  if (!agent || typeof agent !== 'object' || !agent.token_hash) return null;
  const str = v => (v ? String(v).slice(0, 200) : null);
  return {
    // Hash SHA-256 kode koneksi = kunci HMAC. Kode asli tidak disimpan.
    token_hash: String(agent.token_hash).slice(0, 128),
    hint: str(agent.hint),
    created_at: agent.created_at || null,
    rotated_at: agent.rotated_at || null,
    last_seen_at: agent.last_seen_at || null,
    last_error: str(agent.last_error),
    last_error_at: agent.last_error_at || null,
    status: agent.status && typeof agent.status === 'object' ? agent.status : null,
  };
}

function sanitizeRegistry(data) {
  if (!data || !Array.isArray(data.sites)) return emptyRegistry();
  return {
    sites: data.sites.filter(s => s && s.id && s.url).map(s => ({
      id: String(s.id),
      name: String(s.name || s.url),
      url: String(s.url),
      created_at: s.created_at || null,
      disabled: !!s.disabled,
      group: String(s.group || '').slice(0, 80),
      agent: sanitizeAgent(s.agent),
      last: s.last && typeof s.last === 'object' ? s.last : null,
      history: Array.isArray(s.history)
        ? s.history.filter(x => x && x.checked_at).slice(-20) : [],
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
  const e = new Error('Penyimpanan registry Sites tidak tersedia: ' +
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
  const e = new Error('Penyimpanan registry Sites tidak tersedia.');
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
    disabled: false,
    group: '',
    agent: null,
    last: null,
    history: [],
  };
}

// Stack utama buat breakdown: entri stack pertama yang bukan platform
// di depan situs (CDN/hosting). Situs belum dicek/tidak terdeteksi ->
// "Tidak terdeteksi".
const PLATFORM_STACKS = new Set(['Vercel', 'Netlify', 'Cloudflare', 'LiteSpeed']);
function primaryStack(site) {
  const stack = site && site.last && Array.isArray(site.last.stack)
    ? site.last.stack : [];
  const main = stack.find(t => t && t.name && !PLATFORM_STACKS.has(t.name));
  return main ? main.name : 'Tidak terdeteksi';
}

function breakdown(activeChecked, keyOf) {
  const byKey = new Map();
  for (const site of activeChecked) {
    const key = keyOf(site);
    if (!byKey.has(key)) byKey.set(key, { name: key, up: 0, total: 0 });
    const row = byKey.get(key);
    row.total++;
    if (site.last.up) row.up++;
  }
  return [...byKey.values()]
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

// KPI + breakdown: situs nonaktif TIDAK dihitung di mana pun kecuali
// hitungan `disabled`/`total_all`. Denominator up/total = situs aktif
// yang sudah pernah dicek (belum dicek tidak diklaim down).
function summary(sites) {
  const active = sites.filter(s => !s.disabled);
  const checked = active.filter(s => s.last);
  return {
    total: active.length,
    total_all: sites.length,
    disabled: sites.length - active.length,
    checked: checked.length,
    unchecked: active.length - checked.length,
    up: checked.filter(s => s.last.up).length,
    down: checked.filter(s => !s.last.up).length,
    // Up tapi load time homepage >3 dtk (alpha.19): tetap up,
    // cuma ditandai lambat di KPI + kartu.
    slow: checked.filter(s => s.last.up &&
      s.last.latency_ms != null && s.last.latency_ms > 3000).length,
    wordpress: checked.filter(s => s.last.is_wordpress).length,
    non_wordpress: checked.filter(s => !s.last.is_wordpress).length,
    ssl_critical: checked.filter(s =>
      s.last.ssl_days_left !== null && s.last.ssl_days_left < 30).length,
    ssl_danger: checked.filter(s =>
      s.last.ssl_days_left !== null && s.last.ssl_days_left < 7).length,
    breakdown_stack: breakdown(checked, primaryStack),
    breakdown_group: breakdown(checked,
      s => (s.group && s.group.trim()) || 'Tanpa grup'),
    agent_connected: active.filter(s =>
      s.agent && s.agent.last_seen_at &&
      (!s.agent.last_error_at || s.agent.last_seen_at >= s.agent.last_error_at)).length,
    agent_paired: active.filter(s => s.agent && s.agent.token_hash).length,
  };
}

// ---------- agent Pantawlink ----------
// Protokol sama persis dengan plugin: signature = HMAC-SHA256 hex atas
// "<timestamp>./wp-json/pantawlink/v1/status", kunci = hash SHA-256
// kode koneksi (yang disimpan board + plugin). Kode asli hanya tampil
// sekali saat generate/rotate, tidak pernah disimpan.
const PANTAWLINK_PATH = '/wp-json/pantawlink/v1/status';
const PANTAWLINK_VERSION = '0.1.2';

function generateConnectionCode() {
  return 'ptw_' + crypto.randomBytes(32).toString('base64url');
}
function connectionCodeHash(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}
function agentHeaders(tokenHash, timestamp = Math.floor(Date.now() / 1000)) {
  const ts = String(timestamp);
  const signature = crypto.createHmac('sha256', tokenHash)
    .update(`${ts}.${PANTAWLINK_PATH}`).digest('hex');
  return {
    'X-Pantawlink-Timestamp': ts,
    'X-Pantawlink-Signature': signature,
    Accept: 'application/json',
  };
}

// Rapikan data agent sebelum masuk registry: cap daftar plugin +
// potong string, supaya respons aneh tidak menggemukkan registry.
function sanitizeAgentStatus(data) {
  if (!data || typeof data !== 'object' || !data.pantawlink_version) return null;
  const str = (v, n = 200) => (v == null ? null : String(v).slice(0, n));
  const upd = u => ({
    available: !!(u && u.available),
    version: u ? str(u.version, 40) : null,
  });
  const plugins = Array.isArray(data.plugins) ? data.plugins.slice(0, 200) : [];
  return {
    pantawlink_version: str(data.pantawlink_version, 40),
    generated_at: str(data.generated_at, 40),
    site: {
      name: str(data.site && data.site.name, 200),
      url: str(data.site && data.site.url, 300),
      home_url: str(data.site && data.site.home_url, 300),
    },
    wordpress: {
      version: str(data.wordpress && data.wordpress.version, 40),
      update: upd(data.wordpress && data.wordpress.update),
    },
    php: { version: str(data.php && data.php.version, 40) },
    theme: {
      name: str(data.theme && data.theme.name, 200),
      slug: str(data.theme && data.theme.slug, 120),
      version: str(data.theme && data.theme.version, 40),
      update: upd(data.theme && data.theme.update),
    },
    plugins: plugins.map(pl => ({
      name: str(pl && pl.name, 200),
      slug: str(pl && pl.slug, 120),
      version: str(pl && pl.version, 40),
      active: !!(pl && pl.active),
      update: upd(pl && pl.update),
    })),
    plugin_updates: Number.isFinite(data.plugin_updates)
      ? data.plugin_updates
      : plugins.filter(pl => pl && pl.update && pl.update.available).length,
    admin_users: Number.isFinite(data.admin_users) ? data.admin_users : null,
    backup: data.backup && typeof data.backup === 'object' ? {
      plugin: str(data.backup.plugin, 120),
      slug: str(data.backup.slug, 120),
      last_backup_at: str(data.backup.last_backup_at, 40),
    } : null,
    cron: data.cron && typeof data.cron === 'object' ? {
      overdue_count: Number.isFinite(data.cron.overdue_count)
        ? data.cron.overdue_count : null,
      oldest_overdue_seconds: Number.isFinite(data.cron.oldest_overdue_seconds)
        ? data.cron.oldest_overdue_seconds : null,
      next_run_at: str(data.cron.next_run_at, 40),
    } : null,
  };
}

// Tarik status agent satu situs. Throw Error berpesan singkat bila
// gagal; pemanggil mencatatnya sebagai agent stale — status up/down
// situs TIDAK diubah dari sini.
async function fetchAgent(site, opts = {}) {
  if (!site.agent || !site.agent.token_hash) return null;
  const base = String(site.url).replace(/\/+$/, '');
  const urls = [
    `${base}/wp-json/pantawlink/v1/status`,
    `${base}/?rest_route=/pantawlink/v1/status`, // permalink polos
  ];
  let lastError = null;
  for (const url of urls) {
    try {
      const agentDeadline = Math.min(
        Date.now() + 12000, opts.deadlineAt || Infinity);
      const res = await fetchFollow(url, agentDeadline, {
        ...opts,
        headers: agentHeaders(site.agent.token_hash),
      });
      if (res.status === 404 && url === urls[0]) continue; // coba rest_route
      if (res.status === 401) {
        throw new Error('Agent menolak tanda tangan (401) — kode koneksi ' +
          'di situs belum sama dengan board, tempel ulang kodenya');
      }
      if (res.status !== 200) throw new Error(`Agent HTTP ${res.status}`);
      let data;
      try { data = JSON.parse(res.body); } catch (_) {
        throw new Error('Respons agent bukan JSON');
      }
      const status = sanitizeAgentStatus(data);
      if (!status) throw new Error('Respons agent tidak dikenali');
      return status;
    } catch (e) {
      lastError = e;
      if (/401/.test(String(e.message))) break;
    }
  }
  throw new Error(shortError(lastError) === 'Timeout'
    ? 'Agent timeout'
    : `Agent tidak terhubung: ${shortError(lastError)}`);
}

// Tarik agent semua target berpasangan (paralel, pool sama). Kegagalan
// per situs dicatat di agent.last_error*, tidak pernah throw.
async function fetchAgents(sites, opts = {}) {
  // Budget bulk probe sudah hampir habis: lewati tarik agent ronde
  // ini (status agent lama dipertahankan, bukan ditandai stale
  // gara-gara budget board sendiri).
  if (opts.deadlineAt && opts.deadlineAt - Date.now() < 2000) return 0;
  const targets = sites.filter(s => !s.disabled && s.agent && s.agent.token_hash);
  await pool(targets, PROBE_CONCURRENCY, async (site) => {
    try {
      const status = await fetchAgent(site, opts);
      site.agent.status = status;
      site.agent.last_seen_at = new Date().toISOString();
      site.agent.last_error = null;
      site.agent.last_error_at = null;
    } catch (e) {
      site.agent.last_error = String(e.message || e).slice(0, 200);
      site.agent.last_error_at = new Date().toISOString();
    }
  });
  return targets.length;
}

module.exports = {
  WP_PATHNAME, STALE_MS, MAX_SITES, PROBE_VERSION,
  PROBE_TIMEOUT_MS, PROBE_RETRY_TIMEOUT_MS, PROBE_BUDGET_MS,
  normalizeSiteUrl, parseBulk, isPrivateIp, assertPublicHostname,
  versionFromGeneratorMeta, parseWpJson, sslDaysLeft,
  detectTech, detectPlugins,
  probeSite, probeMany, storageMode, loadRegistry, saveRegistry,
  newSite, summary, primaryStack, sanitizeRegistry,
  PANTAWLINK_PATH, PANTAWLINK_VERSION,
  generateConnectionCode, connectionCodeHash, agentHeaders,
  sanitizeAgentStatus, fetchAgent, fetchAgents,
};
