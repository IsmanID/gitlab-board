// lib/handlers.js — handler API bersama untuk server.js (Docker) dan
// Vercel Functions (api/*.js). Input req ternormalisasi:
// { method, headers, query, body, socket } — output { status, headers, json }.
const crypto = require('crypto');
const core = require('./core');
const auth = require('./auth');
const kv = require('./kv');
const blob = require('./blob');
const wp = require('./wp');
const push = require('./push');
const monitor = require('./monitor');
const waTemplates = require('./wa-templates');
const wa = require('../public/wa');
const pantawlinkZip = require('./pantawlink-zip');

const CACHE_HEADER = 's-maxage=45, stale-while-revalidate=120';
let pendingSecret = null; // fallback in-memory bila KV tidak tersedia

function json(status, body, headers = {}) {
  return { status, headers: { 'Content-Type': 'application/json', ...headers }, json: body };
}

// null = boleh lanjut; selain itu response penolakan.
async function authGate(req) {
  const state = await auth.authStateAsync(req);
  if (state.mode === 'open') return null;
  if (state.mode === 'setup') {
    return json(503, { error: 'setup_required', message: 'Setup awal belum selesai.' });
  }
  if (state.mode === 'closed') {
    return json(503, {
      error: 'not_configured',
      message: 'Board belum dikonfigurasi: pairing authenticator lewat /setup ' +
        '(nyalakan ALLOW_SETUP=1 untuk setup awal).',
    });
  }
  if (!auth.hasValidSession(req, state.secret)) {
    return json(401, { error: 'unauthorized', message: 'Masuk dulu dengan kode authenticator.' });
  }
  return null;
}

async function handleBoard(req) {
  const gate = await authGate(req);
  if (gate) return gate;
  // ?activity=1 = jumlah pipeline 30 hari per project (tinggi menara
  // view 3D). Sengaja numpang endpoint board biar tidak makan function
  // Vercel baru (batas 12 Hobby). Cache server + CDN 1 jam: aktivitas
  // 30 hari tidak berubah berarti dalam semenit.
  if (req.query && req.query.activity) {
    const data = await core.cached('activity-30d', core.buildActivity,
      core.ACTIVITY_TTL_MS);
    return json(200, data, {
      'Cache-Control': 's-maxage=3600, stale-while-revalidate=600',
    });
  }
  const data = await core.cached('board', core.buildBoard);
  return json(200, data, { 'Cache-Control': CACHE_HEADER });
}

async function handleReport(req) {
  const gate = await authGate(req);
  if (gate) return gate;
  const by = ['day', 'week', 'month'].includes(req.query && req.query.by)
    ? req.query.by : 'day';
  const data = await core.cached(`report-${by}`, () => core.buildReport(by));
  return json(200, data, { 'Cache-Control': CACHE_HEADER });
}

async function handleLogin(req) {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const state = await auth.authStateAsync(req);
  if (state.mode === 'open') return json(200, { ok: true });
  if (state.mode === 'setup') {
    return json(503, { error: 'setup_required', message: 'Setup awal belum selesai.' });
  }
  if (state.mode === 'closed') {
    return json(503, {
      error: 'not_configured',
      message: 'Board belum dikonfigurasi: pairing authenticator belum dilakukan.',
    });
  }
  const ip = auth.clientIp(req);
  const rate = await auth.rateStatusAsync(ip, req);
  if (rate.locked) {
    return json(429, { error: 'too_many_attempts', retry_after: rate.retryAfterSec },
      { 'Retry-After': String(rate.retryAfterSec) });
  }
  const code = req.body && req.body.code;
  if (!auth.verifyTotp(state.secret, code)) {
    const a = await auth.recordFailAsync(ip, req);
    await auth.sleep(Math.min(a.fails * 500, 3000)); // delay progresif
    return json(401, { error: 'invalid_code' });
  }
  await auth.recordSuccessAsync(ip, req);
  const token = auth.signSession(state.secret);
  return json(200, { ok: true },
    { 'Set-Cookie': auth.sessionCookie(token, auth.isSecureReq(req)) });
}

async function handleLogout(req) {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  return json(200, { ok: true },
    { 'Set-Cookie': auth.clearCookie(auth.isSecureReq(req)) });
}

