// lib/auth.js — autentikasi TOTP (RFC 6238) + sesi cookie bertanda tangan HMAC.
// Dipakai server.js (Docker) dan Vercel Functions (api/*.js).
// Middleware Edge (middleware.js) memverifikasi token yang sama via WebCrypto.
//
// Env:
//   TOTP_SECRET   opsional, secret base32 (menang atas KV/file bila diset)
//   KV_REST_API_URL/KV_REST_API_TOKEN (atau UPSTASH_REDIS_REST_*)
//                 KV store tempat secret pairing disimpan permanen;
//                 begitu pairing berhasil setup AUTO-CLOSE selamanya,
//                 ALLOW_SETUP efektif 0 tanpa redeploy
//   BLOB_READ_WRITE_TOKEN / BLOB_STORE_ID+OIDC
//                 Blob store PRIVATE tempat state auth disimpan permanen
//                 (alternatif KV, auto-close sama); urutan secret:
//                 env -> KV -> Blob -> file Docker
//   BOARD_SECRET  opsional, kunci tanda tangan sesi (default: turunan secret)
//   ALLOW_SETUP   "1" mengaktifkan setup awal HANYA bila belum ada secret
//   BOARD_ACCOUNT opsional, label akun di authenticator (default "mot")
//   DATA_DIR      opsional, folder simpan secret mode Docker (default ./data)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const kv = require('./kv');
const blob = require('./blob');

const SESSION_COOKIE = 'gb_session';
const SESSION_DAYS = 7;

// ---------- base32 (RFC 4648) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, val = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('secret bukan base32 valid');
    val = (val << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// ---------- TOTP ----------
function generateSecret() {
  return base32Encode(crypto.randomBytes(20)); // 160-bit, 32 char base32
}

function hotp(secretBuf, counter, digits = 6) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const offset = h[h.length - 1] & 0x0f;
  const code = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) |
    (h[offset + 2] << 8) | h[offset + 3];
  return String(code % 10 ** digits).padStart(digits, '0');
}

function totp(secretBase32, timeMs = Date.now()) {
  return hotp(base32Decode(secretBase32), Math.floor(timeMs / 30000));
}

function verifyTotp(secretBase32, code, window = 1, timeMs = Date.now()) {
  const given = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(given)) return false;
  let secretBuf;
  try { secretBuf = base32Decode(secretBase32); } catch (_) { return false; }
  const counter = Math.floor(timeMs / 30000);
  let ok = false;
  for (let w = -window; w <= window; w++) {
    const expected = hotp(secretBuf, counter + w);
    // constant-time compare untuk tiap kandidat
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given))) ok = true;
  }
  return ok;
}

