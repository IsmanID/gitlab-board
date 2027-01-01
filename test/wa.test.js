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
  // intent:// hanya dibangun wa.js, tidak ditulis mentah di
  // HTML halaman dan tidak lagi dibangun sw.js (alpha.15:
  // tombol notifikasi membuka halaman forward internal).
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
  const waJs = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'wa.js'), 'utf8');
  assert.ok(waJs.includes('intent://send?text='));
  // wa.js: package jadi parameter sejak alpha.14 (default
  // com.whatsapp, varian diagnostik null/w4b).
  assert.ok(waJs.includes("';package=' + pkg"));
  assert.ok(waJs.includes("'com.whatsapp'"));
  assert.ok(waJs.includes('S.browser_fallback_url='));
  // sw.js alpha.15: tidak membangun intent/skema/wa.me lagi,
  // tombol WA membuka halaman forward internal.
  const swJs = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  assert.ok(!swJs.includes('intent://send'));
  assert.ok(!swJs.includes('whatsapp://send'));
  assert.ok(!swJs.includes('https://wa.me'));
  assert.ok(swJs.includes("'/wa-forward?text='"));
});

// ---------- diagnostik /wa-test (alpha.14) ----------
// User: intent lengkap alpha.13 tanpa timer tetap masuk halaman
// api.whatsapp.com, bukan aplikasi. Tombol utama tidak diubah;
// enam varian diuji di HP user dulu.

test('waTestVariants A–F: teks sama, URL persis per varian', () => {
  const text = 'Tes Kirim WA dari GitLab Board — abaikan saja, ' +
    'ini cuma tes masuk aplikasi.';
  const variants = wa.waTestVariants(text);
  assert.deepEqual(variants.map(v => v.id),
    ['A', 'B', 'C', 'D', 'E', 'F']);
  const byId = Object.fromEntries(variants.map(v => [v.id, v]));

  // A Web Share API: tanpa URL, halaman memanggil
  // navigator.share({text}) dari tap user.
  assert.equal(byId.A.kind, 'share');
  assert.equal(byId.A.url, null);

  // B = jalur alpha.13 persis (default waIntentUrl tidak berubah).
  assert.equal(byId.B.url, wa.waIntentUrl(text));
  assert.ok(byId.B.url.includes(';package=com.whatsapp;'));
  assert.ok(!byId.B.url.includes('com.whatsapp.w4b'));

  // C intent lengkap TANPA package: fragment lima bagian,
  // chooser penangan skema whatsapp yang memutuskan.
  assert.ok(!byId.C.url.includes('package='));
  assert.deepEqual(
    byId.C.url.split('#Intent;')[1].split(';')
      .map(x => x.split('=')[0]),
    ['scheme', 'action', 'category', 'S.browser_fallback_url', 'end']);
  assert.ok(byId.C.url.includes(
    ';action=android.intent.action.VIEW' +
    ';category=android.intent.category.BROWSABLE;'));

  // D WhatsApp Business.
  assert.ok(byId.D.url.includes(';package=com.whatsapp.w4b;'));

  // E deeplink polos, F perantara wa.me pembanding.
  assert.equal(byId.E.url, wa.waDeepUrl(text));
  assert.equal(byId.F.url, wa.waUrl(text));

  // Teks contoh sama persis ter-decode balik di B–F, dan
  // fallback B/C/D semuanya wa.me teks yang sama.
  for (const id of ['B', 'C', 'D', 'E', 'F']) {
    assert.equal(
      decodeURIComponent(byId[id].url.split('?text=')[1].split('#')[0]),
      text, id);
  }
  for (const id of ['B', 'C', 'D']) {
    const frag = byId[id].url.split('#Intent;')[1];
    assert.equal(
      decodeURIComponent(frag.split(';')
        .find(x => x.startsWith('S.browser_fallback_url='))
        .slice('S.browser_fallback_url='.length)),
      wa.waUrl(text), id);
  }

  // Package aneh tidak disuntikkan mentah ke fragment Intent.
  const jahat = wa.waIntentUrl(text, { package: 'x;end#Intent' });
  assert.ok(jahat.includes(';package=com.whatsapp;'));
  assert.ok(!jahat.includes('x;end'));
});

