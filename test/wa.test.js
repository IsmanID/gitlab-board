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

// ---------- deeplink aplikasi WhatsApp (alpha.13) ----------

const UA_ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const UA_ANDROID_FIREFOX = 'Mozilla/5.0 (Android 14; Mobile; rv:121.0) ' +
  'Gecko/121.0 Firefox/121.0';
const UA_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
const UA_IPADOS = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15';
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const UA_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

test('platformOf: Android/iOS/mobile/desktop dari UA + hints + sentuh', () => {
  assert.equal(wa.platformOf({ userAgent: UA_ANDROID }), 'android');
  assert.equal(wa.platformOf({ userAgent: UA_ANDROID_FIREFOX }), 'android');
  assert.equal(wa.platformOf({ userAgent: UA_IPHONE }), 'ios');
  // iPadOS menyamar Macintosh: sentuh yang membedakan dari Mac.
  assert.equal(wa.platformOf({ userAgent: UA_IPADOS, maxTouchPoints: 5 }),
    'ios');
  assert.equal(wa.platformOf({ userAgent: UA_MAC, maxTouchPoints: 0 }),
    'desktop');
  assert.equal(wa.platformOf({ userAgent: UA_DESKTOP }), 'desktop');
  // UA Client Hints: platform Android / mobile true.
  assert.equal(wa.platformOf({ userAgent: '',
    userAgentData: { platform: 'Android', mobile: true } }), 'android');
  assert.equal(wa.platformOf({ userAgent: 'Mozilla/5.0',
    userAgentData: { platform: '', mobile: true } }), 'mobile');
  assert.equal(wa.platformOf({ userAgent: 'Mozilla/5.0 (Mobile)' }),
    'mobile');
  // Tidak dikenal/kosong: desktop (wa.me selalu jalan).
  assert.equal(wa.platformOf({ userAgent: '' }), 'desktop');
  assert.equal(wa.platformOf({}), 'desktop');
});

test('href per platform: Android Chrome intent lengkap, Firefox/iOS whatsapp://', () => {
  const text = '⚠️ contoh.id down (HTTP 500), dicek 00.09 WIB. ' +
    'Tolong dicek ya.';
  const deep = wa.waDeepUrl(text);
  assert.equal(deep, 'whatsapp://send?text=' + encodeURIComponent(text));
  assert.ok(!deep.includes('api.whatsapp.com'));
  assert.ok(!deep.includes(' '));

  // Intent alpha.12 LENGKAP (bukan intent setengah alpha.10):
  // action VIEW + category BROWSABLE + package com.whatsapp +
  // browser_fallback_url wa.me ter-encode penuh, persis format
  // yang diminta. Package terkunci = WhatsApp Business tidak
  // ikut kebuka dari jalur Android ini (jatuh ke wa.me).
  const intent = wa.waIntentUrl(text);
  assert.equal(intent,
    'intent://send?text=' + encodeURIComponent(text) +
    '#Intent;scheme=whatsapp' +
    ';action=android.intent.action.VIEW' +
    ';category=android.intent.category.BROWSABLE' +
    ';package=com.whatsapp' +
    ';S.browser_fallback_url=' +
    encodeURIComponent('https://wa.me/?text=' +
      encodeURIComponent(text)) +
    ';end');
  assert.ok(!intent.includes(' '));
  assert.ok(!intent.includes('com.whatsapp.w4b'));

  // Encoding fragment Intent (dicek alpha.13): teks nakal
  // berisi ';', '#', '=', '&', '?' tidak boleh memutus fragment
  // #Intent;…;end — semua ter-encode (%3B/%23/…), fragment
  // selalu persis enam bagian, teks + fallback ter-decode balik
  // utuh. Jadi encoding bukan penyebab alpha.12 masuk halaman
  // perantara; timer fallback yang balapan dugaannya.
  const nakal = '⚠️ a;b#c=d&e?f down, tolong dicek ya.';
  const intentNakal = wa.waIntentUrl(nakal);
  const frag = intentNakal.split('#Intent;')[1];
  assert.deepEqual(frag.split(';').map(x => x.split('=')[0]),
    ['scheme', 'action', 'category', 'package',
      'S.browser_fallback_url', 'end']);
  assert.equal(
    decodeURIComponent(intentNakal.split('?text=')[1].split('#')[0]),
    nakal);
  assert.equal(
    decodeURIComponent(frag.split(';')
      .find(x => x.startsWith('S.browser_fallback_url='))
      .slice('S.browser_fallback_url='.length)),
    wa.waUrl(nakal));

  // href per platform: Android Chrome/PWA intent lengkap di
  // anchor, Firefox Android + iOS deeplink whatsapp://,
  // desktop wa.me.
  assert.equal(wa.waShareUrl(text, { userAgent: UA_ANDROID }), intent);
  assert.equal(wa.waShareUrl(text, { userAgent: UA_ANDROID_FIREFOX }), deep);
  assert.equal(wa.waShareUrl(text, { userAgent: UA_IPHONE }), deep);
  assert.equal(wa.waShareUrl(text, { userAgent: UA_IPADOS,
    maxTouchPoints: 5 }), deep);
  assert.equal(wa.waShareUrl(text, { userAgent: UA_DESKTOP }),
    wa.waUrl(text));
  assert.equal(wa.isFirefoxAndroid({ userAgent: UA_ANDROID_FIREFOX }),
    true);
  assert.equal(wa.isFirefoxAndroid({ userAgent: UA_ANDROID }), false);
  assert.equal(wa.isFirefoxAndroid({ userAgent: UA_IPHONE }), false);
  // Penentu jalur intent (alpha.13): hanya Android non-Firefox.
  assert.equal(wa.waUsesIntent({ userAgent: UA_ANDROID }), true);
  assert.equal(wa.waUsesIntent({ userAgent: UA_ANDROID_FIREFOX }),
    false);
  assert.equal(wa.waUsesIntent({ userAgent: UA_IPHONE }), false);
  assert.equal(wa.waUsesIntent({ userAgent: UA_DESKTOP }), false);
});