// persist: 'kv'/'blob' (auto-close permanen) | 'file' (Docker) | 'env'
// (fallback Vercel tanpa KV/Blob: simpan secret ke env lalu redeploy).
function persistMode(req) {
  if (kv.available()) return 'kv';
  if (blob.available(req && req.headers && req.headers['x-vercel-oidc-token'])) return 'blob';
  if (!process.env.VERCEL) return 'file';
  return 'env';
}

async function handleSetup(req) {
  const state = await auth.authStateAsync(req);
  const persist = persistMode(req);
  if (req.method === 'GET') {
    return json(200, {
      mode: state.mode, version: core.APP_VERSION,
      persist, persist_local: persist !== 'env', kv: kv.available(), blob: state.blob,
    });
  }
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (state.mode !== 'setup') {
    return json(403, {
      error: 'setup_disabled',
      message: state.mode === 'configured'
        ? 'Setup sudah selesai dan tertutup otomatis.'
        : 'Setup tidak aktif. Nyalakan ALLOW_SETUP=1 untuk setup awal.',
    });
  }
  const action = req.body && req.body.action;
  if (action === 'generate') {
    const secret = auth.generateSecret();
    pendingSecret = secret;
    await auth.savePendingSecret(secret, req).catch(() => {});
    return json(200, {
      secret, otpauth_url: auth.otpauthUrl(secret),
      persist, persist_local: persist !== 'env',
    });
  }
  if (action === 'confirm') {
    const ip = auth.clientIp(req);
    const rate = await auth.rateStatusAsync(ip, req);
    if (rate.locked) {
      return json(429, { error: 'too_many_attempts', retry_after: rate.retryAfterSec },
        { 'Retry-After': String(rate.retryAfterSec) });
    }
    const secret = String((req.body && req.body.secret) || '')
      .toUpperCase().replace(/[\s=-]/g, '');
    const expected = (await auth.loadPendingSecret(req)) || pendingSecret;
    if (persist !== 'env' && expected && secret !== expected) {
      return json(400, { error: 'secret_mismatch', message: 'Secret tidak cocok dengan yang dibuat. Buat ulang QR-nya.' });
    }
    if (!auth.verifyTotp(secret, req.body && req.body.code)) {
      const a = await auth.recordFailAsync(ip, req);
      await auth.sleep(Math.min(a.fails * 500, 3000));
      return json(401, { error: 'invalid_code', message: 'Kode tidak cocok.' });
    }
    await auth.recordSuccessAsync(ip, req);
    const saved = await auth.persistSetupSecret(secret, req);
    pendingSecret = null;
    if (saved) {
      // Pairing berhasil -> secret persisten + setup auto-close permanen,
      // meskipun ALLOW_SETUP masih 1. Langsung beri sesi.
      const token = auth.signSession(secret);
      return json(200, { ok: true, persisted: true, persist: saved, auto_closed: true },
        { 'Set-Cookie': auth.sessionCookie(token, auth.isSecureReq(req)) });
    }
    // Fallback lama: Vercel tanpa KV/Blob — simpan secret ke env + redeploy.
    return json(200, { ok: true, persisted: false, persist: 'env' });
  }
  return json(400, { error: 'unknown_action' });
}

// ---------- Sites (registry + probe eksternal; dulu "WordPress") ----------
// Semua route lewat authGate yang sama: tanpa sesi 401, setup/closed 503.
// Route baru /api/sites (+/check); /api/wp lama tetap jalan sebagai alias.
// Payload ke frontend: hash kode koneksi agent TIDAK pernah ikut —
// cukup status pairing-nya. Kode asli hanya muncul sekali di respons
// generate/rotate (extra.connection_code), tidak disimpan di mana pun.
function publicSite(site) {
  const { agent, ...rest } = site;
  return {
    ...rest,
    group: site.group || '',
    disabled: !!site.disabled,
    agent: agent ? {
      paired: true,
      hint: agent.hint || null,
      created_at: agent.created_at || null,
      rotated_at: agent.rotated_at || null,
      last_seen_at: agent.last_seen_at || null,
      last_error: agent.last_error || null,
      last_error_at: agent.last_error_at || null,
      status: agent.status || null,
    } : null,
  };
}

