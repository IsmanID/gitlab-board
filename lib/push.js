// lib/push.js — Web Push standar (VAPID RFC 8292 + enkripsi payload
// RFC 8291 aes128gcm) tanpa dependency, murni Node crypto. Jalan di
// Vercel serverless maupun Docker.
//
// Env:
//   VAPID_PUBLIC_KEY   kunci publik P-256 uncompressed (65 byte) base64url
//   VAPID_PRIVATE_KEY  skalar privat P-256 (32 byte) base64url — RAHASIA,
//                      tidak pernah dikirim ke frontend/log
//   VAPID_SUBJECT      kontak aplikasi: "mailto:…" atau URL https
//   CRON_SECRET        secret pemicu /api/cron/check (di handlers.js)
//
// Subscription per perangkat disimpan TERPISAH dari state auth dan
// registry Sites: Blob private gitlab-board/push.json, state diff
// pemeriksa berkala di gitlab-board/push-state.json. Fallback KV
// (gb:push_subs / gb:push_state), lalu file data/push*.json (Docker).
// Di Vercel tanpa Blob/KV: error jelas, bukan in-memory yang hilang.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const kv = require('./kv');
const blob = require('./blob');
const wp = require('./wp');

const PUSH_PATHNAME = process.env.BLOB_PUSH_PATHNAME || 'gitlab-board/push.json';
const PUSH_STATE_PATHNAME =
  process.env.BLOB_PUSH_STATE_PATHNAME || 'gitlab-board/push-state.json';
const KV_SUBS_KEY = 'gb:push_subs';
const KV_STATE_KEY = 'gb:push_state';
const MAX_SUBSCRIPTIONS = 20;
const RECORD_SIZE = 4096; // rs aes128gcm; payload kita jauh di bawah ini

// ---------- base64url ----------
function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}
function b64urlDecode(str) {
  return Buffer.from(String(str || ''), 'base64url');
}

// ---------- VAPID ----------
function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const pub = publicKey.export({ format: 'jwk' });
  const priv = privateKey.export({ format: 'jwk' });
  const raw = Buffer.concat([
    Buffer.from([0x04]), b64urlDecode(pub.x), b64urlDecode(pub.y),
  ]);
  return { publicKey: b64url(raw), privateKey: priv.d };
}

// Dibaca per panggilan (bukan saat modul dimuat) supaya harness test
// bisa mengganti env. Null bila belum dikonfigurasi / format salah.
function vapidConfig() {
  const publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = String(process.env.VAPID_SUBJECT || '').trim();
  if (!publicKey || !privateKey || !subject) return null;
  const raw = b64urlDecode(publicKey);
  if (raw.length !== 65 || raw[0] !== 0x04) return null;
  if (b64urlDecode(privateKey).length !== 32) return null;
  if (!/^(mailto:|https:\/\/)/.test(subject)) return null;
  return { publicKey, privateKey, subject };
}

function vapidPrivateKeyObject(cfg) {
  const raw = b64urlDecode(cfg.publicKey);
  return crypto.createPrivateKey({
    key: {
      kty: 'EC', crv: 'P-256',
      x: b64url(raw.subarray(1, 33)),
      y: b64url(raw.subarray(33, 65)),
      d: cfg.privateKey,
    },
    format: 'jwk',
  });
}

// JWT ES256 per audience (origin push service), cache sampai <1 jam
// sebelum kedaluwarsa (exp = +12 jam, batas RFC 8292 adalah 24 jam).
const jwtCache = new Map();
function vapidJwt(cfg, audience, nowMs = Date.now()) {
  const cacheKey = `${cfg.publicKey}|${audience}`;
  const hit = jwtCache.get(cacheKey);
  if (hit && hit.exp * 1000 - nowMs > 3600e3) return hit.token;
  const exp = Math.floor(nowMs / 1000) + 12 * 3600;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(JSON.stringify({
    aud: audience, exp, sub: cfg.subject,
  }));
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: vapidPrivateKeyObject(cfg),
    dsaEncoding: 'ieee-p1363', // JOSE butuh r||s mentah, bukan DER
  });
  const token = `${signingInput}.${b64url(signature)}`;
  jwtCache.set(cacheKey, { token, exp });
  return token;
}