// Mock document/window/timer buat openWa: timer tidak jalan sendiri,
// tes yang menembakkannya; now bisa digeser manual.
function mockOpen(env, extra = {}) {
  const navigated = [];
  let timers = [];
  let timerSeq = 0;
  const listeners = { document: {}, window: {} };
  let clock = 100000;
  const doc = {
    hidden: false, visibilityState: 'visible',
    addEventListener: (n, fn) => { listeners.document[n] = fn; },
    removeEventListener: (n) => { delete listeners.document[n]; },
  };
  const win = {
    addEventListener: (n, fn) => { listeners.window[n] = fn; },
    removeEventListener: (n) => { delete listeners.window[n]; },
  };
  const open = extra.arm ? wa.armWaFallback : wa.openWa;
  const handle = open(extra.text || '⚠️ a.id down, tolong dicek ya.', {
    env,
    navigate: extra.navigate || (url => navigated.push(url)),
    document: doc,
    window: win,
    setTimeout: (fn, ms) => {
      const id = ++timerSeq;
      timers.push({ id, fn, ms });
      return id;
    },
    clearTimeout: id => { timers = timers.filter(t => t.id !== id); },
    now: () => clock,
  });
  return {
    handle, navigated, doc, listeners,
    get timers() { return timers; },
    fireTimer: () => { const due = timers; timers = []; for (const t of due) t.fn(); },
    advance: ms => { clock += ms; },
    hide: () => {
      doc.hidden = true;
      doc.visibilityState = 'hidden';
      if (listeners.document.visibilitychange) {
        listeners.document.visibilitychange();
      }
    },
  };
}

test('openWa desktop: wa.me saja; Android intent TANPA timer; Firefox timer', () => {
  const text = '⚠️ a.id down, tolong dicek ya.';
  const desk = mockOpen({ userAgent: UA_DESKTOP }, { text });
  assert.equal(desk.handle.mode, 'web');
  assert.deepEqual(desk.navigated, [wa.waUrl(text)]);
  assert.equal(desk.timers.length, 0);

  // Android Chrome: intent lengkap persis (bukan intent
  // setengah alpha.10, bukan whatsapp:// polos alpha.11 yang
  // jadi tab blank) dan TANPA timer fallback JS (alpha.13):
  // timer 1,5 detik alpha.12 diduga balapan menavigasi ke
  // wa.me sebelum intent membuka aplikasi (user masuk halaman
  // perantara api.whatsapp.com). Fallback aplikasi-tidak-ada
  // murni browser_fallback_url bawaan Chrome.
  const andro = mockOpen({ userAgent: UA_ANDROID }, { text });
  assert.equal(andro.handle.mode, 'app');
  assert.equal(andro.handle.platform, 'android');
  assert.deepEqual(andro.navigated, [wa.waIntentUrl(text)]);
  assert.equal(andro.timers.length, 0);
  assert.deepEqual(Object.keys(andro.listeners.document), []);
  assert.deepEqual(Object.keys(andro.listeners.window), []);
  andro.advance(wa.FALLBACK_MS + 10000);
  andro.fireTimer();
  assert.deepEqual(andro.navigated, [wa.waIntentUrl(text)]);

  // Penolakan sinkron jalur programatik tetap fallback wa.me
  // seketika (bukan timer, tidak balapan dengan intent).
  const ditolak = [];
  mockOpen({ userAgent: UA_ANDROID }, {
    text,
    navigate: url => {
      if (url.startsWith('intent://')) throw new Error('ditolak');
      ditolak.push(url);
    },
  });
  assert.deepEqual(ditolak, [wa.waUrl(text)]);

  // Firefox Android: tetap whatsapp:// + timer fallback.
  const ff = mockOpen({ userAgent: UA_ANDROID_FIREFOX }, { text });
  assert.deepEqual(ff.navigated, [wa.waDeepUrl(text)]);
  ff.advance(wa.FALLBACK_MS);
  ff.fireTimer();
  assert.deepEqual(ff.navigated, [wa.waDeepUrl(text), wa.waUrl(text)]);
});