function wpPayload(registry, extra = {}) {
  return {
    version: core.APP_VERSION,
    generated_at: new Date().toISOString(),
    stale_ms: wp.STALE_MS,
    probe_version: wp.PROBE_VERSION,
    pantawlink: {
      version: wp.PANTAWLINK_VERSION,
      zip_url: '/api/pantawlink-zip',
      zip_filename: pantawlinkZip.PANTAWLINK_ZIP_FILENAME,
    },
    summary: wp.summary(registry.sites),
    sites: registry.sites.map(publicSite),
    // Template pesan WA alpha.17: yang custom saja (kosong = bawaan
    // alpha.16) + bentuk bawaannya buat editor. Dari cache supaya
    // payload mutasi apa pun tidak mengosongkan editor/tombol kartu.
    wa_templates: waTemplates.cachedWaTemplates(),
    wa_template_defaults: wa.WA_DEFAULT_TEMPLATES,
    ...extra,
  };
}

function wpError(e) {
  if (e && e.code === 'WP_STORAGE_UNAVAILABLE') {
    return json(503, { error: 'storage_unavailable', message: e.message });
  }
  return json(502, { error: 'wp_error', message: String((e && e.message) || e) });
}

// Probe situs-situs tertentu lalu simpan hasilnya sebagai cache `last`.
// Situs nonaktif tidak pernah diprobe. Setelah probe eksternal, status
// agent Pantawlink ditarik untuk situs berpasangan — kegagalan agent
// dicatat sebagai stale, tidak mengubah up/down dari probe eksternal.
async function probeAndSave(req, registry, targets) {
  const active = targets.filter(s => !s.disabled);
  if (active.length) {
    // Manual: homepage 10 dtk, timeout di-retry sekali 20 dtk,
    // budget bulk 50 dtk (alpha.19) — situs lambat tapi sehat
    // tidak lagi divonis down, function 60 dtk tetap aman.
    const probeStarted = Date.now();
    const results = await wp.probeMany(active, { concurrency: 25 });
    active.forEach((site, i) => {
      site.last = results[i];
      // Riwayat singkat 20 cek terakhir (up/down + HTTP + latency).
      site.history = [...(site.history || []), {
        checked_at: results[i].checked_at,
        up: results[i].up,
        http_status: results[i].http_status,
        latency_ms: results[i].latency_ms,
      }].slice(-20);
    });
    await wp.fetchAgents(active, { deadlineAt: probeStarted + 55000 });
  }
  await wp.saveRegistry(req, registry);
  return active.length;
}

// Mutasi registry selain tambah/hapus: disabled, grup manual, pairing
// agent. Semua lewat POST /api/sites dengan {action, ...}.
async function handleWpAction(req, registry, body) {
  const ids = Array.isArray(body.ids) ? body.ids.map(String)
    : (body.id ? [String(body.id)] : []);
  const targets = registry.sites.filter(s => ids.includes(s.id));
  if (!targets.length) {
    return json(404, { error: 'not_found', message: 'Situs tidak ditemukan.' });
  }

  if (body.action === 'set_disabled') {
    const disabled = !!body.disabled;
    targets.forEach(s => { s.disabled = disabled; });
    await wp.saveRegistry(req, registry);
    return json(200, wpPayload(registry, {
      updated: targets.length, disabled,
    }), { 'Cache-Control': 'no-store' });
  }

  if (body.action === 'set_group') {
    const group = String(body.group || '').trim().slice(0, 80);
    targets.forEach(s => { s.group = group; });
    await wp.saveRegistry(req, registry);
    return json(200, wpPayload(registry, {
      updated: targets.length, group,
    }), { 'Cache-Control': 'no-store' });
  }

  if (body.action === 'agent_generate') {
    const site = targets[0];
    const code = wp.generateConnectionCode();
    const now = new Date().toISOString();
    site.agent = {
      token_hash: wp.connectionCodeHash(code),
      hint: code.slice(-4),
      created_at: site.agent && site.agent.created_at
        ? site.agent.created_at : now,
      rotated_at: site.agent ? now : null,
      // Status agent lama dibuang: kode baru belum tentu terpasang,
      // jangan tampilkan data lama seolah dari kode baru.
      last_seen_at: null,
      last_error: null,
      last_error_at: null,
      status: null,
    };
    await wp.saveRegistry(req, registry);
    // Kode asli hanya di respons ini, sekali. Registry cuma hash-nya.
    return json(200, wpPayload(registry, {
      connection_code: code,
      connection_site_id: site.id,
    }), { 'Cache-Control': 'no-store' });
  }

  if (body.action === 'agent_revoke') {
    targets.forEach(s => { s.agent = null; });
    await wp.saveRegistry(req, registry);
    return json(200, wpPayload(registry, { updated: targets.length }),
      { 'Cache-Control': 'no-store' });
  }

  return json(400, { error: 'unknown_action', message: 'Action tidak dikenal.' });
}