// ---------- enkripsi payload RFC 8291 (aes128gcm, satu record) ----------
// opts.ephemeralPrivateKey (Buffer 32) + opts.salt (Buffer 16) hanya
// untuk harness vektor RFC; produksi selalu acak.
function encryptPayload(subscription, plaintext, opts = {}) {
  const uaPublic = b64urlDecode(subscription.keys.p256dh);
  const authSecret = b64urlDecode(subscription.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('kunci p256dh subscription tidak valid');
  }
  if (authSecret.length < 16) {
    throw new Error('auth secret subscription tidak valid');
  }
  const ecdh = crypto.createECDH('prime256v1');
  if (opts.ephemeralPrivateKey) ecdh.setPrivateKey(opts.ephemeralPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(); // uncompressed 65 byte
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  // IKM = HKDF(salt=auth_secret, IKM=ecdh_secret, info=key_info, 32)
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info', 'ascii'), Buffer.from([0]),
    uaPublic, asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync(
    'sha256', ecdhSecret, authSecret, keyInfo, 32));

  const salt = opts.salt || crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt,
    Buffer.concat([
      Buffer.from('Content-Encoding: aes128gcm', 'ascii'), Buffer.from([0]),
    ]), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt,
    Buffer.concat([
      Buffer.from('Content-Encoding: nonce', 'ascii'), Buffer.from([0]),
    ]), 12));

  const plain = Buffer.isBuffer(plaintext)
    ? plaintext : Buffer.from(String(plaintext), 'utf8');
  if (plain.length + 1 + 16 > RECORD_SIZE) {
    throw new Error('payload push terlalu besar');
  }
  // Record tunggal: plaintext || delimiter 0x02 (RFC 8188).
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([plain, Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, ciphertext]);
}

// ---------- validasi subscription ----------
function validateSubscription(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('Subscription kosong');
  }
  const endpoint = String(input.endpoint || '').trim();
  let url;
  try { url = new URL(endpoint); } catch (_) {
    throw new Error('Endpoint subscription tidak valid');
  }
  // Push service selalu https publik; tolak kredensial + host privat
  // supaya endpoint tidak bisa dipakai SSRF dari sesi yang bocor.
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Endpoint subscription harus https tanpa kredensial');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host.includes('.') && !net.isIP(host)) {
    throw new Error('Endpoint subscription tidak valid');
  }
  if (net.isIP(host) && wp.isPrivateIp(host)) {
    throw new Error('Endpoint subscription tidak publik ditolak');
  }
  if (endpoint.length > 2048) throw new Error('Endpoint terlalu panjang');
  const keys = input.keys || {};
  const p256dh = String(keys.p256dh || '');
  const auth = String(keys.auth || '');
  const pub = b64urlDecode(p256dh);
  if (pub.length !== 65 || pub[0] !== 0x04) {
    throw new Error('Kunci p256dh tidak valid');
  }
  if (b64urlDecode(auth).length < 16) {
    throw new Error('Kunci auth tidak valid');
  }
  return { endpoint, keys: { p256dh, auth } };
}

