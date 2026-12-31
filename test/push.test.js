// Harness push notification: vektor RFC 8291, JWT VAPID, stub push
// service, diff transisi anti-spam, tombol aksi kontekstual
// (payload + service worker), gerbang secret cron.
// Jalan: npm test (node --test, tanpa dependency).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const push = require('../lib/push');
const monitor = require('../lib/monitor');
const handlers = require('../lib/handlers');

function setVapidEnv() {
  const keys = push.generateVapidKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:test@example.com';
  return keys;
}

test('enkripsi payload cocok vektor RFC 8291 §5', () => {
  const subscription = {
    endpoint: 'https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV',
    keys: {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    },
  };
  const body = push.encryptPayload(
    subscription,
    'When I grow up, I want to be a watermelon',
    {
      ephemeralPrivateKey: push.b64urlDecode(
        'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
      salt: push.b64urlDecode('DGv6ra1nlYgDCS1FRnbzlw'),
    });
  assert.equal(push.b64url(body),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('roundtrip: dekripsi independen mengembalikan payload', () => {
  // Sisi user agent: kunci ECDH + auth secret sendiri.
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const authSecret = crypto.randomBytes(16);
  const subscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
    keys: {
      p256dh: push.b64url(ua.getPublicKey()),
      auth: push.b64url(authSecret),
    },
  };
  const payload = JSON.stringify({ title: 'Situs down', body: 'contoh' });
  const body = push.encryptPayload(subscription, payload);
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idLen = body[20];
  const asPublic = body.subarray(21, 21 + idLen);
  const ciphertext = body.subarray(21 + idLen);
  assert.equal(rs, 4096);
  assert.equal(idLen, 65);
  const ecdhSecret = ua.computeSecret(asPublic);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info'), Buffer.from([0]),
    ua.getPublicKey(), asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync(
    'sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt,
    Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'),
      Buffer.from([0])]), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt,
    Buffer.concat([Buffer.from('Content-Encoding: nonce'),
      Buffer.from([0])]), 12));
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  assert.equal(plain[plain.length - 1], 0x02); // delimiter record terakhir
  assert.equal(plain.subarray(0, plain.length - 1).toString(), payload);
});