test('waDeviceInfo: UA, platform, standalone, share, secure context', () => {
  const info = wa.waDeviceInfo({
    userAgent: UA_ANDROID, standalone: true,
    share: () => {}, canShare: () => true, secureContext: true,
  });
  assert.equal(info.userAgent, UA_ANDROID);
  assert.equal(info.platform, 'android');
  assert.equal(info.standalone, true);
  assert.equal(info.share, true);
  assert.equal(info.canShare, true);
  assert.equal(info.secureContext, true);

  const browser = wa.waDeviceInfo({ userAgent: UA_DESKTOP });
  assert.equal(browser.platform, 'desktop');
  assert.equal(browser.standalone, false);
  assert.equal(browser.share, false);
  assert.equal(browser.secureContext, false);
});

test('halaman /wa-test: tombol A–F berlabel, info perangkat, auth gate', () => {
  const root = path.join(__dirname, '..');
  const page = fs.readFileSync(
    path.join(root, 'public', 'wa-test.html'), 'utf8');

  // Enam tombol berlabel jelas, teks contoh sama, instruksi
  // tap satu-satu + kabari huruf mana yang masuk aplikasi.
  for (const id of ['A', 'B', 'C', 'D', 'E', 'F']) {
    assert.ok(page.includes(`id="test${id}"`), id);
  }
  assert.match(page, /Web Share API \(share sheet\)/);
  assert.match(page, /Intent package com\.whatsapp</);
  assert.match(page, /Intent tanpa package/);
  assert.match(page, /Intent package com\.whatsapp\.w4b/);
  assert.match(page, /whatsapp:\/\/send\?text= polos/);
  assert.match(page, /https:\/\/wa\.me\/\?text=/);
  assert.match(page, /Tap <b>satu-satu<\/b>/);
  assert.match(page, /huruf mana yang masuk aplikasi WhatsApp/);
  assert.match(page, /tombol Kirim WA Sites tetap/);
  assert.match(page, /\/wa-forward \(manual, alpha\.16\)/);

  // A memanggil navigator.share({text}) langsung; B–F href dari
  // builder bersama tanpa preventDefault/timer (persis tombol
  // utama), tidak ada URL aktif api.whatsapp.com.
  assert.match(page, /navigator\.share\(\{ text: TEXT \}\)/);
  assert.match(page, /GbWa\.waTestVariants\(TEXT\)/);
  assert.ok(!page.includes('.preventDefault('));
  assert.ok(!page.includes('armWaFallback'));
  assert.ok(!page.includes('https://api.whatsapp.com'));

  // Info perangkat: mode standalone vs browser, platform,
  // navigator.share tersedia/tidak, userAgent.
  for (const id of ['devMode', 'devPlatform', 'devShare', 'devUa']) {
    assert.ok(page.includes(`id="${id}"`), id);
  }
  assert.match(page, /display-mode: standalone/);
  assert.match(page, /PWA standalone/);
  assert.match(page, /navigator\.share tersedia/);
  assert.match(page, /navigator\.share TIDAK tersedia/);
  assert.match(page, /GbWa\.waDeviceInfo\(/);

  // Mobile tanpa overflow: clip horizontal, box-sizing,
  // min-width:0 + overflow-wrap di teks panjang (UA/package),
  // tombol full-width tap target besar.
  assert.match(page, /overflow-x:clip/);
  assert.match(page, /\*\{box-sizing:border-box\}/);
  assert.match(page, /overflow-wrap:anywhere/);
  assert.match(page, /\.test\{[^}]*width:100%;min-width:0/);
  assert.match(page, /min-height:64px/);
  assert.match(page, /@media \(max-width:360px\)/);

  // Auth gate: route terdaftar di server.js + vercel.json tapi
  // TIDAK di PUBLIC_ASSETS dan TIDAK dikecualikan matcher
  // middleware — /wa-test di belakang login TOTP seperti
  // /summary. Link masuk dari Summary.
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(server, /'\/wa-test': 'wa-test\.html'/);
  const publicAssets = server.slice(
    server.indexOf('PUBLIC_ASSETS'), server.indexOf('const TYPES'));
  assert.ok(!publicAssets.includes('/wa-test'), publicAssets);
  const vercel = JSON.parse(
    fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert.ok(vercel.rewrites.some(r =>
    r.source === '/wa-test' && r.destination === '/wa-test.html'));
  const middleware = fs.readFileSync(
    path.join(root, 'middleware.js'), 'utf8');
  assert.ok(!middleware.includes('wa-test'), 'matcher tidak boleh ' +
    'mengecualikan /wa-test dari gerbang auth');
  const summary = fs.readFileSync(
    path.join(root, 'public', 'summary.html'), 'utf8');
  assert.match(summary, /href="\/wa-test"/);

  // Versi alpha.19 konsisten di semua permukaan.
  const pkg = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.9.0-alpha.19');
  assert.match(page, /v0\.9\.0-alpha\.19/);
  for (const f of ['lib/core.js', 'public/sw.js',
    'public/wa-forward.html']) {
    assert.ok(fs.readFileSync(path.join(root, f), 'utf8')
      .includes('0.9.0-alpha.19'), f);
  }
  assert.ok(fs.readFileSync(path.join(root, 'README.md'), 'utf8')
    .includes('versi-0.9.0--alpha.19'));
});

// ---------- halaman forward /wa-forward (alpha.15/16) ----------
// Bukti user 2027-01-01: semua varian /wa-test A–F masuk
// aplikasi dari halaman, tombol notifikasi tetap tidak.
// Sebabnya konteks: SW tanpa document/gesture, Chrome
// membatasi openWindow skema kustom/intent dari SW. Tombol
// notifikasi membuka halaman forward internal. Alpha.16:
// user minta halaman itu berhenti di situ saja di mobile —
// jangan auto masuk WhatsApp, dia yang manual tap tombol
// besarnya. Auto-intent saat load dicabut semua platform.

test('validWaText + waForwardUrl: satu baris, maks 300, tanpa skema', () => {
  const text = '⚠️ contoh.id down (HTTP 500), dicek 00.09 WIB. ' +
    'Tolong dicek ya.';
  assert.equal(wa.validWaText(text), text);
  assert.equal(wa.validWaText('  ' + text + '  '), text);
  // Titik dua kalimat biasa bukan skema URL.
  assert.equal(wa.validWaText('Info: contoh.id nonaktif.'),
    'Info: contoh.id nonaktif.');
  for (const rusak of [undefined, null, 42, '', '   ',
    'x'.repeat(301), 'baris satu\nbaris dua',
    'klik https://evil.example/phish ya',
    'whatsapp://send?text=halo',
    'intent://send?text=halo#Intent;scheme=whatsapp;end',
    'javascript:alert(1)', 'data:text/html,halo']) {
    assert.equal(wa.validWaText(rusak), null, String(rusak));
    assert.equal(wa.waForwardUrl(rusak), '/summary', String(rusak));
  }
  assert.equal(wa.waForwardUrl(text),
    '/wa-forward?text=' + encodeURIComponent(text));
  assert.equal(
    new URL(wa.waForwardUrl(text), 'https://board.example')
      .searchParams.get('text'),
    text);
});

test('halaman /wa-forward: teks, tombol besar intent B, share, manual tanpa auto', () => {
  const root = path.join(__dirname, '..');
  const page = fs.readFileSync(
    path.join(root, 'public', 'wa-forward.html'), 'utf8');

  // Kalimat yang akan dikirim ditampilkan via textContent
  // (bukan innerHTML), teks divalidasi validWaText bersama.
  assert.ok(page.includes('id="waText"'));
  assert.match(page, /Kalimat yang akan dikirim/);
  assert.match(page, /GbWa\.validWaText\(params\.get\('text'\)\)/);
  assert.match(page, /\$\('waText'\)\.textContent = text/);
  assert.ok(!page.includes('.innerHTML'));
  // Teks tidak valid: tidak ada yang diteruskan, aksi disembunyikan.
  assert.match(page, /Teks dari notifikasi tidak valid/);
  assert.match(page, /\$\('actions'\)\.hidden = true/);

  // Tombol besar manual: href waShareUrl (Android intent
  // persis varian B, Firefox/iOS deeplink, desktop wa.me),
  // tanpa preventDefault; timer fallback hanya jalur deeplink.
  assert.ok(page.includes('id="sendBtn"'));
  assert.match(page, />Kirim WA</);
  assert.match(page, /sendBtn\.href = GbWa\.waShareUrl\(text\)/);
  assert.ok(!page.includes('.preventDefault('));
  assert.match(page, /GbWa\.platformOf\(\) === 'desktop'\) return;/);
  assert.match(page, /GbWa\.waUsesIntent\(\)\) return;/);
  assert.match(page, /GbWa\.armWaFallback\(text\)/);
  assert.match(page, /\.send\{[^}]*width:100%;min-width:0;min-height:64px/);

  // Cadangan Web Share API dari tap user, teks saja.
  assert.ok(page.includes('id="shareBtn"'));
  assert.match(page, /navigator\.share\(\{ text: text \}\)/);
  assert.match(page, /Menu share tidak tersedia/);

  // Alpha.16 manual penuh: TIDAK ada auto-intent/deeplink
  // saat load di platform mana pun — tanpa penanda tried,
  // tanpa replaceState, tanpa navigasi script, tanpa timer
  // pembuka WhatsApp. Teks halaman jujur: berhenti di sini,
  // tap tombol besar untuk lanjut.
  assert.ok(!page.includes('tried'), 'penanda auto lama harus hilang');
  assert.ok(!page.includes('replaceState'));
  assert.ok(!page.includes('location.href'));
  assert.ok(!page.includes('location.assign'));
  assert.ok(!page.includes('location.replace'));
  assert.ok(!page.includes('Mencoba membuka WhatsApp'));
  assert.match(page, /tidak membuka WhatsApp/);
  assert.match(page, /tap tombol Kirim WA besar/);
  // iOS/desktop menyesuaikan jalur wa.js existing (status +
  // href waShareUrl di atas), tetap manual.
  assert.match(page, /WhatsApp Web\/desktop/);

  // Mobile tanpa overflow + reduced-motion aman.
  assert.match(page, /overflow-x:clip/);
  assert.match(page, /\*\{box-sizing:border-box\}/);
  assert.match(page, /overflow-wrap:anywhere/);
  assert.match(page, /@media \(max-width:360px\)/);
  assert.match(page, /@media \(prefers-reduced-motion:reduce\)/);
  assert.match(page, /v0\.9\.0-alpha\.19/);
});