function otpauthUrl(secret) {
  const issuer = 'GitLab Board';
  const account = process.env.BOARD_ACCOUNT || 'mot';
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}` +
    '&algorithm=SHA1&digits=6&period=30';
}

// ---------- secret: env menang atas file (mode Docker) ----------
function dataDir() {
  return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}
function secretFile() { return path.join(dataDir(), 'totp.json'); }

function normalizeSecret(s) {
  return String(s || '').toUpperCase().replace(/[\s=-]/g, '');
}

function resolveSecret() {
  const env = normalizeSecret(process.env.TOTP_SECRET);
  if (env) return env;
  try {
    const parsed = JSON.parse(fs.readFileSync(secretFile(), 'utf8'));
    return normalizeSecret(parsed.secret) || null;
  } catch (_) { return null; }
}

function saveSecretFile(secret) {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(secretFile(),
    JSON.stringify({ secret, created_at: new Date().toISOString() }, null, 2),
    { mode: 0o600 });
}

const KV_SECRET_KEY = 'gb:totp_secret';
const KV_CLOSED_KEY = 'gb:setup_closed';
const KV_PENDING_KEY = 'gb:pending_secret';

// Cache resolusi singkat supaya tidak menembak KV tiap request.
// Null tidak di-cache lama: begitu pairing selesai, state harus cepat berubah.
let stateCache = { at: 0, state: null };
function bustStateCache() { stateCache = { at: 0, state: null }; }
function oidcOf(req) {
  return (req && req.headers && req.headers['x-vercel-oidc-token']) || undefined;
}

// mode: configured (ada secret) | setup (setup awal aktif) |
//       open (demo lokal MOCK tanpa secret) | closed (fail-closed)
// Urutan secret: env TOTP_SECRET -> KV gb:totp_secret -> file Docker.
// Setup hanya terbuka bila BELUM ada secret di mana pun DAN
// (ALLOW_SETUP=1 atau Docker lokal) DAN gb:setup_closed belum terpasang.
// Sekali pairing berhasil secret masuk KV + gb:setup_closed=1, setup
// tertutup permanen meskipun ALLOW_SETUP masih 1 (auto-close).
async function authStateAsync(req) {
  const now = Date.now();
  const ttl = stateCache.state && stateCache.state.mode === 'configured' ? 30000 : 3000;
  if (stateCache.state && now - stateCache.at < ttl) return stateCache.state;

  let secret = normalizeSecret(process.env.TOTP_SECRET) || null;
  let source = secret ? 'env' : null;
  let setupClosed = false;
  if (!secret && kv.available()) {
    try {
      const [kvSecret, closed] = await Promise.all([
        kv.get(KV_SECRET_KEY), kv.get(KV_CLOSED_KEY),
      ]);
      secret = normalizeSecret(kvSecret) || null;
      if (secret) source = 'kv';
      setupClosed = closed === '1' || closed === 1;
    } catch (_) { /* KV error: lanjut ke file/fail-closed di bawah */ }
  }
  if (!secret && blob.available(oidcOf(req))) {
    try {
      const st = await blob.readState(oidcOf(req));
      secret = normalizeSecret(st.totp_secret) || null;
      if (secret) source = 'blob';
      if (st.setup_closed) setupClosed = true;
    } catch (_) { /* Blob error: lanjut ke file/fail-closed di bawah */ }
  }
  if (!secret) {
    try {
      const parsed = JSON.parse(fs.readFileSync(secretFile(), 'utf8'));
      secret = normalizeSecret(parsed.secret) || null;
      if (secret) source = 'file';
    } catch (_) { /* belum ada file */ }
  }

  let state;
  if (secret) state = { mode: 'configured', secret, source };
  else if (setupClosed) state = { mode: 'closed', secret: null, source: null };
  else if (process.env.ALLOW_SETUP === '1') state = { mode: 'setup', secret: null, source: null };
  else if (process.env.VERCEL) state = { mode: 'closed', secret: null, source: null };
  else if (process.env.MOCK === '1') state = { mode: 'open', secret: null, source: null };
  else state = { mode: 'setup', secret: null, source: null }; // Docker/lokal
  state.kv = kv.available();
  state.blob = blob.available(oidcOf(req));
  stateCache = { at: now, state };
  return state;
}

// Simpan secret hasil pairing. Balikin 'kv' | 'file' | null (tidak bisa
// persisten -> fallback instruksi env). Setelah ini setup auto-close.
async function persistSetupSecret(secret, req) {
  if (kv.available()) {
    try {
      await kv.set(KV_SECRET_KEY, secret);
      await kv.set(KV_CLOSED_KEY, '1');
      await kv.del(KV_PENDING_KEY).catch(() => {});
      bustStateCache();
      return 'kv';
    } catch (_) { /* jatuh ke Blob/file di bawah */ }
  }
  if (blob.available(oidcOf(req))) {
    await blob.updateState(st => {
      st.totp_secret = secret;
      st.setup_closed = true;
      delete st.pending;
      return st;
    }, oidcOf(req));
    bustStateCache();
    return 'blob';
  }
  if (!process.env.VERCEL) {
    saveSecretFile(secret);
    bustStateCache();
    return 'file';
  }
  return null;
}

// Secret pending setup: di KV (expiry 10 menit) supaya confirm hanya
// menerima secret yang dibuat server; fallback in-memory di handlers.
async function savePendingSecret(secret, req) {
  if (kv.available()) { await kv.set(KV_PENDING_KEY, secret, 600); return; }
  if (blob.available(oidcOf(req))) {
    await blob.updateState(st => {
      st.pending = { secret, exp: Date.now() + 600e3 };
      return st;
    }, oidcOf(req));
  }
}
async function loadPendingSecret(req) {
  if (kv.available()) {
    try { return normalizeSecret(await kv.get(KV_PENDING_KEY)) || null; }
    catch (_) { return null; }
  }
  if (blob.available(oidcOf(req))) {
    try {
      const st = await blob.readState(oidcOf(req));
      if (st.pending && st.pending.exp > Date.now()) {
        return normalizeSecret(st.pending.secret) || null;
      }
    } catch (_) { /* abaikan */ }
  }
  return null;
}

// Versi sinkron lama (env/file saja) — dipertahankan untuk kompatibilitas.
function authState() {
  const secret = resolveSecret();
  if (secret) return { mode: 'configured', secret };
  if (process.env.ALLOW_SETUP === '1') return { mode: 'setup', secret: null };
  if (process.env.VERCEL) return { mode: 'closed', secret: null };
  if (process.env.MOCK === '1') return { mode: 'open', secret: null };
  return { mode: 'setup', secret: null };
}

// ---------- sesi: token v1.<exp>.<hmac> ----------
function sessionKey(totpSecret) {
  const material = process.env.BOARD_SECRET || `gb-session:${totpSecret}`;
  return crypto.createHash('sha256').update(material).digest();
}
function signSession(totpSecret) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const payload = `v1.${exp}`;
  const sig = crypto.createHmac('sha256', sessionKey(totpSecret))
    .update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifySession(token, totpSecret) {
  if (!token || !totpSecret) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const exp = parseInt(parts[1], 10);
  if (!exp || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = crypto.createHmac('sha256', sessionKey(totpSecret))
    .update(`v1.${parts[1]}`).digest('base64url');
  const a = Buffer.from(expected), b = Buffer.from(parts[2]);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(req) {
  const out = {};
  const raw = (req.headers && req.headers.cookie) || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function isSecureReq(req) {
  if (process.env.VERCEL) return true;
  const proto = req.headers && req.headers['x-forwarded-proto'];
  return proto === 'https';
}
function sessionCookie(token, secure) {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; ` +
    `Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}`;
}
function clearCookie(secure) {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}
function hasValidSession(req, totpSecret) {
  return verifySession(parseCookies(req)[SESSION_COOKIE], totpSecret);
}