test('JWT VAPID ES256 terverifikasi kunci publik', () => {
  const keys = setVapidEnv();
  const cfg = push.vapidConfig();
  assert.ok(cfg);
  const jwt = push.vapidJwt(cfg, 'https://fcm.googleapis.com');
  const [header, payload, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(push.b64urlDecode(header)),
    { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(push.b64urlDecode(payload));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'mailto:test@example.com');
  assert.ok(claims.exp > Math.floor(Date.now() / 1000));
  assert.ok(claims.exp <= Math.floor(Date.now() / 1000) + 24 * 3600);
  const raw = push.b64urlDecode(keys.publicKey);
  const publicKey = crypto.createPublicKey({
    key: {
      kty: 'EC', crv: 'P-256',
      x: push.b64url(raw.subarray(1, 33)),
      y: push.b64url(raw.subarray(33, 65)),
    },
    format: 'jwk',
  });
  assert.ok(crypto.verify('sha256', Buffer.from(`${header}.${payload}`), {
    key: publicKey, dsaEncoding: 'ieee-p1363',
  }, push.b64urlDecode(signature)));
});

test('sendPush ke stub: 201 ok, 410 gone, header VAPID benar', async () => {
  setVapidEnv();
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const subscription = {
    endpoint: 'https://push.example.com/send/xyz',
    keys: {
      p256dh: push.b64url(ua.getPublicKey()),
      auth: push.b64url(crypto.randomBytes(16)),
    },
  };
  const seen = [];
  const stub = status => async (url, init) => {
    seen.push({ url, init });
    return { status, text: async () => '' };
  };
  const ok = await push.sendPush(subscription,
    { title: 'Tes', body: 'halo', url: '/summary' },
    { fetchImpl: stub(201), ttl: 300, urgency: 'high' });
  assert.deepEqual(
    { status: ok.status, ok: ok.ok, gone: ok.gone },
    { status: 201, ok: true, gone: false });
  const { init } = seen[0];
  assert.match(init.headers.Authorization,
    /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  assert.equal(init.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(init.headers.TTL, '300');
  assert.equal(init.headers.Urgency, 'high');
  assert.ok(Buffer.isBuffer(init.body) && init.body.length > 86);

  const gone = await push.sendPush(subscription, { title: 'Tes' },
    { fetchImpl: stub(410) });
  assert.equal(gone.gone, true);
  const missing = await push.sendPush(subscription, { title: 'Tes' },
    { fetchImpl: stub(404) });
  assert.equal(missing.gone, true);
  const err = await push.sendPush(subscription, { title: 'Tes' },
    { fetchImpl: async () => { throw new Error('jaringan putus'); } });
  assert.equal(err.status, 0);
  assert.equal(err.gone, false);
});

test('validasi subscription menolak endpoint tidak aman', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const keys = {
    p256dh: push.b64url(ua.getPublicKey()),
    auth: push.b64url(crypto.randomBytes(16)),
  };
  assert.ok(push.validateSubscription(
    { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys }));
  assert.throws(() => push.validateSubscription(
    { endpoint: 'http://fcm.googleapis.com/a', keys }));
  assert.throws(() => push.validateSubscription(
    { endpoint: 'https://127.0.0.1/a', keys }));
  assert.throws(() => push.validateSubscription(
    { endpoint: 'https://user:pass@push.example.com/a', keys }));
  assert.throws(() => push.validateSubscription({
    endpoint: 'https://push.example.com/a',
    keys: { p256dh: 'pendek', auth: keys.auth },
  }));
});

// ---------- diff transisi ----------
const site = (id, up, ssl = 90, disabled = false) => ({
  id, name: id, url: `https://${id}.example.com`, disabled,
  last: { up, http_status: up ? 200 : 503, error: up ? null : 'HTTP 503', ssl_days_left: ssl },
});
const project = (id, pipeId, status) => ({
  id, name: id, path: `pentacode/${id}`,
  pipeline: pipeId ? { id: pipeId, status, ref: 'main' } : null,
});
const T0 = new Date('2026-12-31T10:00:00Z').getTime();

test('down terkonfirmasi 2x, pulih, flap tidak spam', () => {
  // Run pertama (baseline): down 1x belum notifikasi.
  let r = monitor.computeTransitions(null,
    { sites: [site('a', false)], projects: [] }, T0);
  assert.equal(r.baseline, true);
  assert.deepEqual(r.events, []);
  // Down kedua berurutan: notifikasi down sekali.
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', false)], projects: [] }, T0 + 300e3);
  assert.deepEqual(r.events.map(e => e.type), ['site_down']);
  assert.equal(r.notifications.length, 1);
  assert.equal(r.notifications[0].url, '/sites');
  // Down ketiga: tidak diulang.
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', false)], projects: [] }, T0 + 600e3);
  assert.deepEqual(r.events, []);
  // Pulih: notifikasi pulih sekali.
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', true)], projects: [] }, T0 + 900e3);
  assert.deepEqual(r.events.map(e => e.type), ['site_recovered']);
  // Flap: down 1x lalu up — tidak ada notifikasi sama sekali.
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', false)], projects: [] }, T0 + 1200e3);
  assert.deepEqual(r.events, []);
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', true)], projects: [] }, T0 + 1500e3);
  assert.deepEqual(r.events, []);
});

test('situs disabled tidak dinotifikasi dan state dibuang', () => {
  let r = monitor.computeTransitions(null,
    { sites: [site('a', false)], projects: [] }, T0);
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', false, 90, true)], projects: [] }, T0 + 300e3);
  assert.deepEqual(r.events, []);
  assert.equal(r.nextState.sites.a, undefined);
  // Aktif lagi dalam keadaan down: streak mulai dari 1, belum notif.
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', false)], projects: [] }, T0 + 600e3);
  assert.deepEqual(r.events, []);
});

test('pipeline gagal baru sekali per id, baseline tanpa banjir', () => {
  // Baseline: pipeline yang sudah gagal dicatat, tidak dinotifikasi.
  let r = monitor.computeTransitions(null,
    { sites: [], projects: [project('p1', 10, 'failed')] }, T0);
  assert.deepEqual(r.events, []);
  // Id sama gagal lagi di run berikut: tetap diam.
  r = monitor.computeTransitions(r.nextState,
    { sites: [], projects: [project('p1', 10, 'failed')] }, T0 + 300e3);
  assert.deepEqual(r.events, []);
  // Pipeline baru gagal: notifikasi.
  r = monitor.computeTransitions(r.nextState,
    { sites: [], projects: [project('p1', 11, 'failed')] }, T0 + 600e3);
  assert.deepEqual(r.events.map(e => e.type), ['pipeline_failed']);
  assert.equal(r.notifications[0].url, '/');
  // Sukses tidak dinotifikasi; gagal berikutnya id baru dinotifikasi lagi.
  r = monitor.computeTransitions(r.nextState,
    { sites: [], projects: [project('p1', 12, 'success')] }, T0 + 900e3);
  assert.deepEqual(r.events, []);
  r = monitor.computeTransitions(r.nextState,
    { sites: [], projects: [project('p1', 13, 'failed')] }, T0 + 1200e3);
  assert.deepEqual(r.events.map(e => e.type), ['pipeline_failed']);
  // GitLab gagal diambil (projects null): ingatan tidak hilang.
  r = monitor.computeTransitions(r.nextState,
    { sites: [], projects: null }, T0 + 1500e3);
  assert.deepEqual(r.events, []);
  r = monitor.computeTransitions(r.nextState,
    { sites: [], projects: [project('p1', 13, 'failed')] }, T0 + 1800e3);
  assert.deepEqual(r.events, []);
});

test('SSL <7 hari maks 1x per hari WIB', () => {
  let r = monitor.computeTransitions(null,
    { sites: [site('a', true, 5)], projects: [] }, T0);
  assert.deepEqual(r.events.map(e => e.type), ['ssl_expiring']);
  // Run berikutnya hari yang sama: diam.
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', true, 5)], projects: [] }, T0 + 3600e3);
  assert.deepEqual(r.events, []);
  // Hari berikutnya (WIB): ingatkan lagi.
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', true, 4)], projects: [] }, T0 + 24 * 3600e3);
  assert.deepEqual(r.events.map(e => e.type), ['ssl_expiring']);
  // SSL diperpanjang: tidak ada event, penanda dibersihkan.
  r = monitor.computeTransitions(r.nextState,
    { sites: [site('a', true, 80)], projects: [] }, T0 + 25 * 3600e3);
  assert.deepEqual(r.events, []);
  assert.equal(r.nextState.sites.a.ssl_notified_day, null);
});

test('banyak situs down sekaligus digabung satu notifikasi', () => {
  const sites = ['a', 'b', 'c', 'd', 'e'].map(id => site(id, false));
  let r = monitor.computeTransitions(null, { sites, projects: [] }, T0);
  r = monitor.computeTransitions(r.nextState, { sites, projects: [] },
    T0 + 300e3);
  assert.equal(r.events.length, 5);
  assert.equal(r.notifications.length, 1);
  assert.match(r.notifications[0].title, /5 situs down/);
});

// ---------- gerbang cron ----------
test('cron tanpa secret / secret salah = 401, env kosong fail-closed', async () => {
  delete process.env.CRON_SECRET;
  let out = await handlers.handleCronCheck(
    { method: 'GET', headers: {}, query: {}, body: {} });
  assert.equal(out.status, 401);
  out = await handlers.handleCronCheck({
    method: 'GET', headers: { 'x-cron-secret': 'apa-aja' },
    query: {}, body: {},
  });
  assert.equal(out.status, 401);

  process.env.CRON_SECRET = 'rahasia-test-123';
  out = await handlers.handleCronCheck(
    { method: 'POST', headers: {}, query: {}, body: {} });
  assert.equal(out.status, 401);
  out = await handlers.handleCronCheck({
    method: 'POST', headers: { authorization: 'Bearer salah' },
    query: {}, body: {},
  });
  assert.equal(out.status, 401);
  delete process.env.CRON_SECRET;
});

// ---------- tombol aksi kontekstual: payload ----------
const WA_BTN = { action: 'wa', title: 'Kirim WA' };
const SITES_BTN = { action: 'sites', title: 'Lihat Sites', url: '/sites' };
const BOARD_BTN = { action: 'board', title: 'Lihat Pipeline', url: '/' };
const SUMMARY_BTN = { action: 'summary', title: 'Summary', url: '/summary' };
const ev = (type, ref) => ({
  type, ref, name: ref, detail: 'detail',
  url: type === 'pipeline_failed' ? '/' : '/sites',
});

test('payload tiap kejadian membawa actions kontekstual maks 2', () => {
  const single = type => monitor.toNotifications([ev(type, 'x')])[0];
  // Kejadian situs: Kirim WA (ganti Summary) + Lihat Sites.
  assert.deepEqual(single('site_down').actions, [WA_BTN, SITES_BTN]);
  assert.deepEqual(single('site_recovered').actions, [WA_BTN, SITES_BTN]);
  assert.deepEqual(single('ssl_expiring').actions, [WA_BTN, SITES_BTN]);
  assert.deepEqual(single('pipeline_failed').actions,
    [BOARD_BTN, SUMMARY_BTN]);

  // Agregat (>=4 sejenis): situs = Kirim WA ringkas + Lihat Sites;
  // pipeline tetap Summary duluan + board.
  const many = type => monitor.toNotifications(
    ['a', 'b', 'c', 'd'].map(ref => ev(type, ref)))[0];
  assert.deepEqual(many('site_down').actions, [WA_BTN, SITES_BTN]);
  assert.deepEqual(many('ssl_expiring').actions, [WA_BTN, SITES_BTN]);
  assert.deepEqual(many('pipeline_failed').actions,
    [SUMMARY_BTN, BOARD_BTN]);

  // Tes: dua tombol contoh yang jujur.
  const t = monitor.testNotification();
  assert.deepEqual(t.actions, [WA_BTN, SITES_BTN]);
  assert.match(t.wa_text, /contoh tombol Kirim WA/);
  assert.match(t.body, /contoh tombol kontekstual/);
  assert.equal(t.url, '/summary');

  // Url tombol (bila ada) hanya path internal board; tombol WA
  // tidak membawa url sama sekali, hanya wa_text di payload.
  for (const n of [single('site_down'), many('pipeline_failed'), t]) {
    assert.ok(n.actions.length <= 2);
    for (const a of n.actions) {
      if (a.action === 'wa') assert.equal(a.url, undefined);
      else assert.ok(['/', '/sites', '/summary'].includes(a.url));
      assert.ok(a.title.length <= 20);
    }
  }
  assert.ok(single('site_down').wa_text);
  assert.ok(many('site_down').wa_text);
  assert.equal(single('pipeline_failed').wa_text, undefined);
});

// ---------- tombol aksi kontekstual: service worker ----------
// sw.js di-load di vm dengan self/clients/registration palsu,
// event push + notificationclick disimulasikan persis bentuknya.
const UA_ANDROID_SW = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const UA_DESKTOP_SW = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const UA_IPHONE_SW = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
// Intent lengkap alpha.12 yang harus dibangun SW di Android,
// format persis waIntentUrl public/wa.js.
const intentWa = text => 'intent://send?text=' +
  encodeURIComponent(text) +
  '#Intent;scheme=whatsapp' +
  ';action=android.intent.action.VIEW' +
  ';category=android.intent.category.BROWSABLE' +
  ';package=com.whatsapp' +
  ';S.browser_fallback_url=' +
  encodeURIComponent('https://wa.me/?text=' +
    encodeURIComponent(text)) +
  ';end';

function loadSw({ maxActions = 2, showImpl = null, clients = [],
  userAgent = UA_ANDROID_SW, openWindowImpl = null } = {}) {
  // maxActions null = Notification tidak ada sama sekali di scope SW.
  const listeners = {};
  const shown = [];
  const opened = [];
  const navigated = [];
  const focused = [];
  const self = {
    location: { origin: 'https://board.example' },
    navigator: { userAgent },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    skipWaiting: () => {},
    registration: {
      showNotification: showImpl || (async (title, options) => {
        // Snapshot JSON: meniru structured-clone data notifikasi
        // sekaligus menormalkan prototype lintas realm vm.
        shown.push({ title, options: JSON.parse(JSON.stringify(options)) });
      }),
      pushManager: { subscribe: async () => { throw new Error('x'); } },
    },
    clients: {
      claim: async () => {},
      matchAll: async () => clients.map(url => ({
        url,
        navigate: async target => { navigated.push(target); },
        focus: async () => { focused.push(url); },
      })),
      // Meniru clients.openWindow asli: resolve WindowClient
      // (truthy) bila jendela kebuka; openWindowImpl bisa menolak
      // (skema kustom tidak didukung) / resolve null buat tes
      // fallback deeplink WA.
      openWindow: async target => {
        opened.push(target);
        if (openWindowImpl) return openWindowImpl(target);
        return { url: target };
      },
    },
  };
  const sandbox = {
    self, console, URL, Set, Object, Array, Number, String, Promise,
    navigator: { userAgent },
    caches: { open: async () => ({ addAll: async () => {}, put: async () => {} }),
      keys: async () => [], delete: async () => true,
      match: async () => undefined },
    fetch: async () => { throw new Error('offline'); },
  };
  if (maxActions !== null) {
    sandbox.Notification = { maxActions };
  }
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8'),
    sandbox, { filename: 'sw.js' });

  async function dispatchPush(payload) {
    let waited;
    listeners.push({
      data: payload === null ? null : {
        json: () => payload, text: () => JSON.stringify(payload),
      },
      waitUntil: p => { waited = p; },
    });
    await waited;
    return shown[shown.length - 1];
  }
  async function dispatchClick(notification, action = '') {
    let waited;
    let closed = false;
    listeners.notificationclick({
      action,
      notification: { ...notification, close: () => { closed = true; } },
      waitUntil: p => { waited = p; },
    });
    await waited;
    assert.equal(closed, true);
  }
  return { dispatchPush, dispatchClick, shown, opened, navigated, focused };
}

test('SW: push menampilkan tombol, klik tombol membuka URL aksi', async () => {
  const sw = loadSw();
  const n = await sw.dispatchPush({
    title: 'Situs down', body: 'a down', url: '/sites', tag: 'gb-site_down-a',
    actions: [SITES_BTN, SUMMARY_BTN],
  });
  assert.equal(n.title, 'Situs down');
  // showNotification hanya menerima {action, title} (tanpa url).
  assert.deepEqual(n.options.actions, [
    { action: 'sites', title: 'Lihat Sites' },
    { action: 'summary', title: 'Summary' },
  ]);
  assert.deepEqual(n.options.data, {
    url: '/sites', actions: { sites: '/sites', summary: '/summary' },
  });

  // Klik tombol Summary -> /summary (bukan url badan /sites).
  await sw.dispatchClick(n.options, 'summary');
  assert.deepEqual(sw.opened, ['/summary']);
  // Klik tombol Sites -> /sites.
  await sw.dispatchClick(n.options, 'sites');
  assert.deepEqual(sw.opened, ['/summary', '/sites']);
  // Klik badan -> perilaku lama (url badan).
  await sw.dispatchClick(n.options, '');
  assert.deepEqual(sw.opened, ['/summary', '/sites', '/sites']);
  // Aksi tak dikenal -> jatuh ke url badan, bukan error/eksternal.
  await sw.dispatchClick(n.options, 'tidak-ada');
  assert.equal(sw.opened[3], '/sites');
});

test('SW: klik tombol fokus + navigate tab board yang sudah terbuka',
  async () => {
    const sw = loadSw({ clients: ['https://board.example/sites'] });
    const n = await sw.dispatchPush({
      title: 'Pipeline gagal', body: 'x', url: '/', tag: 't',
      actions: [BOARD_BTN, SUMMARY_BTN],
    });
    await sw.dispatchClick(n.options, 'summary');
    assert.deepEqual(sw.navigated, ['/summary']);
    assert.deepEqual(sw.focused, ['https://board.example/sites']);
    assert.deepEqual(sw.opened, []);
  });

test('SW: actions rusak/eksternal diabaikan aman', async () => {
  const sw = loadSw();
  const n = await sw.dispatchPush({
    title: 'Tes', body: 'x', url: 'https://evil.example/phish', tag: 't',
    actions: [
      { action: 'evil', title: 'Klik', url: 'https://evil.example' },
      { action: 'evil2', title: 'Klik', url: '//evil.example' },
      { action: 'evil3', title: 'Klik', url: '/\\evil.example' },
      { action: 'sites', title: 'Lihat Sites', url: '/sites' },
      { action: 'sites', title: 'Duplikat', url: '/summary' },
      { action: 'tanpa-judul', title: '', url: '/summary' },
      'bukan-objek', null, 42,
      { action: 'summary', title: 'Summary', url: '/summary' },
      { action: 'ketiga', title: 'Ketiga', url: '/report' },
    ],
  });
  // Hanya yang valid + unik + maks 2 yang tampil; url badan eksternal
  // jatuh ke /summary.
  assert.deepEqual(n.options.actions, [
    { action: 'sites', title: 'Lihat Sites' },
    { action: 'summary', title: 'Summary' },
  ]);
  assert.equal(n.options.data.url, '/summary');
  await sw.dispatchClick(n.options, 'evil');
  assert.deepEqual(sw.opened, ['/summary']);

  // actions bukan array / tidak ada: notifikasi biasa, tetap tampil.
  for (const actions of [undefined, null, 'sites', { action: 'sites' }]) {
    const plain = await sw.dispatchPush({
      title: 'Biasa', body: 'x', url: '/sites', tag: 't', actions,
    });
    assert.equal(plain.options.actions, undefined);
    assert.deepEqual(plain.options.data.actions, {});
  }
});

test('SW: tanpa dukungan actions / maxActions kecil tetap tampil',
  async () => {
    // maxActions 0 dan Notification tidak ada: tanpa tombol.
    for (const maxActions of [0, null]) {
      const sw = loadSw({ maxActions });
      const n = await sw.dispatchPush({
        title: 'Situs down', body: 'x', url: '/sites', tag: 't',
        actions: [SITES_BTN, SUMMARY_BTN],
      });
      assert.equal(n.options.actions, undefined);
      assert.equal(n.title, 'Situs down');
      await sw.dispatchClick(n.options, '');
      assert.deepEqual(sw.opened, ['/sites']);
    }
    // maxActions 1: dipotong jadi tombol pertama saja.
    const sw = loadSw({ maxActions: 1 });
    const n = await sw.dispatchPush({
      title: 'Situs down', body: 'x', url: '/sites', tag: 't',
      actions: [SITES_BTN, SUMMARY_BTN],
    });
    assert.deepEqual(n.options.actions,
      [{ action: 'sites', title: 'Lihat Sites' }]);
    assert.deepEqual(n.options.data.actions, { sites: '/sites' });
  });

test('SW: showNotification menolak actions -> ulang tanpa tombol',
  async () => {
    const calls = [];
    const sw = loadSw({
      showImpl: async (title, options) => {
        calls.push({ title, options: JSON.parse(JSON.stringify(options)) });
        if (options.actions) throw new TypeError('actions tidak didukung');
      },
    });
    await sw.dispatchPush({
      title: 'Situs down', body: 'x', url: '/sites', tag: 't',
      actions: [SITES_BTN, SUMMARY_BTN],
    });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].options.actions);
    assert.equal(calls[1].options.actions, undefined);
    assert.equal(calls[1].title, 'Situs down');
  });

