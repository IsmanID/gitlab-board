// lib/handlers.js — handler API bersama untuk server.js (Docker) dan
// Vercel Functions (api/*.js). Input req ternormalisasi:
// { method, headers, query, body, socket } — output { status, headers, json }.
const core = require('./core');
const auth = require('./auth');

const CACHE_HEADER = 's-maxage=45, stale-while-revalidate=120';
let pendingSecret = null; // setup mode Docker: secret menunggu konfirmasi

function json(status, body, headers = {}) {
  return { status, headers: { 'Content-Type': 'application/json', ...headers }, json: body };
}

// null = boleh lanjut; selain itu response penolakan.
function authGate(req) {
  const state = auth.authState();
  if (state.mode === 'open') return null;
  if (state.mode === 'setup') {
    return json(503, { error: 'setup_required', message: 'Setup awal belum selesai.' });
  }
  if (state.mode === 'closed') {
    return json(503, {
      error: 'not_configured',
      message: 'Board belum dikonfigurasi: set env TOTP_SECRET, atau nyalakan ALLOW_SETUP=1 untuk setup awal.',
    });
  }
  if (!auth.hasValidSession(req, state.secret)) {
    return json(401, { error: 'unauthorized', message: 'Masuk dulu dengan kode authenticator.' });
  }
  return null;
}

async function handleBoard(req) {
  const gate = authGate(req);
  if (gate) return gate;
  const data = await core.cached('board', core.buildBoard);
  return json(200, data, { 'Cache-Control': CACHE_HEADER });
}

async function handleReport(req) {
  const gate = authGate(req);
  if (gate) return gate;
  const by = ['day', 'week', 'month'].includes(req.query && req.query.by)
    ? req.query.by : 'day';
  const data = await core.cached(`report-${by}`, () => core.buildReport(by));
  return json(200, data, { 'Cache-Control': CACHE_HEADER });
}

async function handleLogin(req) {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const state = auth.authState();
  if (state.mode === 'open') return json(200, { ok: true });
  if (state.mode === 'setup') {
    return json(503, { error: 'setup_required', message: 'Setup awal belum selesai.' });
  }
  if (state.mode === 'closed') {
    return json(503, {
      error: 'not_configured',
      message: 'Board belum dikonfigurasi: TOTP_SECRET belum diset.',
    });
  }
  const ip = auth.clientIp(req);
  const rate = auth.rateStatus(ip);
  if (rate.locked) {
    return json(429, { error: 'too_many_attempts', retry_after: rate.retryAfterSec },
      { 'Retry-After': String(rate.retryAfterSec) });
  }
  const code = req.body && req.body.code;
  if (!auth.verifyTotp(state.secret, code)) {
    const a = auth.recordFail(ip);
    await auth.sleep(Math.min(a.fails * 500, 3000)); // delay progresif
    return json(401, { error: 'invalid_code' });
  }
  auth.recordSuccess(ip);
  const token = auth.signSession(state.secret);
  return json(200, { ok: true },
    { 'Set-Cookie': auth.sessionCookie(token, auth.isSecureReq(req)) });
}

async function handleLogout(req) {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  return json(200, { ok: true },
    { 'Set-Cookie': auth.clearCookie(auth.isSecureReq(req)) });
}

async function handleSetup(req) {
  const state = auth.authState();
  const persistLocal = !process.env.VERCEL;
  if (req.method === 'GET') {
    return json(200, { mode: state.mode, version: core.APP_VERSION, persist_local: persistLocal });
  }
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (state.mode !== 'setup') {
    return json(403, {
      error: 'setup_disabled',
      message: state.mode === 'configured'
        ? 'Setup sudah selesai dan nonaktif.'
        : 'Setup tidak aktif. Nyalakan ALLOW_SETUP=1 untuk setup awal.',
    });
  }
  const action = req.body && req.body.action;
  if (action === 'generate') {
    const secret = auth.generateSecret();
    if (persistLocal) pendingSecret = secret;
    return json(200, { secret, otpauth_url: auth.otpauthUrl(secret), persist_local: persistLocal });
  }
  if (action === 'confirm') {
    const ip = auth.clientIp(req);
    const rate = auth.rateStatus(ip);
    if (rate.locked) {
      return json(429, { error: 'too_many_attempts', retry_after: rate.retryAfterSec },
        { 'Retry-After': String(rate.retryAfterSec) });
    }
    const secret = String((req.body && req.body.secret) || '')
      .toUpperCase().replace(/[\s=-]/g, '');
    if (persistLocal && secret !== pendingSecret) {
      return json(400, { error: 'secret_mismatch', message: 'Secret tidak cocok dengan yang dibuat. Buat ulang QR-nya.' });
    }
    if (!auth.verifyTotp(secret, req.body && req.body.code)) {
      const a = auth.recordFail(ip);
      await auth.sleep(Math.min(a.fails * 500, 3000));
      return json(401, { error: 'invalid_code', message: 'Kode tidak cocok.' });
    }
    auth.recordSuccess(ip);
    if (persistLocal) {
      auth.saveSecretFile(secret);
      pendingSecret = null;
      const token = auth.signSession(secret);
      return json(200, { ok: true, persisted: true },
        { 'Set-Cookie': auth.sessionCookie(token, auth.isSecureReq(req)) });
    }
    // Vercel: filesystem ephemeral — user menyimpan secret ke env lalu redeploy.
    return json(200, { ok: true, persisted: false });
  }
  return json(400, { error: 'unknown_action' });
}

module.exports = { handleBoard, handleReport, handleLogin, handleLogout, handleSetup, CACHE_HEADER };