// ---------- rate limit percobaan kode (in-memory per instance) ----------
const attempts = new Map(); // ip -> { fails, windowStart, lockedUntil }
function clientIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}
function rateStatus(ip) {
  const a = attempts.get(ip);
  if (!a) return { locked: false, fails: 0 };
  if (a.lockedUntil && Date.now() < a.lockedUntil) {
    return { locked: true, retryAfterSec: Math.ceil((a.lockedUntil - Date.now()) / 1000), fails: a.fails };
  }
  return { locked: false, fails: a.fails };
}
function recordFail(ip) {
  const now = Date.now();
  let a = attempts.get(ip);
  if (!a || now - a.windowStart > 5 * 60e3) a = { fails: 0, windowStart: now, lockedUntil: 0 };
  a.fails++;
  if (a.fails >= 5) a.lockedUntil = now + 5 * 60e3;
  attempts.set(ip, a);
  return a;
}
function recordSuccess(ip) { attempts.delete(ip); }

// Rate limit persisten via KV bila tersedia (counter per IP, jendela
// 5 menit, kunci setelah 5 gagal), fallback in-memory per instance.
const RL_WINDOW_SEC = 300;
const RL_MAX_FAILS = 5;
async function rateStatusAsync(ip, req) {
  if (kv.available()) {
    try {
      const raw = await kv.get(`gb:rl:${ip}`);
      const fails = parseInt(raw, 10) || 0;
      if (fails >= RL_MAX_FAILS) {
        const t = await kv.ttl(`gb:rl:${ip}`).catch(() => -1);
        return { locked: true, retryAfterSec: t > 0 ? t : RL_WINDOW_SEC, fails };
      }
      return { locked: false, fails };
    } catch (_) { /* jatuh ke Blob/in-memory */ }
  }
  if (blob.available(oidcOf(req))) {
    try {
      const st = await blob.readState(oidcOf(req));
      const a = st.rate && st.rate[ip];
      if (a && a.locked_until && Date.now() < a.locked_until) {
        return { locked: true, retryAfterSec: Math.ceil((a.locked_until - Date.now()) / 1000), fails: a.fails || 0 };
      }
      if (a && Date.now() - (a.window_start || 0) <= RL_WINDOW_SEC * 1000) {
        return { locked: false, fails: a.fails || 0 };
      }
      return { locked: false, fails: 0 };
    } catch (_) { /* jatuh ke in-memory */ }
  }
  return rateStatus(ip);
}
async function recordFailAsync(ip, req) {
  if (kv.available()) {
    try {
      const { count } = await kv.incrWithTtl(`gb:rl:${ip}`, RL_WINDOW_SEC);
      return { fails: count };
    } catch (_) { /* jatuh ke Blob/in-memory */ }
  }
  if (blob.available(oidcOf(req))) {
    try {
      let fails = 0;
      await blob.updateState(st => {
        const now = Date.now();
        st.rate = st.rate || {};
        // bersihkan entri kedaluwarsa supaya state tidak membengkak
        for (const k of Object.keys(st.rate)) {
          if (now - (st.rate[k].window_start || 0) > RL_WINDOW_SEC * 1000 &&
              !(st.rate[k].locked_until > now)) delete st.rate[k];
        }
        let a = st.rate[ip];
        if (!a || now - a.window_start > RL_WINDOW_SEC * 1000) {
          a = { fails: 0, window_start: now, locked_until: 0 };
        }
        a.fails++;
        if (a.fails >= RL_MAX_FAILS) a.locked_until = now + RL_WINDOW_SEC * 1000;
        st.rate[ip] = a;
        fails = a.fails;
        return st;
      }, oidcOf(req));
      return { fails };
    } catch (_) { /* jatuh ke in-memory */ }
  }
  return recordFail(ip);
}
async function recordSuccessAsync(ip, req) {
  recordSuccess(ip);
  if (kv.available()) { await kv.del(`gb:rl:${ip}`).catch(() => {}); return; }
  if (blob.available(oidcOf(req))) {
    await blob.updateState(st => {
      if (st.rate) delete st.rate[ip];
      return st;
    }, oidcOf(req)).catch(() => {});
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

module.exports = {
  SESSION_COOKIE, generateSecret, totp, verifyTotp, otpauthUrl,
  resolveSecret, saveSecretFile, authState, authStateAsync,
  persistSetupSecret, savePendingSecret, loadPendingSecret, bustStateCache,
  signSession, verifySession, parseCookies, isSecureReq,
  sessionCookie, clearCookie, hasValidSession,
  clientIp, rateStatus, recordFail, recordSuccess, sleep,
  rateStatusAsync, recordFailAsync, recordSuccessAsync,
  base32Encode, base32Decode,
};