test('load /wa-forward tidak menavigasi sendiri (Android/iOS/desktop)', () => {
  // Harness: jalankan script inline halaman apa adanya dengan
  // DOM/location/history/timer jebakan. Load harus berhenti di
  // halaman forward: nol navigasi ke intent/whatsapp/wa.me,
  // nol timer, tombol besar href-nya persis jalur terbukti.
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const page = fs.readFileSync(
    path.join(root, 'public', 'wa-forward.html'), 'utf8');
  const inline = page.match(
    /<script src="\/wa\.js"><\/script>\s*<script>([\s\S]*?)<\/script>/)[1];
  const text = '⚠️ contoh.id down (HTTP 500), dicek 00.09 WIB. ' +
    'Tolong dicek ya.';
  const cases = [
    ['android', UA_ANDROID, wa.waIntentUrl(text)],
    ['ios', UA_IPHONE, wa.waDeepUrl(text)],
    ['desktop', UA_DESKTOP, wa.waUrl(text)],
  ];
  for (const [label, ua, expectedHref] of cases) {
    const env = { userAgent: ua };
    const els = {};
    const el = (id) => els[id] || (els[id] = {
      id, textContent: '', className: '', hidden: false,
      disabled: false, href: '#', listeners: {},
      addEventListener(type, fn) { this.listeners[type] = fn; },
    });
    const navigations = [];
    const timers = [];
    const location = {
      pathname: '/wa-forward',
      search: '?text=' + encodeURIComponent(text),
      assign: (u) => navigations.push(u),
      replace: (u) => navigations.push(u),
    };
    Object.defineProperty(location, 'href', {
      get: () => 'https://board.example/wa-forward',
      set: (u) => navigations.push(u),
    });
    const sandbox = {
      console, URLSearchParams,
      document: {
        getElementById: el, visibilityState: 'visible',
        addEventListener: () => {}, removeEventListener: () => {},
      },
      location,
      history: {
        replaceState: (...a) => navigations.push('replaceState:' + a[2]),
        pushState: (...a) => navigations.push('pushState:' + a[2]),
      },
      navigator: { userAgent: ua, share: async () => {} },
      setTimeout: (fn, ms) => { timers.push(ms); return timers.length; },
      clearTimeout: () => {},
      // GbWa asli, env platform disuntikkan per kasus (di
      // browser env-nya navigator halaman itu sendiri).
      GbWa: {
        validWaText: wa.validWaText,
        waShareUrl: (t) => wa.waShareUrl(t, env),
        platformOf: () => wa.platformOf(env),
        waUsesIntent: () => wa.waUsesIntent(env),
        armWaFallback: (t) => wa.armWaFallback(t, { env }),
      },
    };
    vm.runInNewContext(inline, sandbox, { filename: 'wa-forward-inline.js' });
    assert.deepEqual(navigations, [], label + ': load tidak boleh navigasi');
    assert.deepEqual(timers, [], label + ': load tidak boleh pasang timer');
    assert.equal(el('waText').textContent, text, label);
    assert.equal(el('sendBtn').href, expectedHref, label);
    assert.match(el('status').textContent, /Tap tombol Kirim WA besar/,
      label);
    assert.equal(typeof el('shareBtn').listeners.click, 'function', label);
  }
});