test('SW: tombol Kirim WA di Android intent lengkap dari wa_text ter-encode',
  async () => {
    const sw = loadSw({ clients: ['https://board.example/sites'] });
    const text = '⚠️ a.id down (HTTP 500), dicek 00.09 WIB. ' +
      'Tolong dicek ya.';
    const n = await sw.dispatchPush({
      title: 'Situs down', body: 'a down', url: '/sites', tag: 't',
      wa_text: text, actions: [WA_BTN, SITES_BTN],
    });
    assert.deepEqual(n.options.actions, [
      { action: 'wa', title: 'Kirim WA' },
      { action: 'sites', title: 'Lihat Sites' },
    ]);
    // Teks disimpan terpisah, bukan sebagai url tombol.
    assert.deepEqual(n.options.data, {
      url: '/sites', actions: { sites: '/sites' }, wa_text: text,
    });
    // Klik Kirim WA di Android: openWindow intent lengkap
    // langsung ke aplikasi, tanpa halaman perantara
    // api.whatsapp.com/wa.me.
    await sw.dispatchClick(n.options, 'wa');
    assert.deepEqual(sw.opened, [intentWa(text)]);
    assert.deepEqual(sw.navigated, []);
    // Klik badan tetap perilaku lama.
    await sw.dispatchClick(n.options, '');
    assert.deepEqual(sw.navigated, ['/sites']);
  });

