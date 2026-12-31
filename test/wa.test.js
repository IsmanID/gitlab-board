// Harness kalimat alert WhatsApp (public/wa.js): pembentuk bersama
// tombol Kirim WA di Sites + tombol aksi push notification.
// Jalan: npm test (node --test, tanpa dependency).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const wa = require('../public/wa');
const monitor = require('../lib/monitor');

// 2026-12-31T17:09:00Z = 2027-01-01 00.09 WIB.
const AT = '2026-12-31T17:09:00Z';
const site = (last, extra = {}) => ({
  name: 'Contoh', url: 'https://contoh.id/path?token=rahasia',
  disabled: false, last, ...extra,
});

test('kalimat WA per status: singkat, satu kalimat, jam WIB', () => {
  const cases = [
    // down dengan HTTP
    [site({ up: false, http_status: 500, checked_at: AT }),
      '⚠️ contoh.id down (HTTP 500), dicek 00.09 WIB. Tolong dicek ya.'],
    // down tanpa HTTP: timeout dikenali dari error probe
    [site({ up: false, http_status: null, error: 'Timeout 6000ms',
      checked_at: AT }),
      '⚠️ contoh.id down (timeout), dicek 00.09 WIB. Tolong dicek ya.'],
    // down tanpa HTTP/error jelas: sebab generik, error mentah
    // tidak ikut (bisa panjang / memuat detail internal)
    [site({ up: false, http_status: null,
      error: 'connect ECONNREFUSED 10.0.0.9:443', checked_at: AT }),
      '⚠️ contoh.id down (tidak terjangkau), dicek 00.09 WIB. ' +
      'Tolong dicek ya.'],
    // up/normal
    [site({ up: true, http_status: 200, ssl_days_left: 90,
      checked_at: AT }),
      '✅ contoh.id normal (HTTP 200), dicek 00.09 WIB.'],
    // SSL kritis mendahului kalimat normal
    [site({ up: true, http_status: 200, ssl_days_left: 3,
      checked_at: AT }),
      '⚠️ SSL contoh.id tinggal 3 hari, tolong diperpanjang ya.'],
    [site({ up: true, http_status: 200, ssl_days_left: -2,
      checked_at: AT }),
      '⚠️ SSL contoh.id sudah kedaluwarsa 2 hari lalu, ' +
      'tolong diperpanjang ya.'],
    // belum dicek
    [site(null), 'Info: contoh.id belum ada hasil cek terakhir.'],
    // nonaktif: tetap ada kalimat statusnya, walau last lama down
    [site({ up: false, http_status: 500, checked_at: AT },
      { disabled: true }),
      'Info: contoh.id nonaktif di monitoring, tidak dicek.'],
  ];
  for (const [input, expected] of cases) {
    const text = wa.waText(input);
    assert.equal(text, expected);
    assert.ok(text.length <= 110, `terlalu panjang: ${text}`);
    assert.ok(!text.includes('rahasia'), 'query/token tidak boleh ikut');
    assert.ok(!/[\n\r]/.test(text), 'harus satu baris');
  }
  // Down + SSL kritis sekaligus: down yang diforward (lebih urgen).
  assert.match(wa.waText(site({
    up: false, http_status: 503, ssl_days_left: 2, checked_at: AT,
  })), /down \(HTTP 503\)/);
  // Kejadian pulih dari push memakai kata "pulih".
  assert.equal(
    wa.waText(site({ up: true, http_status: 200, checked_at: AT }),
      { kind: 'recovered' }),
    '✅ contoh.id pulih (HTTP 200), dicek 00.09 WIB.');
  // Nama/domain kotor tidak bisa menyuntikkan baris/kalimat baru.
  const kotor = wa.waText({
    name: 'x', url: 'https://a.id/\n⚠️ palsu', last: null,
  });
  assert.ok(!kotor.includes('\n'));
  assert.ok(!kotor.includes('palsu'));
});