test('armWaFallback: jalur intent no-op tanpa timer; whatsapp:// timer', () => {
  const text = '⚠️ a.id down, tolong dicek ya.';
  // Jalur intent Android (alpha.13): arm adalah NO-OP — tidak
  // memasang timer/listener, tidak menavigasi apa pun, walau
  // waktu berjalan jauh wa.me tidak pernah dibuka JS. Chrome +
  // browser_fallback_url yang menangani sendiri.
  const intentArm = mockOpen({ userAgent: UA_ANDROID },
    { text, arm: true });
  assert.equal(intentArm.handle.mode, 'intent');
  assert.equal(intentArm.handle.url, wa.waIntentUrl(text));
  assert.equal(intentArm.handle.fallbackUrl, wa.waUrl(text));
  assert.deepEqual(intentArm.navigated, []);
  assert.equal(intentArm.timers.length, 0);
  assert.deepEqual(Object.keys(intentArm.listeners.document), []);
  assert.deepEqual(Object.keys(intentArm.listeners.window), []);
  intentArm.advance(wa.FALLBACK_MS + 10000);
  intentArm.fireTimer();
  assert.deepEqual(intentArm.navigated, []);

  // Jalur whatsapp:// (iOS/Firefox): anchor dinavigasikan
  // browser dari tap user; arm TIDAK boleh menavigasi apa pun
  // di awal (itu yang memutus gesture di alpha.10), hanya
  // memasang timer fallback.
  const m = mockOpen({ userAgent: UA_IPHONE }, { text, arm: true });
  assert.equal(m.handle.mode, 'armed');
  assert.equal(m.handle.url, wa.waDeepUrl(text));
  assert.deepEqual(m.navigated, []);
  assert.equal(m.timers.length, 1);
  // Aplikasi tidak kebuka (halaman tetap terlihat): wa.me.
  m.advance(wa.FALLBACK_MS);
  m.fireTimer();
  assert.deepEqual(m.navigated, [wa.waUrl(text)]);

  // Aplikasi kebuka (hidden lalu balik terlihat): batal permanen.
  const opened = mockOpen({ userAgent: UA_IPHONE }, { text, arm: true });
  opened.hide();
  opened.doc.hidden = false;
  opened.doc.visibilityState = 'visible';
  opened.advance(wa.FALLBACK_MS);
  opened.fireTimer();
  assert.deepEqual(opened.navigated, []);

  // Tap beruntun: arm baru membatalkan arm lama (satu timer aktif,
  // fallback tidak dobel).
  const first = mockOpen({ userAgent: UA_IPHONE }, { text, arm: true });
  const second = mockOpen({ userAgent: UA_IPHONE }, { text, arm: true });
  assert.equal(first.timers.length, 0);
  assert.equal(second.timers.length, 1);
  second.advance(wa.FALLBACK_MS);
  second.fireTimer();
  first.fireTimer();
  assert.deepEqual(first.navigated, []);
  assert.deepEqual(second.navigated, [wa.waUrl(text)]);
});

test('openWa iOS: whatsapp:// lalu fallback wa.me bila app tidak kebuka', () => {
  const text = '⚠️ a.id down, tolong dicek ya.';
  const m = mockOpen({ userAgent: UA_IPHONE }, { text });
  assert.equal(m.handle.mode, 'app');
  assert.deepEqual(m.navigated, [wa.waDeepUrl(text)]);
  assert.equal(m.timers.length, 1);
  assert.equal(m.timers[0].ms, wa.FALLBACK_MS);
  // Halaman tetap terlihat sampai timer habis: app dianggap tidak
  // ada/gagal -> fallback wa.me.
  m.advance(wa.FALLBACK_MS);
  m.fireTimer();
  assert.deepEqual(m.navigated, [wa.waDeepUrl(text), wa.waUrl(text)]);
});

