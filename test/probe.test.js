// test/probe.test.js — alpha.19: situs lambat tapi sehat tidak
// divonis down (timeout di-retry sekali lebih lama di dalam budget
// bulk), kegagalan nyata tetap down, deadline total mengalahkan
// body trickle, wp-json lambat tidak mengubah up/down, dan load
// time tampil format Indonesia di kartu Sites.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const wp = require('../lib/wp');

// Stub lokal: /cepat, /lambat (delay), /hang (tidak menjawab),
// /trickle (header langsung, body menetes), /error500,
// /wp-lambat (homepage cepat, /wp-json/ menggantung).
function startStub() {
  const hits = {};
  const server = http.createServer((req, res) => {
    hits[req.url] = (hits[req.url] || 0) + 1;
    const done = (code, body) => {
      if (res.destroyed) return;
      res.writeHead(code, { 'Content-Type': 'text/html' });
      res.end(body);
    };
    if (req.url.startsWith('/lambat')) {
      setTimeout(() => done(200, '<html>lambat tapi sehat</html>'), 450);
    } else if (req.url.startsWith('/hang')) {
      setTimeout(() => done(200, 'terlambat'), 5000);
    } else if (req.url.startsWith('/trickle')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      let n = 0;
      const iv = setInterval(() => {
        if (res.destroyed || ++n > 30) { clearInterval(iv); if (!res.destroyed) res.end(); return; }
        res.write('<p>menetes</p>');
      }, 100);
      res.on('close', () => clearInterval(iv));
    } else if (req.url.startsWith('/error500')) {
      done(500, 'boom');
    } else if (req.url.includes('/wp-json')) {
      setTimeout(() => done(200, '{}'), 5000);
    } else {
      done(200, '<html>cepat</html>');
    }
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      server, hits,
      base: `http://127.0.0.1:${server.address().port}`,
    }));
  });
}

test('situs lambat sehat: timeout fase 1, up sesudah retry', async (t) => {
  const { server, base } = await startStub();
  t.after(() => server.close());
  const [r] = await wp.probeMany([{ url: `${base}/lambat` }], {
    allowPrivate: true, skipWpJson: true,
    timeoutMs: 150, retryTimeoutMs: 3000, budgetMs: 10000,
  });
  assert.equal(r.up, true);
  assert.equal(r.http_status, 200);
  assert.equal(r.attempts, 2);
  assert.ok(r.latency_ms >= 400, `latency ${r.latency_ms}`);
  assert.equal(r.error, null);
});

test('situs hang beneran: tetap down, error jujur 2x coba', async (t) => {
  const { server, base } = await startStub();
  t.after(() => server.close());
  const t0 = Date.now();
  const [r] = await wp.probeMany([{ url: `${base}/hang` }], {
    allowPrivate: true, skipWpJson: true,
    timeoutMs: 150, retryTimeoutMs: 400, budgetMs: 10000,
  });
  assert.equal(r.up, false);
  assert.equal(r.attempts, 2);
  assert.match(r.error, /Timeout \(dicoba 2x/);
  assert.ok(Date.now() - t0 < 3000, 'tidak menunggu server hang');
});

test('HTTP 500 tetap down tanpa retry; cepat up 1x coba', async (t) => {
  const { server, base, hits } = await startStub();
  t.after(() => server.close());
  const [bad, good] = await wp.probeMany(
    [{ url: `${base}/error500` }, { url: `${base}/cepat` }],
    { allowPrivate: true, skipWpJson: true, timeoutMs: 2000, budgetMs: 10000 });
  assert.equal(bad.up, false);
  assert.equal(bad.http_status, 500);
  assert.equal(bad.attempts, 1);
  assert.equal(hits['/error500'], 1);
  assert.equal(good.up, true);
  assert.equal(good.attempts, 1);
  assert.ok(good.latency_ms < 1000);
});

test('body trickle dipotong deadline total, bukan socket idle', async (t) => {
  const { server, base } = await startStub();
  t.after(() => server.close());
  const t0 = Date.now();
  const r = await wp.probeSite({ url: `${base}/trickle` }, {
    allowPrivate: true, skipWpJson: true, timeoutMs: 500,
  });
  assert.equal(r.up, false);
  assert.equal(r.error, 'Timeout');
  assert.ok(Date.now() - t0 < 2000, `wall ${Date.now() - t0}ms`);
});

test('wp-json menggantung tidak membuat situs sehat down', async (t) => {
  const { server, base } = await startStub();
  t.after(() => server.close());
  const t0 = Date.now();
  const r = await wp.probeSite({ url: `${base}/cepat` }, {
    allowPrivate: true, timeoutMs: 2000, wpJsonTimeoutMs: 300,
  });
  assert.equal(r.up, true);
  assert.equal(r.http_status, 200);
  assert.ok(Date.now() - t0 < 2500);
});

test('budget bulk memotong bulk check situs hang', async (t) => {
  const { server, base } = await startStub();
  t.after(() => server.close());
  const sites = Array.from({ length: 6 }, () => ({ url: `${base}/hang` }));
  const t0 = Date.now();
  const results = await wp.probeMany(sites, {
    allowPrivate: true, skipWpJson: true,
    timeoutMs: 5000, retryTimeoutMs: 5000, budgetMs: 900, concurrency: 3,
  });
  assert.equal(results.length, 6);
  assert.ok(results.every(r => !r.up));
  assert.ok(Date.now() - t0 < 2500, `wall ${Date.now() - t0}ms`);
});

test('summary menghitung situs lambat >3 dtk (tetap up)', () => {
  const mk = (up, latency_ms) => ({
    id: String(Math.random()), url: 'https://x.id', disabled: false,
    last: { up, latency_ms, stack: [], ssl_days_left: 90 },
  });
  const sum = wp.summary([mk(true, 8700), mk(true, 1200), mk(false, null)]);
  assert.equal(sum.up, 2);
  assert.equal(sum.down, 1);
  assert.equal(sum.slow, 1);
});

test('load time kartu: format koma Indonesia + tier warna + tooltip jujur', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /function fmtLoadTime/);
  assert.match(html, /toFixed\(1\)\.replace\('\.', ','\) \+ ' dtk'/);
  assert.match(html, /ms > 8000.*lt-bad/s);
  assert.match(html, /ms > 3000.*lt-warn/s);
  assert.match(html, /Load time <b>/);
  assert.match(html, /bukan full page/);
  assert.match(html, /Lambat >3 dtk/);
  // Logika format persis seperti di UI.
  const fmt = ms => ms < 1000 ? Math.round(ms) + ' ms'
    : (ms / 1000).toFixed(1).replace('.', ',') + ' dtk';
  assert.equal(fmt(850), '850 ms');
  assert.equal(fmt(1200), '1,2 dtk');
  assert.equal(fmt(8700), '8,7 dtk');
});
