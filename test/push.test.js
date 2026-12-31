// Harness push notification: vektor RFC 8291, JWT VAPID, stub push
// service, diff transisi anti-spam, gerbang secret cron.
// Jalan: npm test (node --test, tanpa dependency).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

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