async function handleWp(req) {
  const gate = await authGate(req);
  if (gate) return gate;
  try {
    const registry = await wp.loadRegistry(req);

    if (req.method === 'GET') {
      // Muat template WA (cache 60 detik + fallback bawaan bila
      // penyimpanan gagal dibaca) supaya editor + tombol Kirim WA
      // kartu memakai kalimat custom yang tersimpan.
      await waTemplates.loadWaTemplates(req);
      return json(200, wpPayload(registry, {
        storage: wp.storageMode(req),
        wa_templates_storage: waTemplates.storageMode(req),
      }), { 'Cache-Control': 'no-store' });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      // Template pesan WA (alpha.17) numpang endpoint ini — tanpa
      // function Vercel baru. Simpan/reset tidak butuh id situs,
      // jadi ditangani sebelum handleWpAction yang mewajibkan target.
      if (body.action === 'wa_templates_save' ||
          body.action === 'wa_templates_reset') {
        try {
          const saved = body.action === 'wa_templates_reset'
            ? await waTemplates.resetWaTemplates(req)
            : await waTemplates.saveWaTemplates(req, body.templates);
          return json(200, wpPayload(registry, {
            wa_templates: saved,
            wa_templates_storage: waTemplates.storageMode(req),
          }), { 'Cache-Control': 'no-store' });
        } catch (e) {
          if (e && e.code === 'WA_TEMPLATE_INVALID') {
            return json(400, {
              error: 'invalid_wa_template',
              message: e.message, field: e.field,
            }, { 'Cache-Control': 'no-store' });
          }
          if (e && e.code === 'WA_TEMPLATES_STORAGE_UNAVAILABLE') {
            return json(503, {
              error: 'storage_unavailable', message: e.message,
            }, { 'Cache-Control': 'no-store' });
          }
          throw e;
        }
      }
      if (body.action) return handleWpAction(req, registry, body);
      // Bulk: {bulk: "domain per baris"} atau {urls: [...]}.
      // Satuan: {name?, url}.
      let inputs;
      if (typeof body.bulk === 'string') inputs = wp.parseBulk(body.bulk);
      else if (Array.isArray(body.urls)) inputs = body.urls.map(String);
      else if (body.url) inputs = [String(body.url)];
      else {
        return json(400, {
          error: 'invalid_body',
          message: 'Kirim {url} untuk satu situs atau {bulk} untuk banyak domain.',
        });
      }
      if (!inputs.length) {
        return json(400, { error: 'empty', message: 'Tidak ada domain yang bisa dibaca.' });
      }
      if (inputs.length > 200) {
        return json(400, { error: 'too_many', message: 'Bulk maksimal 200 domain sekali jalan.' });
      }
      const existing = new Set(registry.sites.map(s => s.url));
      const added = [];
      const skipped = [];
      for (const input of inputs) {
        try {
          const site = wp.newSite(inputs.length === 1 ? body.name : null, input);
          if (inputs.length === 1 && body.group) {
            site.group = String(body.group).trim().slice(0, 80);
          }
          if (existing.has(site.url)) {
            skipped.push({ input, reason: 'sudah terdaftar' });
            continue;
          }
          if (registry.sites.length + added.length >= wp.MAX_SITES) {
            skipped.push({ input, reason: `batas ${wp.MAX_SITES} situs tercapai` });
            continue;
          }
          existing.add(site.url);
          added.push(site);
        } catch (e) {
          skipped.push({ input, reason: e.message });
        }
      }
      registry.sites.push(...added);
      // Langsung probe yang baru masuk supaya label WP/bukan WP
      // langsung kelihatan (jalan pintas bulk import ±61 domain).
      await probeAndSave(req, registry, added);
      return json(200, wpPayload(registry, {
        added: added.length, skipped,
      }), { 'Cache-Control': 'no-store' });
    }

    if (req.method === 'DELETE') {
      // ?id= satu situs; body {ids:[...]} untuk hapus massal terpilih.
      const body = req.body || {};
      let ids = [];
      if (req.query && req.query.id) ids = [String(req.query.id)];
      else if (Array.isArray(body.ids)) ids = body.ids.map(String);
      if (!ids.length) {
        return json(400, { error: 'invalid_body', message: 'Kirim ?id= atau {ids:[...]}.' });
      }
      const before = registry.sites.length;
      registry.sites = registry.sites.filter(s => !ids.includes(s.id));
      const deleted = before - registry.sites.length;
      if (!deleted) return json(404, { error: 'not_found', message: 'Situs tidak ditemukan.' });
      await wp.saveRegistry(req, registry);
      return json(200, wpPayload(registry, { deleted }),
        { 'Cache-Control': 'no-store' });
    }

    return json(405, { error: 'method_not_allowed' });
  } catch (e) {
    return wpError(e);
  }
}

