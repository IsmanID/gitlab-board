// test/activity.test.js — aktivitas pipeline 30 hari (tinggi menara 3D).
// Mode MOCK: bentuk payload, cap dinyatakan, id cocok dengan board mock,
// dan handler ?activity=1 numpang endpoint board (tanpa function baru).
process.env.MOCK = '1';
const test = require('node:test');
const assert = require('node:assert');
const core = require('../lib/core');
const handlers = require('../lib/handlers');

test('buildActivity mock: window 30 hari, cap dinyatakan, count per project', async () => {
  const a = await core.buildActivity();
  assert.strictEqual(a.window_days, 30);
  assert.strictEqual(a.cap_pages, 3);
  assert.strictEqual(a.cap_per_page, 100);
  assert.ok(a.generated_at);
  assert.ok(a.projects.length >= 15);
  for (const row of a.projects) {
    assert.strictEqual(typeof row.id, 'number');
    assert.strictEqual(typeof row.count, 'number');
    assert.strictEqual(row.capped, false);
  }
  const counts = a.projects.map(r => r.count);
  assert.ok(Math.max(...counts) >= 100, 'ada menara tinggi contoh');
  assert.ok(counts.includes(0), 'ada project tanpa aktivitas (fondasi)');
});

test('id aktivitas cocok dengan id board mock (menara ketemu datanya)', async () => {
  const board = await core.buildBoard();
  const a = await core.buildActivity();
  const actIds = new Set(a.projects.map(r => r.id));
  for (const p of board.projects) assert.ok(actIds.has(p.id), p.path);
  const none = board.projects.filter(p => !p.pipeline);
  assert.ok(none.length >= 2, 'mock punya project belum ada pipeline');
});

test('cached menghormati TTL khusus aktivitas (1 jam)', async () => {
  let calls = 0;
  const fn = async () => ++calls;
  assert.strictEqual(await core.cached('uji-ttl', fn, core.ACTIVITY_TTL_MS), 1);
  assert.strictEqual(await core.cached('uji-ttl', fn, core.ACTIVITY_TTL_MS), 1);
  assert.strictEqual(core.ACTIVITY_TTL_MS, 3600e3);
});

test('handler board ?activity=1 membalas payload aktivitas + cache 1 jam', async () => {
  const out = await handlers.handleBoard({
    method: 'GET', headers: {}, query: {activity: '1'}, body: {}, socket: {},
  });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.json.window_days, 30);
  assert.match(out.headers['Cache-Control'], /s-maxage=3600/);
});
