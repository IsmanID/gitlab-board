// lib/auth.js — autentikasi TOTP (RFC 6238) + sesi cookie bertanda tangan HMAC.
// Dipakai server.js (Docker) dan Vercel Functions (api/*.js).
// Middleware Edge (middleware.js) memverifikasi token yang sama via WebCrypto.
//
// Env:
//   TOTP_SECRET   secret base32 dari setup awal (wajib di Vercel)
//   BOARD_SECRET  opsional, kunci tanda tangan sesi (default: turunan TOTP_SECRET)
//   ALLOW_SETUP   "1" untuk mengaktifkan halaman setup (deploy awal saja)
//   BOARD_ACCOUNT opsional, label akun di authenticator (default "mot")
//   DATA_DIR      opsional, folder simpan secret mode Docker (default ./data)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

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

// mode: configured (ada secret) | setup (setup awal aktif) |
//       open (demo lokal MOCK tanpa secret) | closed (fail-closed)
function authState() {
  const secret = resolveSecret();
  if (secret) return { mode: 'configured', secret };
  if (process.env.ALLOW_SETUP === '1') return { mode: 'setup', secret: null };
  if (process.env.VERCEL) return { mode: 'closed', secret: null };
  if (process.env.MOCK === '1') return { mode: 'open', secret: null };
  return { mode: 'setup', secret: null }; // Docker/lokal tanpa secret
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
const sleep = ms => new Promise(r => setTimeout(r, ms));

module.exports = {
  SESSION_COOKIE, generateSecret, totp, verifyTotp, otpauthUrl,
  resolveSecret, saveSecretFile, authState,
  signSession, verifySession, parseCookies, isSecureReq,
  sessionCookie, clearCookie, hasValidSession,
  clientIp, rateStatus, recordFail, recordSuccess, sleep,
  base32Encode, base32Decode,
};