async function handleWpCheck(req) {
  const gate = await authGate(req);
  if (gate) return gate;
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  try {
    const registry = await wp.loadRegistry(req);
    const id = req.body && req.body.id ? String(req.body.id) : null;
    const targets = id
      ? registry.sites.filter(s => s.id === id)
      : registry.sites;
    if (id && !targets.length) {
      return json(404, { error: 'not_found', message: 'Situs tidak ditemukan.' });
    }
    if (id && targets[0].disabled) {
      return json(400, {
        error: 'site_disabled',
        message: 'Situs ini nonaktif — aktifkan dulu kalau mau dicek.',
      });
    }
    const checked = await probeAndSave(req, registry, targets);
    return json(200, wpPayload(registry, { checked }),
      { 'Cache-Control': 'no-store' });
  } catch (e) {
    return wpError(e);
  }
}

// Unduh zip plugin Pantawlink (pilot). Route terautentikasi yang sama
// seperti API lain; tanpa sesi 401.
async function handlePantawlinkZip(req) {
  const gate = await authGate(req);
  if (gate) return gate;
  if (req.method !== 'GET') return json(405, { error: 'method_not_allowed' });
  return {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition':
        `attachment; filename="${pantawlinkZip.PANTAWLINK_ZIP_FILENAME}"`,
      'Cache-Control': 'no-store',
    },
    body: Buffer.from(pantawlinkZip.PANTAWLINK_ZIP_BASE64, 'base64'),
  };
}

// ---------- Push notification (subscription per perangkat) ----------
// Semua di belakang authGate yang sama. Public key VAPID hanya
// disajikan ke sesi terautentikasi; private key tidak pernah keluar.
function pushError(e) {
  if (e && e.code === 'PUSH_STORAGE_UNAVAILABLE') {
    return json(503, { error: 'storage_unavailable', message: e.message });
  }
  return json(502, { error: 'push_error', message: String((e && e.message) || e) });
}

