// lib/blob.js — klien Vercel Blob REST via fetch bawaan, tanpa dependency.
// State auth disimpan sebagai SATU blob PRIVATE (gitlab-board/state.json):
// { totp_secret, setup_closed, pending:{secret,exp}, rate:{ip:{...}} }.
// Blob private wajib: URL *.private.blob.vercel-storage.com hanya bisa
// dibaca dengan token — secret tidak pernah ditaruh di blob public.
//
// Kredensial (urutan SDK @vercel/blob):
//   1. OIDC: header x-vercel-oidc-token / env VERCEL_OIDC_TOKEN + BLOB_STORE_ID
//   2. BLOB_READ_WRITE_TOKEN (store id ter-parse dari token)
// Protokol mengikuti SDK resmi: PUT https://vercel.com/api/blob/?pathname=…
// header x-vercel-blob-access: private, x-api-version, x-vercel-blob-store-id;
// baca GET https://<store>.private.blob.vercel-storage.com/<pathname>?cache=0
// (cache=0 = bypass CDN, pairing langsung terasa, setup tidak terlihat
// terbuka gara-gara cache).
const API_VERSION = '13';
const STATE_PATHNAME = process.env.BLOB_STATE_PATHNAME || 'gitlab-board/state.json';

function normalizeStoreId(id) {
  const s = String(id || '').trim();
  return s.startsWith('store_') ? s.slice('store_'.length) : s;
}
function storeIdFromRwToken(token) {
  return String(token || '').split('_')[3] || '';
}

// oidcToken: dari header request (x-vercel-oidc-token) bila ada.
function config(oidcToken) {
  const oidc = String(oidcToken || process.env.VERCEL_OIDC_TOKEN || '').trim();
  const envStore = normalizeStoreId(process.env.BLOB_STORE_ID);
  if (oidc && envStore) return { token: oidc, storeId: envStore, kind: 'oidc' };
  const rw = String(process.env.BLOB_READ_WRITE_TOKEN || '').trim();
  if (rw) {
    const storeId = envStore || storeIdFromRwToken(rw);
    if (storeId) return { token: rw, storeId, kind: 'readWrite' };
  }
  if (oidc && !envStore) return null; // OIDC tanpa store id tidak bisa dipakai
  return null;
}

function available(oidcToken) { return !!config(oidcToken); }

function apiUrl() {
  return (process.env.VERCEL_BLOB_API_URL || 'https://vercel.com/api/blob')
    .replace(/\/+$/, '');
}
function readUrl(cfg, pathname) {
  const base = process.env.GB_BLOB_READ_BASE ||
    `https://${cfg.storeId}.private.blob.vercel-storage.com`;
  return `${base.replace(/\/+$/, '')}/${pathname}?cache=0`;
}

async function timedFetch(url, init) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

// Baca JSON private per pathname. Blob belum ada (404) = {} kosong.
// Error lain dilempar supaya pemanggil fail-closed, bukan menganggap
// data belum ada. State auth dan registry WordPress memakai pathname
// berbeda (gitlab-board/state.json vs gitlab-board/wp.json) dan tidak
// pernah saling menimpa.
async function readJson(pathname, oidcToken) {
  const cfg = config(oidcToken);
  if (!cfg) throw new Error('Blob tidak terkonfigurasi');
  const res = await timedFetch(readUrl(cfg, pathname), {
    method: 'GET',
    headers: { Authorization: `Bearer ${cfg.token}` },
  });
  if (res.status === 404) return {};
  if (!res.ok) throw new Error(`Blob read error: ${res.status}`);
  const data = await res.json().catch(() => null);
  if (!data || typeof data !== 'object') throw new Error('Blob JSON tidak valid');
  return data;
}

async function readState(oidcToken) {
  return readJson(STATE_PATHNAME, oidcToken);
}

async function writeJson(pathname, data, oidcToken) {
  const cfg = config(oidcToken);
  if (!cfg) throw new Error('Blob tidak terkonfigurasi');
  const params = new URLSearchParams({ pathname });
  const res = await timedFetch(`${apiUrl()}/?${params.toString()}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'x-api-version': API_VERSION,
      'x-vercel-blob-store-id': cfg.storeId,
      'x-vercel-blob-access': 'private',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-cache-control-max-age': '0',
      'x-content-type': 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Blob write error: ${res.status} ${detail.slice(0, 200)}`);
  }
  return res.json().catch(() => ({}));
}

async function writeState(state, oidcToken) {
  return writeJson(STATE_PATHNAME, state, oidcToken);
}

// Read-modify-write best-effort (Blob bukan KV: tidak atomik; cukup untuk
// state auth satu user + counter rate limit perkiraan).
async function updateState(mutator, oidcToken) {
  const state = await readState(oidcToken);
  const next = (await mutator(state)) || state;
  await writeState(next, oidcToken);
  return next;
}

module.exports = {
  available, readJson, writeJson, readState, writeState, updateState,
  STATE_PATHNAME,
};
