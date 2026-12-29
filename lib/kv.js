// lib/kv.js — klien Upstash Redis REST (Vercel KV) via fetch bawaan,
// tanpa dependency. Dipakai menyimpan secret TOTP hasil pairing supaya
// setup auto-close permanen tanpa ritual copy env + redeploy.
//
// Env (salah satu pasangan):
//   KV_REST_API_URL + KV_REST_API_TOKEN            (Vercel KV)
//   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (Upstash langsung)
// Kalau env tidak ada, available() false dan pemanggil memakai fallback lama.
function config() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return { url: String(url).replace(/\/+$/, ''), token };
}

function available() { return !!config(); }

async function command(args) {
  const cfg = config();
  if (!cfg) throw new Error('KV tidak terkonfigurasi');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.error) {
      throw new Error(`KV error: ${(data && data.error) || res.status}`);
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

async function get(key) {
  const v = await command(['GET', key]);
  return v === undefined ? null : v;
}

async function set(key, value, exSec) {
  const args = ['SET', key, String(value)];
  if (exSec) args.push('EX', String(exSec));
  return command(args);
}

async function del(key) { return command(['DEL', key]); }

// INCR + pasang expiry hanya saat counter baru lahir. Balikin {count, ttl}.
async function incrWithTtl(key, windowSec) {
  const count = await command(['INCR', key]);
  let ttl = await command(['TTL', key]);
  if (ttl === -1) { // belum ada expiry
    await command(['EXPIRE', key, String(windowSec)]);
    ttl = windowSec;
  }
  return { count, ttl: ttl > 0 ? ttl : windowSec };
}

async function ttl(key) { return command(['TTL', key]); }

module.exports = { available, get, set, del, incrWithTtl, ttl };