test('openWa iOS: app kebuka (hidden/pagehide) -> fallback tidak pernah jalan', () => {
  const text = '⚠️ a.id down, tolong dicek ya.';
  // visibilitychange hidden sebelum timer: batal permanen, walau
  // user balik terlihat lagi sebelum timer ditembakkan.
  const m = mockOpen({ userAgent: UA_IPHONE }, { text });
  m.hide();
  m.doc.hidden = false;
  m.doc.visibilityState = 'visible';
  m.advance(wa.FALLBACK_MS);
  m.fireTimer();
  assert.deepEqual(m.navigated, [wa.waDeepUrl(text)]);

  // pagehide juga sinyal app kebuka.
  const p = mockOpen({ userAgent: UA_IPHONE }, { text });
  p.listeners.window.pagehide();
  p.advance(wa.FALLBACK_MS);
  p.fireTimer();
  assert.deepEqual(p.navigated, [wa.waDeepUrl(text)]);

  // Timer terlambat jauh (tab ter-throttle saat user di WhatsApp,
  // sinyal hidden terlewat): jangan buka wa.me kedua kalinya.
  const late = mockOpen({ userAgent: UA_IPHONE }, { text });
  late.advance(wa.FALLBACK_MS + 10000);
  late.fireTimer();
  assert.deepEqual(late.navigated, [wa.waDeepUrl(text)]);
});

test('openWa: navigasi deeplink ditolak sinkron -> fallback langsung', () => {
  const text = '⚠️ a.id down, tolong dicek ya.';
  const navigated = [];
  const m = mockOpen({ userAgent: UA_IPHONE }, {
    text,
    navigate: url => {
      if (url.startsWith('whatsapp://')) throw new Error('skema ditolak');
      navigated.push(url);
    },
  });
  assert.deepEqual(navigated, [wa.waUrl(text)]);
  m.advance(wa.FALLBACK_MS);
  m.fireTimer();
  assert.deepEqual(navigated, [wa.waUrl(text)]); // tidak dobel
});

test('halaman Sites: href per platform + klik TIDAK diintersep', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(src, /GbWa\.waShareUrl\(text\)/);
  assert.match(src, /data-wa-text=/);
  assert.match(src, /GbWa\.armWaFallback\(a\.dataset\.waText/);
  assert.match(src, /platformOf\(\) === 'desktop'\) return;/);
  // Inti perbaikan alpha.13: klik jalur intent Android tidak
  // memasang timer — guard Android non-Firefox return SEBELUM
  // armWaFallback di handler yang sama (pakai platformOf/
  // isFirefoxAndroid lama supaya aman dari wa.js cache basi).
  assert.match(src, /GbWa\.platformOf\(\) === 'android' &&/);
  assert.match(src, /GbWa\.isFirefoxAndroid\(\)\)\) return;/);
  // Inti perbaikan alpha.12: handler klik Kirim WA tidak boleh
  // preventDefault / navigasi ulang via openWa — href anchor
  // (intent lengkap Android Chrome/PWA, whatsapp:// Firefox/iOS)
  // harus dinavigasikan browser sendiri dari tap user.
  const handlerStart = src.indexOf('Klik Kirim WA di HP');
  const handler = src.slice(
    src.indexOf("document.addEventListener('click'", handlerStart),
    src.indexOf('function wpCard'));
  assert.ok(!handler.includes('preventDefault'), handler);
  assert.ok(!handler.includes('openWa'), handler);
  assert.ok(handler.indexOf('isFirefoxAndroid') <
    handler.indexOf('armWaFallback'), handler);
  // Halaman perantara tidak dipakai di mana pun di aset publik
  // (komentar boleh menyebut api.whatsapp.com sebagai yang
  // dihindari; URL aktifnya yang tidak boleh ada). Skema
  // intent:// hanya dibangun wa.js + sw.js, tidak ditulis
  // mentah di HTML halaman.
  for (const f of ['index.html', 'sites.html', 'report.html', 'sw.js',
    'wa.js']) {
    const body = fs.readFileSync(
      path.join(__dirname, '..', 'public', f), 'utf8');
    assert.ok(!body.includes('https://api.whatsapp.com'), f);
  }
  for (const f of ['index.html', 'sites.html', 'report.html']) {
    const body = fs.readFileSync(
      path.join(__dirname, '..', 'public', f), 'utf8');
    assert.ok(!body.includes('intent://'), f);
  }
  for (const f of ['wa.js', 'sw.js']) {
    const body = fs.readFileSync(
      path.join(__dirname, '..', 'public', f), 'utf8');
    assert.ok(body.includes('intent://send?text='), f);
    assert.ok(body.includes('package=com.whatsapp'), f);
    assert.ok(body.includes('S.browser_fallback_url='), f);
  }
});