async function handlePush(req) {
  const gate = await authGate(req);
  if (gate) return gate;
  const cfg = push.vapidConfig();
  try {
    if (req.method === 'GET') {
      const store = await push.loadSubscriptions(req).catch(() => null);
      return json(200, {
        version: core.APP_VERSION,
        configured: !!cfg,
        public_key: cfg ? cfg.publicKey : null,
        subscriptions: store ? store.subscriptions.length : null,
        cron_configured: !!process.env.CRON_SECRET,
        storage: push.storageMode(req),
      }, { 'Cache-Control': 'no-store' });
    }
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const body = req.body || {};

    if (body.action === 'subscribe') {
      if (!cfg) {
        return json(503, {
          error: 'push_not_configured',
          message: 'VAPID belum dikonfigurasi di server.',
        });
      }
      let sub;
      try {
        sub = push.validateSubscription(body.subscription);
      } catch (e) {
        return json(400, { error: 'invalid_subscription', message: e.message });
      }
      const store = await push.loadSubscriptions(req);
      const now = new Date().toISOString();
      const existing = store.subscriptions.find(s => s.endpoint === sub.endpoint);
      if (existing) {
        existing.keys = sub.keys;
        existing.last_seen_at = now;
      } else {
        store.subscriptions.push({ ...sub, created_at: now, last_seen_at: now });
      }
      await push.saveSubscriptions(req, store);
      const saved = await push.loadSubscriptions(req);
      return json(200, {
        ok: true, subscriptions: saved.subscriptions.length,
      }, { 'Cache-Control': 'no-store' });
    }

    if (body.action === 'unsubscribe') {
      const endpoint = String(body.endpoint || '');
      const store = await push.loadSubscriptions(req);
      const before = store.subscriptions.length;
      store.subscriptions =
        store.subscriptions.filter(s => s.endpoint !== endpoint);
      if (store.subscriptions.length !== before) {
        await push.saveSubscriptions(req, store);
      }
      return json(200, {
        ok: true, removed: store.subscriptions.length !== before,
        subscriptions: store.subscriptions.length,
      }, { 'Cache-Control': 'no-store' });
    }

    if (body.action === 'test') {
      if (!cfg) {
        return json(503, {
          error: 'push_not_configured',
          message: 'VAPID belum dikonfigurasi di server.',
        });
      }
      // Tes hanya ke subscription yang terdaftar — endpoint bebas
      // tidak diterima (bukan relay push/SSRF).
      const endpoint = String(body.endpoint || '');
      const store = await push.loadSubscriptions(req);
      const sub = store.subscriptions.find(s => s.endpoint === endpoint);
      if (!sub) {
        return json(404, {
          error: 'subscription_not_found',
          message: 'Perangkat ini belum terdaftar. Aktifkan notifikasi dulu.',
        });
      }
      const out = await push.sendPush(sub, monitor.testNotification(),
        { ttl: 300 });
      if (out.gone) {
        store.subscriptions =
          store.subscriptions.filter(s => s.endpoint !== endpoint);
        await push.saveSubscriptions(req, store).catch(() => {});
        return json(410, {
          error: 'subscription_gone',
          message: 'Subscription perangkat ini sudah kedaluwarsa dan ' +
            'dihapus. Aktifkan ulang notifikasinya.',
        });
      }
      if (!out.ok) {
        return json(502, {
          error: 'push_failed',
          message: `Push service menolak (HTTP ${out.status || 'jaringan'}).`,
        });
      }
      return json(200, { ok: true, sent: 1 },
        { 'Cache-Control': 'no-store' });
    }

    return json(400, { error: 'unknown_action', message: 'Action tidak dikenal.' });
  } catch (e) {
    return pushError(e);
  }
}

