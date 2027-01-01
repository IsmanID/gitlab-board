// lib/wa-templates.js — penyimpanan template pesan WhatsApp
// (alpha.17, diedit dari halaman Sites lewat /api/sites yang sudah
// ada — tanpa Vercel Function baru).
//
// Hanya template custom yang disimpan; kosong/reset = tidak ada
// entri, dan kalimat bawaan alpha.16 di public/wa.js yang dipakai.
// Penyimpanan TERPISAH dari state auth, registry Sites, dan push:
// Blob private gitlab-board/wa-templates.json, fallback KV
// gb:wa_templates, lalu file data/wa-templates.json (Docker/lokal).
// Di Vercel tanpa Blob/KV: simpan error jelas, baca jatuh ke bawaan.
//
// Cache in-memory 60 detik per instance: pemeriksa berkala (cron
// push) tidak membaca Blob tiap run, dan kegagalan baca tidak
// pernah menggagalkan notifikasi — fallback-nya cache terakhir
// atau kalimat bawaan. Simpan dari editor memperbarui cache
// instance itu juga, jadi tombol Sites langsung memakai yang baru.
const fs = require('fs');
const path = require('path');
const kv = require('./kv');
const blob = require('./blob');
const wa = require('../public/wa');

const WA_TEMPLATES_PATHNAME =
  process.env.BLOB_WA_TEMPLATES_PATHNAME ||
  'gitlab-board/wa-templates.json';
const KV_WA_TEMPLATES_KEY = 'gb:wa_templates';
const CACHE_TTL_MS = 60 * 1000;

let cache = { templates: null, at: 0 };

function dataDir() {
  return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}
function oidcOf(req) {
  return (req && req.headers && req.headers['x-vercel-oidc-token']) ||
    undefined;
}
function storageMode(req) {
  if (blob.available(oidcOf(req))) return 'blob';
  if (kv.available()) return 'kv';
  if (!process.env.VERCEL) return 'file';
  return null;
}

function storageError() {
  const e = new Error('Penyimpanan template WhatsApp tidak tersedia: ' +
    'connect Blob store private atau KV store ke project Vercel.');
  e.code = 'WA_TEMPLATES_STORAGE_UNAVAILABLE';
  return e;
}

// Bentuk tersimpan: {templates: {down: '…', …}, updated_at}.
// sanitizeWaTemplates membuang kunci asing, entri rusak, dan yang
// sama persis bawaan — file/blob yang diedit tangan pun aman.
function sanitizeStored(data) {
  return wa.sanitizeWaTemplates(
    data && typeof data === 'object' ? data.templates : null);
}

async function readStored(req) {
  const mode = storageMode(req);
  if (mode === 'blob') {
    return sanitizeStored(
      await blob.readJson(WA_TEMPLATES_PATHNAME, oidcOf(req)));
  }
  if (mode === 'kv') {
    const raw = await kv.get(KV_WA_TEMPLATES_KEY);
    return sanitizeStored(raw ? JSON.parse(raw) : null);
  }
  if (mode === 'file') {
    try {
      return sanitizeStored(JSON.parse(fs.readFileSync(
        path.join(dataDir(), 'wa-templates.json'), 'utf8')));
    } catch (_) { return {}; }
  }
  throw storageError();
}

async function writeStored(req, templates) {
  const mode = storageMode(req);
  const data = {
    templates: wa.sanitizeWaTemplates(templates),
    updated_at: new Date().toISOString(),
  };
  if (mode === 'blob') {
    await blob.writeJson(WA_TEMPLATES_PATHNAME, data, oidcOf(req));
  } else if (mode === 'kv') {
    await kv.set(KV_WA_TEMPLATES_KEY, JSON.stringify(data));
  } else if (mode === 'file') {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(path.join(dataDir(), 'wa-templates.json'),
      JSON.stringify(data, null, 2), { mode: 0o600 });
  } else {
    throw storageError();
  }
  cache = { templates: data.templates, at: Date.now() };
  return data.templates;
}

// Baca dengan cache + fallback bawaan: TIDAK pernah throw. Dipakai
// GET /api/sites (editor + tombol kartu) dan pemeriksa berkala
// (wa_text push). opts.force melewati cache (mis. setelah simpan di
// instance lain); opts.now hanya buat harness tes.
async function loadWaTemplates(req, opts = {}) {
  const now = opts.now || Date.now();
  if (!opts.force && cache.templates &&
      now - cache.at < CACHE_TTL_MS) {
    return cache.templates;
  }
  try {
    const templates = await readStored(req);
    cache = { templates, at: now };
    return templates;
  } catch (_) {
    // Blob/KV/file gagal: pakai cache terakhir bila ada, selain itu
    // {} = semua kalimat bawaan alpha.16. Notifikasi tidak boleh
    // gagal hanya karena template tidak terbaca.
    return cache.templates || {};
  }
}

// Template yang sedang ter-cache tanpa membaca penyimpanan (buat
// payload mutasi Sites lain supaya editor tidak kehilangan data).
function cachedWaTemplates() {
  return cache.templates || {};
}

// Validasi kiriman editor sebelum simpan: semua kunci dikenal
// divalidasi satu-satu; satu saja tidak valid = seluruh simpan
// ditolak dengan pesan per jenis, tidak ada simpan separuh.
// Balikin {templates} siap simpan atau {error, field}.
function validateWaTemplatesInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Template harus berupa objek per jenis pesan.' };
  }
  const out = {};
  for (const key of wa.WA_TEMPLATE_KEYS) {
    if (!(key in input)) continue;
    const v = wa.validateWaTemplate(input[key]);
    if (!v.ok) return { error: v.error, field: key };
    if (v.value && v.value !== wa.WA_DEFAULT_TEMPLATES[key]) {
      out[key] = v.value;
    }
  }
  return { templates: out };
}

async function saveWaTemplates(req, input) {
  const checked = validateWaTemplatesInput(input);
  if (checked.error) {
    const e = new Error(checked.error);
    e.code = 'WA_TEMPLATE_INVALID';
    e.field = checked.field || null;
    throw e;
  }
  return writeStored(req, checked.templates);
}

// Reset = simpan peta kosong (semua jenis kembali ke bawaan).
async function resetWaTemplates(req) {
  return writeStored(req, {});
}

// Hanya buat harness tes: kosongkan cache antar skenario.
function _resetCacheForTest() {
  cache = { templates: null, at: 0 };
}

module.exports = {
  WA_TEMPLATES_PATHNAME, KV_WA_TEMPLATES_KEY, CACHE_TTL_MS,
  storageMode, loadWaTemplates, cachedWaTemplates,
  validateWaTemplatesInput, saveWaTemplates, resetWaTemplates,
  _resetCacheForTest,
};