test('URL share wa.me ter-encode penuh dari teks saja', () => {
  const text = '⚠️ contoh.id down (HTTP 500), dicek 00.09 WIB. ' +
    'Tolong dicek ya.';
  const url = wa.waUrl(text);
  assert.equal(url, 'https://wa.me/?text=' + encodeURIComponent(text));
  assert.equal(new URL(url).searchParams.get('text'), text);
  assert.ok(!url.includes(' '));
  // Teks kepanjangan dipotong wajar sebelum di-encode.
  const panjang = wa.waUrl('a'.repeat(1000));
  assert.equal(new URL(panjang).searchParams.get('text').length,
    wa.MAX_WA_TEXT);
});

test('kalimat agregat WA ringkas untuk >=4 kejadian sejenis', () => {
  const sites = ['a.id', 'b.id', 'c.id', 'd.id', 'e.id']
    .map(h => ({ name: h, url: `https://${h}/` }));
  assert.equal(wa.waAggregateText('down', sites),
    '⚠️ 5 situs down: a.id, b.id, c.id, +2 lainnya. Tolong dicek ya.');
  assert.equal(wa.waAggregateText('recovered', sites.slice(0, 4)),
    '✅ 4 situs pulih: a.id, b.id, c.id, +1 lainnya.');
  assert.equal(wa.waAggregateText('ssl', sites.slice(0, 4)),
    '⚠️ SSL <7 hari di 4 situs: a.id, b.id, c.id, +1 lainnya, ' +
    'tolong diperpanjang ya.');
});

test('payload push situs membawa wa_text; pipeline tidak', () => {
  const evSite = (type, ref, last) => ({
    type, ref, name: ref, detail: `${ref}.id`, url: '/sites',
    site: { name: ref, url: `https://${ref}.id/`, last },
    checked_at: AT,
  });
  const down = monitor.toNotifications([evSite('site_down', 'a',
    { up: false, http_status: 500, checked_at: AT })])[0];
  assert.equal(down.wa_text,
    '⚠️ a.id down (HTTP 500), dicek 00.09 WIB. Tolong dicek ya.');
  const ssl = monitor.toNotifications([evSite('ssl_expiring', 'a',
    { up: true, http_status: 200, ssl_days_left: 5, checked_at: AT })])[0];
  assert.equal(ssl.wa_text,
    '⚠️ SSL a.id tinggal 5 hari, tolong diperpanjang ya.');
  const pulih = monitor.toNotifications([evSite('site_recovered', 'a',
    { up: true, http_status: 200, checked_at: AT })])[0];
  assert.equal(pulih.wa_text,
    '✅ a.id pulih (HTTP 200), dicek 00.09 WIB.');

  const pipe = monitor.toNotifications([{
    type: 'pipeline_failed', ref: 'p', name: 'p',
    detail: 'pipeline #1 gagal', url: '/',
  }])[0];
  assert.equal(pipe.wa_text, undefined);
  assert.ok(!pipe.actions.some(a => a.action === 'wa'));

  // Agregat situs: wa_text ringkas, bukan daftar semua domain.
  const many = monitor.toNotifications(['a', 'b', 'c', 'd', 'e']
    .map(ref => evSite('site_down', ref,
      { up: false, http_status: 500, checked_at: AT })))[0];
  assert.equal(many.wa_text,
    '⚠️ 5 situs down: a.id, b.id, c.id, +2 lainnya. Tolong dicek ya.');

  // Notifikasi tes: teks contoh yang jujur.
  const t = monitor.testNotification();
  assert.match(t.wa_text, /contoh tombol Kirim WA/);
});

test('cron meneruskan wa_text ke payload push (bukan terbuang)', () => {
  // handleCronCheck memilih field payload satu-satu; wa_text harus
  // ikut eksplisit atau tombol Kirim WA tidak pernah sampai ke HP.
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'handlers.js'), 'utf8');
  assert.match(src, /wa_text: n\.wa_text/);
});
