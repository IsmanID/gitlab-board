// lib/handlers.js — handler API bersama untuk server.js (Docker) dan
// Vercel Functions (api/*.js). Input req ternormalisasi:
// { method, headers, query, body, socket } — output { status, headers, json }.
const core = require('./core');
const auth = require('./auth');
const kv = require('./kv');
const blob = require('./blob');
const wp = require('./wp');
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
    const results = await wp.probeMany(active);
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
    await wp.fetchAgents(active);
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
      return json(200, wpPayload(registry, { storage: wp.storageMode(req) }),
        { 'Cache-Control': 'no-store' });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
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

module.exports = {
  handleBoard, handleReport, handleLogin, handleLogout, handleSetup,
  handleWp, handleWpCheck, handleSites: handleWp, handleSitesCheck: handleWpCheck,
  handlePantawlinkZip,
  CACHE_HEADER,
};
