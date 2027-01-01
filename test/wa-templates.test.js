// Harness template pesan WhatsApp (alpha.17): editor Sites,
// validasi, pratinjau, simpan/reset lewat /api/sites, kalimat
// custom di tombol Sites + wa_text push, fallback bawaan alpha.16.
// Jalan: npm test (node --test, tanpa dependency).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.MOCK = '1'; // authGate terbuka buat harness handler
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
delete process.env.BLOB_STORE_ID;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-wa-tpl-'));
process.env.DATA_DIR = DATA_DIR;

const wa = require('../public/wa');
const monitor = require('../lib/monitor');
const waTemplates = require('../lib/wa-templates');
const handlers = require('../lib/handlers');

const AT = '2026-12-31T17:09:00Z'; // 2027-01-01 00.09 WIB
const site = (last, extra = {}) => ({
  name: 'Contoh', url: 'https://contoh.id/', disabled: false,
  last, ...extra,
});

test('kosong/reset = kalimat bawaan alpha.16 persis, semua jenis', () => {
  const cases = [
    [site({ up: false, http_status: 500, checked_at: AT }),
      '⚠️ contoh.id down (HTTP 500), dicek 00.09 WIB. Tolong dicek ya.'],
    [site({ up: false, http_status: null, error: 'Timeout',
      checked_at: AT }),
      '⚠️ contoh.id down (timeout), dicek 00.09 WIB. Tolong dicek ya.'],
    [site({ up: true, http_status: 200, ssl_days_left: 90,
      checked_at: AT }),
      '✅ contoh.id normal (HTTP 200), dicek 00.09 WIB.'],
    [site({ up: true, http_status: 200, ssl_days_left: 3,
      checked_at: AT }),
      '⚠️ SSL contoh.id tinggal 3 hari, tolong diperpanjang ya.'],
    [site({ up: true, http_status: 200, ssl_days_left: -2,
      checked_at: AT }),
      '⚠️ SSL contoh.id sudah kedaluwarsa 2 hari lalu, ' +
      'tolong diperpanjang ya.'],
    [site(null), 'Info: contoh.id belum ada hasil cek terakhir.'],
    [site({ up: false, http_status: 500, checked_at: AT },
      { disabled: true }),
      'Info: contoh.id nonaktif di monitoring, tidak dicek.'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(wa.waText(input, { templates: {} }), expected);
    // Template sama persis bawaan juga jatuh ke pembentuk bawaan
    // (varian timeout/SSL kedaluwarsa tidak hilang).
    assert.equal(wa.waText(input, {
      templates: { ...wa.WA_DEFAULT_TEMPLATES },
    }), expected);
  }
  assert.equal(wa.waText(
    site({ up: true, http_status: 200, checked_at: AT }),
    { kind: 'recovered', templates: {} }),
    '✅ contoh.id pulih (HTTP 200), dicek 00.09 WIB.');
  const many = ['a.id', 'b.id', 'c.id', 'd.id', 'e.id']
    .map(h => ({ name: h, url: `https://${h}/` }));
  assert.equal(wa.waAggregateText('down', many, {}),
    '⚠️ 5 situs down: a.id, b.id, c.id, +2 lainnya. Tolong dicek ya.');
  assert.equal(wa.waAggregateText('recovered', many.slice(0, 4), {}),
    '✅ 4 situs pulih: a.id, b.id, c.id, +1 lainnya.');
  assert.equal(wa.waAggregateText('ssl', many.slice(0, 4), {}),
    '⚠️ SSL <7 hari di 4 situs: a.id, b.id, c.id, +1 lainnya, ' +
    'tolong diperpanjang ya.');
});

test('template custom per jenis + placeholder terisi', () => {
  const templates = {
    down: 'Halo tim, {domain} lagi down ({http}) jam {waktu}.',
    up: '{domain} aman ({http}) {waktu}.',
    recovered: '{domain} sudah pulih ({http}) {waktu}.',
    ssl: 'SSL {domain} sisa {ssl_hari} hari, perpanjang ya.',
    unchecked: '{domain} belum pernah dicek.',
    disabled: '{domain} lagi nonaktif, abaikan.',
    agg_down: '{jumlah} situs tumbang: {daftar}.',
    agg_recovered: '{jumlah} situs balik: {daftar}.',
    agg_ssl: 'SSL mepet di {jumlah} situs: {daftar}.',
  };
  assert.equal(wa.waText(
    site({ up: false, http_status: 503, checked_at: AT }),
    { templates }),
    'Halo tim, contoh.id lagi down (HTTP 503) jam 00.09 WIB.');
  // Down tanpa HTTP: {http} = sebab singkat, bukan error mentah.
  assert.equal(wa.waText(
    site({ up: false, http_status: null, error: 'Timeout 6s',
      checked_at: AT }), { templates }),
    'Halo tim, contoh.id lagi down (timeout) jam 00.09 WIB.');
  assert.equal(wa.waText(
    site({ up: true, http_status: 200, ssl_days_left: 90,
      checked_at: AT }), { templates }),
    'contoh.id aman (HTTP 200) 00.09 WIB.');
  assert.equal(wa.waText(
    site({ up: true, http_status: 200, checked_at: AT }),
    { kind: 'recovered', templates }),
    'contoh.id sudah pulih (HTTP 200) 00.09 WIB.');
  assert.equal(wa.waText(
    site({ up: true, http_status: 200, ssl_days_left: 5,
      checked_at: AT }), { templates }),
    'SSL contoh.id sisa 5 hari, perpanjang ya.');
  assert.equal(wa.waText(site(null), { templates }),
    'contoh.id belum pernah dicek.');
  assert.equal(wa.waText(site(null, { disabled: true }), { templates }),
    'contoh.id lagi nonaktif, abaikan.');
  const many = ['a.id', 'b.id', 'c.id', 'd.id', 'e.id']
    .map(h => ({ name: h, url: `https://${h}/` }));
  assert.equal(wa.waAggregateText('down', many, templates),
    '5 situs tumbang: a.id, b.id, c.id, +2 lainnya.');
  assert.equal(wa.waAggregateText('recovered', many, templates),
    '5 situs balik: a.id, b.id, c.id, +2 lainnya.');
  assert.equal(wa.waAggregateText('ssl', many, templates),
    'SSL mepet di 5 situs: a.id, b.id, c.id, +2 lainnya.');
  // Hasil custom selalu lolos validasi SW/forward (satu baris ≤300).
  for (const text of [
    wa.waText(site({ up: false, http_status: 500, checked_at: AT }),
      { templates }),
    wa.waAggregateText('down', many, templates),
  ]) assert.equal(wa.validWaText(text), text);
});

test('placeholder tak dikenal dibiarkan + terdeteksi buat ditandai', () => {
  const tpl = '{domain} down, hubungi {pic} ya.';
  assert.deepEqual(wa.unknownPlaceholders(tpl), ['pic']);
  assert.deepEqual(wa.unknownPlaceholders('{domain} {http}'), []);
  assert.equal(wa.waText(
    site({ up: false, http_status: 500, checked_at: AT }),
    { templates: { down: tpl } }),
    'contoh.id down, hubungi {pic} ya.');
  // Pratinjau editor memakai data contoh + placeholder asing utuh.
  assert.equal(wa.waTemplateSample('down', tpl),
    'contoh.id down, hubungi {pic} ya.');
  assert.equal(wa.waTemplateSample('down', ''),
    '⚠️ contoh.id down (HTTP 500), dicek 14.05 WIB. Tolong dicek ya.');
  assert.equal(wa.waTemplateSample('agg_ssl', ''),
    '⚠️ SSL <7 hari di 5 situs: a.id, b.id, c.id, +2 lainnya, ' +
    'tolong diperpanjang ya.');
});

test('validasi: satu baris, maks 300, tanpa skema URL/token', () => {
  assert.equal(wa.validateWaTemplate('').ok, true);
  assert.equal(wa.validateWaTemplate('  {domain} down  ').value,
    '{domain} down');
  assert.equal(wa.validateWaTemplate(
    ('kata '.repeat(60)).trim()).ok, true); // tepat 299, kata biasa
  for (const rusak of [
    'baris satu\nbaris dua',
    'x'.repeat(301),
    'cek https://contoh.id/status ya',
    'whatsapp://send?text=halo',
    'javascript:alert(1)',
    'token=abc123',
    'api_key: rahasia',
    'kode ' + 'A'.repeat(40),
  ]) {
    const v = wa.validateWaTemplate(rusak);
    assert.equal(v.ok, false, rusak);
    assert.ok(v.error, rusak);
  }
  // Sanitasi peta: kunci asing + rusak + sama-bawaan dibuang,
  // custom valid dipertahankan (sudah trim).
  assert.deepEqual(wa.sanitizeWaTemplates({
    down: '  {domain} tumbang  ',
    up: wa.WA_DEFAULT_TEMPLATES.up,
    ssl: 'https://jahat.example',
    asing: '{domain} halo',
    unchecked: '',
  }), { down: '{domain} tumbang' });
  assert.deepEqual(wa.sanitizeWaTemplates(null), {});
  assert.deepEqual(wa.sanitizeWaTemplates('bukan objek'), {});
});

test('bawaan semua jenis lolos validasi sendiri + edit kecil valid', () => {
  // alpha.18: default (emoji, placeholder, tanda baca, "<7") tidak
  // boleh gagal validasinya sendiri — itu akan mengunci Simpan
  // sejak editor dibuka. Edit kecil apa pun tetap valid.
  for (const key of wa.WA_TEMPLATE_KEYS) {
    const def = wa.WA_DEFAULT_TEMPLATES[key];
    const v = wa.validateWaTemplate(def);
    assert.equal(v.ok, true, key + ': ' + v.error);
    assert.deepEqual(v.unknown, [], key);
    for (const edited of [
      def + ' Makasih.',
      def.replace(/\.$/, '!'),
      'Halo tim, ' + def.charAt(0).toLowerCase() + def.slice(1),
      '',
    ]) {
      assert.equal(wa.validateWaTemplate(edited).ok, true,
        key + ' edit: ' + edited);
    }
  }
});

test('editor alpha.18: Simpan tidak dikunci wpBusy, alasan tampil', () => {
  const root = path.join(__dirname, '..');
  const page = fs.readFileSync(
    path.join(root, 'public', 'index.html'), 'utf8');
  // Akar bug alpha.17: Simpan/Reset dikunci wpBusy (auto-check
  // situs lama) dan tidak di-refresh sesudah sibuk lepas, jadi
  // badge Diubah tapi tombol mati terus. Sekarang hanya validasi
  // + simpan/reset template sendiri (waTplBusy) yang mengunci.
  assert.match(page,
    /\$\('waTplSave'\)\.disabled = invalid\.length > 0 \|\| waTplBusy;/);
  assert.match(page, /\$\('waTplResetAll'\)\.disabled = waTplBusy;/);
  assert.doesNotMatch(page, /waTplSave'\)\.disabled = [^;]*wpBusy/);
  assert.doesNotMatch(page, /waTplResetAll'\)\.disabled = [^;]*wpBusy/);
  // Klik saat cek situs jalan antre lalu terkirim, bukan hilang.
  assert.match(page, /waTplRunWhenIdle/);
  assert.match(page, /Menunggu cek situs selesai, lalu template langsung/);
  // Invalid: alasan + nama jenisnya di dekat tombol (waTplState),
  // bukan cuma error di kolom yang bisa jauh dari tombol.
  assert.match(page, /'Belum bisa disimpan — ' \+ invalid\.join/);
  assert.match(page, /id="waTplState" role="status"/);
  // wpMutate selesai -> editor di-refresh (anti nyangkut disabled).
  const iMutate = page.indexOf('async function wpMutate');
  const mutate = page.slice(iMutate, iMutate + 700);
  assert.match(mutate, /wpBusy = false;[\s\S]*refreshWaTplState\(\);/);
});

test('push wa_text custom: satuan + agregat lewat monitor', () => {
  const templates = {
    down: 'Tolong cek {domain} ({http}) {waktu}.',
    agg_down: '{jumlah} situs down bareng: {daftar}.',
  };
  const evSite = ref => ({
    type: 'site_down', ref, name: ref, detail: `${ref}.id`,
    url: '/sites',
    site: { name: ref, url: `https://${ref}.id/`,
      last: { up: false, http_status: 500, checked_at: AT } },
    checked_at: AT,
  });
  const single = monitor.toNotifications([evSite('a')], templates)[0];
  assert.equal(single.wa_text, 'Tolong cek a.id (HTTP 500) 00.09 WIB.');
  const many = monitor.toNotifications(
    ['a', 'b', 'c', 'd'].map(evSite), templates)[0];
  assert.equal(many.wa_text,
    '4 situs down bareng: a.id, b.id, c.id, +1 lainnya.');
  // Tanpa template: bawaan alpha.16.
  assert.equal(monitor.toNotifications([evSite('a')])[0].wa_text,
    '⚠️ a.id down (HTTP 500), dicek 00.09 WIB. Tolong dicek ya.');
});

test('simpan/reset lewat /api/sites + payload editor', async () => {
  waTemplates._resetCacheForTest();
  const req = (method, body) => ({
    method, headers: {}, query: {}, body: body || {},
  });

  let out = await handlers.handleSites(req('GET'));
  assert.equal(out.status, 200);
  assert.deepEqual(out.json.wa_templates, {});
  assert.equal(out.json.wa_template_defaults.down,
    wa.WA_DEFAULT_TEMPLATES.down);

  out = await handlers.handleSites(req('POST', {
    action: 'wa_templates_save',
    templates: {
      down: 'Halo, {domain} down ({http}) {waktu}.',
      up: wa.WA_DEFAULT_TEMPLATES.up, // sama bawaan = tidak disimpan
      ssl: '',
    },
  }));
  assert.equal(out.status, 200);
  assert.deepEqual(out.json.wa_templates,
    { down: 'Halo, {domain} down ({http}) {waktu}.' });
  // File penyimpanan lokal (mode Docker) benar-benar tertulis.
  const stored = JSON.parse(fs.readFileSync(
    path.join(DATA_DIR, 'wa-templates.json'), 'utf8'));
  assert.deepEqual(stored.templates, out.json.wa_templates);

  // GET berikutnya membawa custom tersimpan buat editor + tombol.
  out = await handlers.handleSites(req('GET'));
  assert.deepEqual(out.json.wa_templates,
    { down: 'Halo, {domain} down ({http}) {waktu}.' });

  // Validasi server: satu jenis rusak = seluruh simpan ditolak,
  // template lama tidak tertimpa separuh.
  out = await handlers.handleSites(req('POST', {
    action: 'wa_templates_save',
    templates: { down: 'cek https://jahat.example' },
  }));
  assert.equal(out.status, 400);
  assert.equal(out.json.error, 'invalid_wa_template');
  assert.equal(out.json.field, 'down');
  out = await handlers.handleSites(req('GET'));
  assert.deepEqual(out.json.wa_templates,
    { down: 'Halo, {domain} down ({http}) {waktu}.' });

  // Reset: semua kembali bawaan.
  out = await handlers.handleSites(req('POST',
    { action: 'wa_templates_reset' }));
  assert.equal(out.status, 200);
  assert.deepEqual(out.json.wa_templates, {});
});

test('monitor cache + fallback bawaan bila penyimpanan gagal', async () => {
  waTemplates._resetCacheForTest();
  const req = { headers: {} };
  await waTemplates.saveWaTemplates(req,
    { down: '{domain} tumbang {waktu}.' });
  // Cache: baca berikutnya tidak menyentuh file (file dihapus pun
  // cache 60 detik tetap melayani cron).
  fs.rmSync(path.join(DATA_DIR, 'wa-templates.json'));
  assert.deepEqual(await waTemplates.loadWaTemplates(req),
    { down: '{domain} tumbang {waktu}.' });
  // Penyimpanan tiba-tiba tidak tersedia (Vercel tanpa Blob/KV):
  // baca gagal -> cache terakhir tetap dipakai, bukan error.
  process.env.VERCEL = '1';
  try {
    assert.deepEqual(
      await waTemplates.loadWaTemplates(req, { force: true }),
      { down: '{domain} tumbang {waktu}.' });
    // Tanpa cache sama sekali: {} = semua kalimat bawaan alpha.16.
    waTemplates._resetCacheForTest();
    assert.deepEqual(
      await waTemplates.loadWaTemplates(req, { force: true }), {});
  } finally {
    delete process.env.VERCEL;
    waTemplates._resetCacheForTest();
  }
});

test('editor Sites: collapsible di bawah Tambah/Import, mobile aman', () => {
  const root = path.join(__dirname, '..');
  const page = fs.readFileSync(
    path.join(root, 'public', 'index.html'), 'utf8');
  // Lokasi persis: setelah Tambah/Import, sebelum toolbar filter.
  const iTambah = page.indexOf('id="wpFormsToggle"');
  const iTpl = page.indexOf('id="waTplToggle"');
  const iToolbar = page.indexOf('<div class="wp-toolbar">');
  assert.ok(iTambah !== -1 && iTpl > iTambah && iToolbar > iTpl,
    'editor harus di bawah Tambah/Import, di atas toolbar');
  for (const label of ['Situs down', 'Situs normal', 'Situs pulih',
    'SSL kritis', 'Belum dicek', 'Nonaktif', 'Agregat down',
    'Agregat pulih', 'Agregat SSL kritis']) {
    assert.ok(page.includes(label), label);
  }
  for (const ph of ['{domain}', '{http}', '{waktu}', '{ssl_hari}',
    '{jumlah}', '{daftar}']) {
    assert.ok(page.includes(ph), ph);
  }
  assert.match(page, /wa_templates_save/);
  assert.match(page, /wa_templates_reset/);
  assert.match(page, /waTemplateSample/);
  assert.match(page, /<mark>/); // placeholder asing ditandai
  assert.match(page, /Simpan template/);
  assert.match(page, /Reset semua ke bawaan/);
  // Tombol kartu memakai template tersimpan.
  assert.match(page, /templates: \(wpData && wpData\.wa_templates\)/);
  // Mobile 390px: grid menyusut ke satu kolom, teks wrap anywhere.
  assert.match(page,
    /\.wa-tpl-grid\{[^}]*minmax\(min\(340px,100%\),1fr\)/);
  assert.match(page, /\.wa-tpl-preview\{[^}]*overflow-wrap:anywhere/);
  assert.match(page, /\.wa-tpl-field textarea\{[^}]*width:100%/);
  // Tanpa function Vercel baru: tetap 10 file api.
  assert.equal(fs.readdirSync(path.join(root, 'api'))
    .filter(f => f.endsWith('.js')).length, 10);
  // Storage Blob private pathname yang direncanakan.
  const store = fs.readFileSync(
    path.join(root, 'lib', 'wa-templates.js'), 'utf8');
  assert.match(store, /gitlab-board\/wa-templates\.json/);
  // Cron memuat template (cache+fallback) dan meneruskannya.
  const handlersSrc = fs.readFileSync(
    path.join(root, 'lib', 'handlers.js'), 'utf8');
  assert.match(handlersSrc, /loadWaTemplates\(req\)/);
  assert.match(handlersSrc, /sites: registry\.sites, projects, templates/);
});
