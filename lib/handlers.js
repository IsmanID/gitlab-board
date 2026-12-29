// lib/handlers.js — handler API bersama untuk server.js (Docker) dan
// Vercel Functions (api/*.js). Input req ternormalisasi:
// { method, headers, query, body, socket } — output { status, headers, json }.
const core = require('./core');
const auth = require('./auth');
const kv = require('./kv');
const blob = require('./blob');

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

module.exports = { handleBoard, handleReport, handleLogin, handleLogout, handleSetup, CACHE_HEADER };