test('/wa-forward auth gate + login kembali ke tujuan, functions <= 12', () => {
  const root = path.join(__dirname, '..');
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(server, /'\/wa-forward': 'wa-forward\.html'/);
  const publicAssets = server.slice(
    server.indexOf('PUBLIC_ASSETS'), server.indexOf('const TYPES'));
  assert.ok(!publicAssets.includes('/wa-forward'), publicAssets);
  const vercel = JSON.parse(
    fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert.ok(vercel.rewrites.some(r =>
    r.source === '/wa-forward' && r.destination === '/wa-forward.html'));
  const middleware = fs.readFileSync(
    path.join(root, 'middleware.js'), 'utf8');
  const matcher = middleware.slice(
    middleware.indexOf('matcher:'), middleware.indexOf('};'));
  assert.ok(!matcher.includes('wa-forward'), 'matcher tidak boleh ' +
    'mengecualikan /wa-forward dari gerbang auth: ' + matcher);

  // Sesi habis: server + middleware mengarahkan login dengan
  // next tujuan; login.html memvalidasi next hanya internal
  // lalu kembali ke sana setelah berhasil.
  assert.match(server, /'\/login\?next=' \+ next/);
  assert.match(middleware, /loginUrl\.searchParams\.set\('next'/);
  const login = fs.readFileSync(
    path.join(root, 'public', 'login.html'), 'utf8');
  assert.match(login, /function safeNext\(raw\)/);
  assert.match(login, /raw\.startsWith\('\/\/'\)/);
  assert.match(login, /location\.href = NEXT/);

  // Nol dependency baru, functions Vercel tetap <= 12.
  const pkg = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  const apiFiles = fs.readdirSync(path.join(root, 'api'))
    .filter(f => f.endsWith('.js'));
  assert.ok(apiFiles.length <= 12, apiFiles.join(','));
});