// ---------- Pemeriksa berkala /api/cron/check ----------
// Dipicu cron-job.org tiap 5-10 menit (Vercel Hobby cron terlalu
// terbatas). Terproteksi CRON_SECRET lewat header x-cron-secret atau
// Authorization: Bearer — dibandingkan constant-time, tanpa secret
// yang benar selalu 401 (termasuk bila env belum diset: fail-closed).
// Route ini dikecualikan dari gerbang sesi di middleware karena
// pemicunya bukan browser; handler inilah gerbangnya.
function cronSecretOk(req) {
  const expected = String(process.env.CRON_SECRET || '');
  if (!expected) return false;
  const headers = req.headers || {};
  let given = String(headers['x-cron-secret'] || '');
  if (!given) {
    const m = String(headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (m) given = m[1].trim();
  }
  if (!given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const CRON_LOCK_MS = 4 * 60 * 1000;

async function handleCronCheck(req) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return json(405, { error: 'method_not_allowed' });
  }
  if (!cronSecretOk(req)) {
    return json(401, {
      error: 'unauthorized',
      message: 'Secret cron tidak ada atau tidak cocok.',
    }, { 'Cache-Control': 'no-store' });
  }
  const started = Date.now();
  let state = null;
  let locked = false;
  try {
    state = await push.loadCheckState(req);
    const runningAt = state.running_at
      ? new Date(state.running_at).getTime() : 0;
    if (runningAt && started - runningAt < CRON_LOCK_MS) {
      // Run sebelumnya masih jalan: jangan dobel probe/notifikasi.
      // 200 supaya pemicu tidak menandai job gagal.
      return json(200, { ok: true, skipped: 'already_running' },
        { 'Cache-Control': 'no-store' });
    }
    await push.saveCheckState(req, {
      ...state, running_at: new Date(started).toISOString(),
    });
    locked = true;

    const registry = await wp.loadRegistry(req);
    const active = registry.sites.filter(s => !s.disabled);
    // Probe homepage saja (up/down + SSL): percobaan pertama 8 dtk,
    // yang timeout di-retry sekali sampai 15 dtk, budget total bulk
    // 45 dtk (alpha.19 — budget lama 6 dtk memvonis situs lambat
    // sehat seperti drmwear.id/rally-base down). 61 situs konkurensi
    // 20 selesai jauh di bawah batas function 60 dtk. Hasil digabung
    // ke `last` lama supaya deteksi stack/plugin/agent tidak hilang.
    const results = await wp.probeMany(active, {
      timeoutMs: 8000, retryTimeoutMs: 15000, budgetMs: 45000,
      concurrency: 20, skipWpJson: true,
    });
    active.forEach((site, i) => {
      const r = results[i];
      const old = site.last || {};
      site.last = {
        ...old,
        checked_at: r.checked_at,
        probe_version: old.probe_version || r.probe_version,
        up: r.up,
        http_status: r.http_status,
        latency_ms: r.latency_ms,
        final_url: r.final_url || old.final_url || null,
        ssl_days_left: r.ssl_days_left,
        ssl_expires_at: r.ssl_expires_at,
        ssl_valid: r.ssl_valid,
        error: r.error,
        attempts: r.attempts || 1,
      };
      site.history = [...(site.history || []), {
        checked_at: r.checked_at, up: r.up,
        http_status: r.http_status, latency_ms: r.latency_ms,
      }].slice(-20);
    });
    let registrySaved = true;
    await wp.saveRegistry(req, registry).catch(() => { registrySaved = false; });

    let projects = null;
    let boardError = null;
    try {
      projects = await core.listLatestPipelines();
    } catch (e) {
      boardError = String((e && e.message) || e).slice(0, 160);
    }

    // Template WA custom (alpha.17): cache 60 detik + fallback
    // kalimat bawaan bila Blob tidak terbaca — cron/notifikasi
    // tidak pernah gagal gara-gara template.
    const templates = await waTemplates.loadWaTemplates(req);
    const { baseline, events, notifications, nextState } =
      monitor.computeTransitions(state, {
        sites: registry.sites, projects, templates,
      }, Date.now());

    const store = await push.loadSubscriptions(req);
    let sent = 0;
    let failed = 0;
    const gone = new Set();
    if (store.subscriptions.length && notifications.length) {
      if (!push.vapidConfig()) {
        failed = notifications.length;
      } else {
        for (const n of notifications) {
          const out = await push.sendToAll(store.subscriptions, {
            title: n.title, body: n.body, url: n.url, tag: n.tag,
            actions: n.actions,
            // Kalimat tombol Kirim WA (kejadian situs saja); SW
            // membangun URL WhatsApp dari teks ini, bukan dari url.
            ...(n.wa_text ? { wa_text: n.wa_text } : {}),
          }, { ttl: n.ttl, urgency: n.urgency });
          sent += out.sent;
          failed += out.failed;
          out.goneEndpoints.forEach(ep => gone.add(ep));
        }
      }
    }
    if (gone.size) {
      store.subscriptions =
        store.subscriptions.filter(s => !gone.has(s.endpoint));
      await push.saveSubscriptions(req, store).catch(() => {});
    }

    await push.saveCheckState(req, nextState);
    locked = false;

    return json(200, {
      ok: true,
      version: core.APP_VERSION,
      baseline,
      checked_sites: active.length,
      up: active.filter(s => s.last && s.last.up).length,
      down: active.filter(s => s.last && !s.last.up).length,
      projects: projects ? projects.length : null,
      board_error: boardError,
      events: events.map(e => ({ type: e.type, name: e.name })),
      notifications: notifications.length,
      subscriptions: store.subscriptions.length,
      push_sent: sent,
      push_failed: failed,
      subscriptions_pruned: gone.size,
      registry_saved: registrySaved,
      duration_ms: Date.now() - started,
    }, { 'Cache-Control': 'no-store' });
  } catch (e) {
    if (locked && state) {
      // Lepas kunci supaya run berikutnya tidak menunggu kedaluwarsa.
      await push.saveCheckState(req, { ...state, running_at: null })
        .catch(() => {});
    }
    return pushError(e);
  }
}

module.exports = {
  handleBoard, handleReport, handleLogin, handleLogout, handleSetup,
  handleWp, handleWpCheck, handleSites: handleWp, handleSitesCheck: handleWpCheck,
  handlePantawlinkZip, handlePush, handleCronCheck,
  CACHE_HEADER,
};