test('SW: wa_text rusak/URL mentah -> tombol WA dibuang aman',
  async () => {
    const sw = loadSw();
    const rusak = [
      undefined, '', '   ', 42, 'x'.repeat(301),
      'klik https://evil.example/phish ya',
      'baris satu\nbaris dua',
    ];
    for (const wa_text of rusak) {
      const n = await sw.dispatchPush({
        title: 'Situs down', body: 'x', url: '/sites', tag: 't',
        wa_text, actions: [WA_BTN, SITES_BTN],
      });
      assert.deepEqual(n.options.actions,
        [{ action: 'sites', title: 'Lihat Sites' }], String(wa_text));
      assert.equal(n.options.data.wa_text, undefined);
    }
    // Action WA yang menyelundupkan url eksternal: url diabaikan,
    // yang dibuka tetap intent WhatsApp dari teks valid.
    const n = await sw.dispatchPush({
      title: 'Situs down', body: 'x', url: '/sites', tag: 't',
      wa_text: '⚠️ a.id down, tolong dicek ya.',
      actions: [
        { action: 'wa', title: 'Kirim WA', url: 'https://evil.example' },
        SITES_BTN,
      ],
    });
    await sw.dispatchClick(n.options, 'wa');
    assert.deepEqual(sw.opened,
      [intentWa('⚠️ a.id down, tolong dicek ya.')]);
    // Data klik yang dimanipulasi (teks jadi URL): jatuh ke badan.
    await sw.dispatchClick(
      { data: { url: '/sites', actions: {},
        wa_text: 'https://evil.example' } }, 'wa');
    assert.equal(sw.opened[1], '/sites');
  });