// ---------- kirim push ----------
// Balikin {status, ok, gone}: gone = 404/410 (subscription mati,
// wajib dihapus). Error jaringan = status 0, bukan gone.
async function sendPush(subscription, payload, opts = {}) {
  const cfg = opts.vapid || vapidConfig();
  if (!cfg) throw new Error('VAPID belum dikonfigurasi di server');
  const body = encryptPayload(subscription, JSON.stringify(payload));
  const audience = new URL(subscription.endpoint).origin;
  const fetchImpl = opts.fetchImpl || fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 10000);
  try {
    const res = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `vapid t=${vapidJwt(cfg, audience)}, k=${cfg.publicKey}`,
        TTL: String(opts.ttl == null ? 3600 : opts.ttl),
        Urgency: opts.urgency || 'normal',
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(body.length),
      },
      body,
      signal: ctrl.signal,
      redirect: 'error',
    });
    // Konsumsi body supaya koneksi bisa dipakai ulang; isinya tidak
    // pernah ditampilkan (bisa memuat detail endpoint).
    if (res && typeof res.text === 'function') {
      await res.text().catch(() => '');
    }
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      gone: res.status === 404 || res.status === 410,
    };
  } catch (e) {
    return { status: 0, ok: false, gone: false, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

// Kirim satu notifikasi ke semua subscription (pool 5).
async function sendToAll(subscriptions, payload, opts = {}) {
  const goneEndpoints = [];
  let sent = 0;
  let failed = 0;
  let i = 0;
  const workers = Array.from(
    { length: Math.min(5, subscriptions.length) }, async () => {
      while (i < subscriptions.length) {
        const sub = subscriptions[i++];
        const out = await sendPush(sub, payload, opts);
        if (out.ok) sent++;
        else if (out.gone) goneEndpoints.push(sub.endpoint);
        else failed++;
      }
    });
  await Promise.all(workers);
  return { sent, failed, goneEndpoints };
}

// ---------- penyimpanan subscription + state diff ----------
function dataDir() {
  return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}
function oidcOf(req) {
  return (req && req.headers && req.headers['x-vercel-oidc-token']) || undefined;
}
function storageMode(req) {
  if (blob.available(oidcOf(req))) return 'blob';
  if (kv.available()) return 'kv';
  if (!process.env.VERCEL) return 'file';
  return null;
}

function sanitizeSubscriptions(data) {
  const list = data && Array.isArray(data.subscriptions)
    ? data.subscriptions : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    try {
      const sub = validateSubscription(item);
      if (seen.has(sub.endpoint)) continue;
      seen.add(sub.endpoint);
      out.push({
        ...sub,
        created_at: (item && item.created_at) || null,
        last_seen_at: (item && item.last_seen_at) || null,
      });
    } catch (_) { /* entri rusak dibuang, bukan menggagalkan semua */ }
  }
  return { subscriptions: out.slice(-MAX_SUBSCRIPTIONS) };
}

async function readStore(req, kind) {
  const mode = storageMode(req);
  if (mode === 'blob') {
    return blob.readJson(
      kind === 'subs' ? PUSH_PATHNAME : PUSH_STATE_PATHNAME, oidcOf(req));
  }
  if (mode === 'kv') {
    const raw = await kv.get(kind === 'subs' ? KV_SUBS_KEY : KV_STATE_KEY);
    return raw ? JSON.parse(raw) : {};
  }
  if (mode === 'file') {
    const file = path.join(dataDir(),
      kind === 'subs' ? 'push.json' : 'push-state.json');
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (_) { return {}; }
  }
  const e = new Error('Penyimpanan push tidak tersedia: connect Blob ' +
    'store private atau KV store ke project Vercel.');
  e.code = 'PUSH_STORAGE_UNAVAILABLE';
  throw e;
}

async function writeStore(req, kind, data) {
  const mode = storageMode(req);
  if (mode === 'blob') {
    await blob.writeJson(
      kind === 'subs' ? PUSH_PATHNAME : PUSH_STATE_PATHNAME, data, oidcOf(req));
    return mode;
  }
  if (mode === 'kv') {
    await kv.set(kind === 'subs' ? KV_SUBS_KEY : KV_STATE_KEY,
      JSON.stringify(data));
    return mode;
  }
  if (mode === 'file') {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(path.join(dataDir(),
      kind === 'subs' ? 'push.json' : 'push-state.json'),
      JSON.stringify(data, null, 2), { mode: 0o600 });
    return mode;
  }
  const e = new Error('Penyimpanan push tidak tersedia.');
  e.code = 'PUSH_STORAGE_UNAVAILABLE';
  throw e;
}

async function loadSubscriptions(req) {
  return sanitizeSubscriptions(await readStore(req, 'subs'));
}
async function saveSubscriptions(req, data) {
  return writeStore(req, 'subs', sanitizeSubscriptions(data));
}
async function loadCheckState(req) {
  const data = await readStore(req, 'state');
  return data && typeof data === 'object' ? data : {};
}
async function saveCheckState(req, state) {
  return writeStore(req, 'state', state);
}

module.exports = {
  PUSH_PATHNAME, PUSH_STATE_PATHNAME, MAX_SUBSCRIPTIONS,
  b64url, b64urlDecode, generateVapidKeys, vapidConfig, vapidJwt,
  encryptPayload, validateSubscription, sendPush, sendToAll,
  storageMode, sanitizeSubscriptions,
  loadSubscriptions, saveSubscriptions, loadCheckState, saveCheckState,
};