test('SW: maxActions 1 pada kejadian situs menyisakan Kirim WA',
  async () => {
    const sw = loadSw({ maxActions: 1 });
    const n = await sw.dispatchPush({
      title: 'Situs down', body: 'x', url: '/sites', tag: 't',
      wa_text: '⚠️ a.id down, tolong dicek ya.',
      actions: [WA_BTN, SITES_BTN],
    });
    assert.deepEqual(n.options.actions,
      [{ action: 'wa', title: 'Kirim WA' }]);
    assert.equal(n.options.data.wa_text, '⚠️ a.id down, tolong dicek ya.');
  });

test('SW: intent/deeplink WA ditolak/null -> fallback wa.me; desktop wa.me langsung',
  async () => {
    const text = '⚠️ a.id down, tolong dicek ya.';
    const deep = intentWa(text);
    const web = 'https://wa.me/?text=' + encodeURIComponent(text);
    const payload = {
      title: 'Situs down', body: 'a down', url: '/sites', tag: 't',
      wa_text: text, actions: [WA_BTN, SITES_BTN],
    };

    // Browser menolak intent dari SW (promise reject).
    const menolak = loadSw({
      openWindowImpl: async target => {
        if (target.startsWith('intent://')) {
          throw new TypeError('intent tidak didukung');
        }
        return { url: target };
      },
    });
    const n1 = await menolak.dispatchPush(payload);
    await menolak.dispatchClick(n1.options, 'wa');
    assert.deepEqual(menolak.opened, [deep, web]);

    // openWindow resolve null (tidak ada jendela kebuka).
    const nol = loadSw({
      openWindowImpl: async target =>
        target.startsWith('intent://') ? null : { url: target },
    });
    const n2 = await nol.dispatchPush(payload);
    await nol.dispatchClick(n2.options, 'wa');
    assert.deepEqual(nol.opened, [deep, web]);

    // Desktop: langsung wa.me, intent/deeplink tidak dicoba.
    const desk = loadSw({ userAgent: UA_DESKTOP_SW });
    const n3 = await desk.dispatchPush(payload);
    await desk.dispatchClick(n3.options, 'wa');
    assert.deepEqual(desk.opened, [web]);

    // Intent berhasil (resolve client): wa.me tidak ikut kebuka.
    const okSw = loadSw();
    const n4 = await okSw.dispatchPush(payload);
    await okSw.dispatchClick(n4.options, 'wa');
    assert.deepEqual(okSw.opened, [deep]);

    // HP non-Android (iOS): tetap deeplink whatsapp://, dan
    // penolakan jatuh ke wa.me.
    const ios = loadSw({ userAgent: UA_IPHONE_SW });
    const n5 = await ios.dispatchPush(payload);
    await ios.dispatchClick(n5.options, 'wa');
    assert.deepEqual(ios.opened,
      ['whatsapp://send?text=' + encodeURIComponent(text)]);
    const iosTolak = loadSw({
      userAgent: UA_IPHONE_SW,
      openWindowImpl: async target => {
        if (target.startsWith('whatsapp://')) {
          throw new TypeError('skema tidak didukung');
        }
        return { url: target };
      },
    });
    const n6 = await iosTolak.dispatchPush(payload);
    await iosTolak.dispatchClick(n6.options, 'wa');
    assert.deepEqual(iosTolak.opened,
      ['whatsapp://send?text=' + encodeURIComponent(text), web]);
  });
