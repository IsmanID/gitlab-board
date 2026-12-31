// lib/core.js — logika inti gitlab-board, dipakai bersama server.js (Docker)
// dan Vercel Functions (api/*.js). Tanpa dependency.
//
// Env:
//   GITLAB_BASE_URL   mis. https://git.pentacode.id
//   GITLAB_API_TOKEN  PAT scope read_api
//   GITLAB_GROUP_ID   opsional; kalau kosong ambil semua project membership
//   CACHE_TTL_SECONDS default 45 (jaga-jaga biar GitLab nggak dibombardir)
//   MOCK=1            data contoh, buat lihat tampilan tanpa token
const APP_VERSION = '0.9.0-alpha.10';

const BASE = (process.env.GITLAB_BASE_URL || 'https://git.pentacode.id').replace(/\/$/, '');
const TOKEN = process.env.GITLAB_API_TOKEN || '';
const GROUP_ID = process.env.GITLAB_GROUP_ID || '';
const TTL = parseInt(process.env.CACHE_TTL_SECONDS || '45', 10) * 1000;
const MOCK = process.env.MOCK === '1';
const WIB = 7 * 3600e3; // bucket report pakai zona Asia/Jakarta

// ---------- GitLab API ----------
async function gl(path) {
  const res = await fetch(`${BASE}/api/v4${path}`, {
    headers: { 'PRIVATE-TOKEN': TOKEN },
  });
  if (!res.ok) throw new Error(`GitLab ${res.status} ${path}`);
  return { data: await res.json(), total: res.headers.get('x-total') };
}

// Ambil beberapa halaman dengan cap wajar (jangan bombardir GitLab kantor).
async function glAll(path, maxPages = 5) {
  const sep = path.includes('?') ? '&' : '?';
  let out = [];
  for (let page = 1; page <= maxPages; page++) {
    const { data } = await gl(`${path}${sep}per_page=100&page=${page}`);
    out = out.concat(data);
    if (data.length < 100) break;
  }
  return out;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  }));
  return out;
}

async function listProjects() {
  // Pagination penuh (cap 10 halaman = 1000 project) untuk kedua jalur:
  // dulu cuma halaman pertama per_page=100, project ke-101+ tidak pernah
  // tampil di board. Urutan last_activity_at bisa bergeser antarhalaman,
  // jadi dedupe per id. Cache 45 detik di cached() tetap menjaga GitLab.
  const path = GROUP_ID
    ? `/groups/${GROUP_ID}/projects?include_subgroups=true&order_by=last_activity_at&sort=desc`
    : `/projects?membership=true&order_by=last_activity_at&sort=desc`;
  const data = await glAll(path, 10);
  const seen = new Set();
  return data.filter(p => !p.archived && !seen.has(p.id) && seen.add(p.id));
}

function groupOf(p) {
  const ns = (p.namespace && p.namespace.full_path) || '';
  const top = ns.split('/')[0];
  if (top) return top;
  const parts = (p.path_with_namespace || '').split('/');
  return parts.length > 1 ? parts[0] : '(tanpa grup)';
}

// Pipeline terakhir project: branch utama dulu, fallback branch mana
// pun (mis. vines: default master, semua pipeline di staging) supaya
// project seperti itu tidak tampil tanpa pipeline sama sekali.
async function latestPipeline(p) {
  const branch = p.default_branch || 'main';
  const first = await gl(
    `/projects/${p.id}/pipelines?ref=${encodeURIComponent(branch)}&per_page=1`)
    .catch(() => ({ data: [] }));
  if (first.data[0]) return { pipe: first.data[0], fallback: false };
  const any = await gl(`/projects/${p.id}/pipelines?per_page=1`)
    .catch(() => ({ data: [] }));
  return { pipe: any.data[0] || null, fallback: !!any.data[0] };
}

async function projectBoard(p) {
  const branch = p.default_branch || 'main';
  const [latest, commits, mrs] = await Promise.all([
    latestPipeline(p),
    gl(`/projects/${p.id}/repository/commits?ref_name=${encodeURIComponent(branch)}&per_page=1`).catch(() => ({ data: [] })),
    gl(`/projects/${p.id}/merge_requests?state=opened&per_page=1`).catch(() => ({ data: [], total: null })),
  ]);
  const pipe = latest.pipe;
  const pipeFallback = latest.fallback;
  let jobs = [];
  if (pipe) {
    const j = await gl(`/projects/${p.id}/pipelines/${pipe.id}/jobs?per_page=100`).catch(() => ({ data: [] }));
    jobs = j.data.map(x => ({
      id: x.id,
      name: x.name, stage: x.stage, status: x.status,
      duration: x.duration, web_url: x.web_url,
      artifacts_file: x.artifacts_file
        ? { filename: x.artifacts_file.filename, size: x.artifacts_file.size }
        : null,
      artifact_download_url: x.artifacts_file
        ? `${p.web_url}/-/jobs/${x.id}/artifacts/download` : null,
      artifact_browse_url: x.artifacts_file
        ? `${p.web_url}/-/jobs/${x.id}/artifacts/browse` : null,
    }));
  }
  const c = commits.data[0] || null;
  return {
    id: p.id,
    name: p.name,
    path: p.path_with_namespace,
    group: groupOf(p),
    web_url: p.web_url,
    branch,
    last_activity_at: p.last_activity_at,
    open_mrs: mrs.total !== null ? parseInt(mrs.total, 10) : null,
    pipeline: pipe && {
      id: pipe.id, status: pipe.status, ref: pipe.ref, fallback: pipeFallback,
      sha: pipe.sha ? pipe.sha.slice(0, 8) : null,
      web_url: pipe.web_url, created_at: pipe.created_at, jobs,
    },
    last_commit: c && {
      short_id: c.short_id, title: c.title,
      author_name: c.author_name, author_email: c.author_email,
      committed_date: c.committed_date,
      web_url: `${p.web_url}/-/commit/${c.id}`,
    },
  };
}

async function buildBoard() {
  if (MOCK) return mockBoard();
  const projects = await listProjects();
  const board = await pool(projects, 4, projectBoard);
  return { version: APP_VERSION, generated_at: new Date().toISOString(), projects: board };
}

// Versi ringan buat pemeriksa berkala (cron push): pipeline terakhir
// per project saja, tanpa jobs/commit/MR. Throw bila daftar project
// gagal diambil, supaya pemanggil tidak menganggap "tidak ada yang
// gagal" padahal GitLab sedang tidak terjangkau.
async function listLatestPipelines() {
  if (MOCK) {
    return mockBoard().projects.map(p => ({
      id: p.id, name: p.name, path: p.path,
      pipeline: p.pipeline && {
        id: p.pipeline.id, status: p.pipeline.status, ref: p.pipeline.ref,
        created_at: p.pipeline.created_at,
      },
    }));
  }
  const projects = await listProjects();
  return pool(projects, 4, async (p) => {
    const { pipe } = await latestPipeline(p);
    return {
      id: p.id, name: p.name, path: p.path_with_namespace,
      pipeline: pipe && {
        id: pipe.id, status: pipe.status, ref: pipe.ref,
        created_at: pipe.created_at,
      },
    };
  });
}

// ---------- report: bucket hari/minggu/bulan (WIB) ----------
const RANGES = { day: 14, week: 12, month: 12 };
const MONTHS_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

// Awal bucket (epoch ms, patokan WIB) untuk sebuah timestamp.
function bucketStart(ts, by) {
  const d = new Date(ts + WIB);
  if (by === 'month') {
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - WIB;
  }
  const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - WIB;
  if (by === 'day') return dayStart;
  const dow = (d.getUTCDay() + 6) % 7; // Senin = 0
  return dayStart - dow * 86400e3;
}

function bucketLabel(start, by) {
  const d = new Date(start + WIB);
  if (by === 'month') return `${MONTHS_ID[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
  return `${d.getUTCDate()} ${MONTHS_ID[d.getUTCMonth()]}`;
}

function makeBuckets(by) {
  const count = RANGES[by];
  const nowStart = bucketStart(Date.now(), by);
  const starts = [];
  for (let i = count - 1; i >= 0; i--) {
    if (by === 'month') {
      const d = new Date(nowStart + WIB);
      starts.push(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1) - WIB);
    } else {
      starts.push(nowStart - i * (by === 'week' ? 7 : 1) * 86400e3);
    }
  }
  return starts.map(start => ({
    start: new Date(start).toISOString(),
    label: bucketLabel(start, by),
    commits: 0, pipe_success: 0, pipe_failed: 0,
  }));
}

async function buildReport(by) {
  if (MOCK) return mockReport(by);
  const buckets = makeBuckets(by);
  const sinceMs = new Date(buckets[0].start).getTime();
  const since = new Date(sinceMs).toISOString();
  const indexOf = ts => {
    const b = bucketStart(ts, by);
    return buckets.findIndex(x => new Date(x.start).getTime() === b);
  };

  const projects = await listProjects();
  const perProject = await pool(projects, 4, async (p) => {
    const branch = p.default_branch || 'main';
    const [commits, pipes] = await Promise.all([
      glAll(`/projects/${p.id}/repository/commits?ref_name=${encodeURIComponent(branch)}&since=${encodeURIComponent(since)}`)
        .catch(() => []),
      glAll(`/projects/${p.id}/pipelines?ref=${encodeURIComponent(branch)}&updated_after=${encodeURIComponent(since)}`)
        .catch(() => []),
    ]);
    return { project: p, commits, pipes };
  });

  const committers = {};
  let pipeOk = 0, pipeFail = 0, pipeOther = 0;
  const stale = [];
  const staleCutoff = Date.now() - 14 * 86400e3;
  for (const { project, commits, pipes } of perProject) {
    for (const c of commits) {
      const k = c.author_name || c.author_email || '?';
      committers[k] = (committers[k] || 0) + 1;
      const i = indexOf(new Date(c.committed_date).getTime());
      if (i >= 0) buckets[i].commits++;
    }
    for (const pl of pipes) {
      const i = indexOf(new Date(pl.created_at).getTime());
      if (pl.status === 'success') { pipeOk++; if (i >= 0) buckets[i].pipe_success++; }
      else if (pl.status === 'failed') { pipeFail++; if (i >= 0) buckets[i].pipe_failed++; }
      else pipeOther++;
    }
    if (new Date(project.last_activity_at).getTime() < staleCutoff) {
      stale.push({ name: project.name, path: project.path_with_namespace, group: groupOf(project), last_activity_at: project.last_activity_at, web_url: project.web_url });
    }
  }
  return {
    version: APP_VERSION, generated_at: new Date().toISOString(), by,
    range_label: by === 'day' ? '14 hari terakhir' : by === 'week' ? '12 minggu terakhir' : '12 bulan terakhir',
    series: buckets,
    committers: Object.entries(committers).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    pipelines: { success: pipeOk, failed: pipeFail, other: pipeOther },
    stale,
  };
}

// ---------- aktivitas pipeline 30 hari (tinggi menara view 3D) ----------
// Jumlah pipeline per project dalam 30 hari terakhir, semua branch
// (tinggi menara = seberapa sering project ini jalan pipeline, bukan
// cuma branch utama). Satu request per project: total diambil dari
// header x-total GitLab (pola yang sama dengan open MR di board),
// jadi tidak perlu pagination. Kalau header itu tidak ada, fallback
// menghitung halaman demi halaman dengan cap ACTIVITY_CAP_PAGES
// halaman x 100 — project yang kena cap ditandai capped:true dan
// angkanya dibaca sebagai "≥" di UI, bukan angka pasti.
// Cache jauh lebih lama dari board (1 jam): aktivitas 30 hari tidak
// berubah berarti dalam semenit, dan ini menghemat GitLab kantor.
const ACTIVITY_WINDOW_DAYS = 30;
const ACTIVITY_CAP_PAGES = 3;
const ACTIVITY_TTL_MS = 3600e3;

async function projectActivity(p, since) {
  const base = `/projects/${p.id}/pipelines?updated_after=${encodeURIComponent(since)}`;
  const first = await gl(`${base}&per_page=100&page=1`);
  const total = first.total !== null && first.total !== undefined
    ? parseInt(first.total, 10) : NaN;
  if (Number.isFinite(total)) return { count: total, capped: false };
  // Fallback tanpa x-total: hitung isi halaman sampai cap.
  let count = first.data.length;
  let page = 1;
  while (count === page * 100 && page < ACTIVITY_CAP_PAGES) {
    page++;
    const next = await gl(`${base}&per_page=100&page=${page}`);
    count += next.data.length;
    if (next.data.length < 100) break;
  }
  return { count, capped: count >= ACTIVITY_CAP_PAGES * 100 };
}

async function buildActivity() {
  const since = new Date(Date.now() - ACTIVITY_WINDOW_DAYS * 86400e3).toISOString();
  if (MOCK) return mockActivity(since);
  const projects = await listProjects();
  const rows = await pool(projects, 4, async (p) => {
    try {
      const a = await projectActivity(p, since);
      return { id: p.id, count: a.count, capped: a.capped };
    } catch (_) {
      // Satu project gagal tidak menggagalkan kota: count null =
      // tinggi seragam untuk project itu, dinyatakan di UI.
      return { id: p.id, count: null, capped: false };
    }
  });
  return {
    version: APP_VERSION, generated_at: new Date().toISOString(),
    window_days: ACTIVITY_WINDOW_DAYS, cap_pages: ACTIVITY_CAP_PAGES,
    cap_per_page: 100, since, projects: rows,
  };
}

// ---------- cache ----------
const cache = new Map();
async function cached(key, fn, ttlMs) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (ttlMs || TTL)) return hit.data;
  const data = await fn();
  cache.set(key, { at: Date.now(), data });
  return data;
}

// ---------- mock ----------
function mockBoard() {
  const now = Date.now();
  let seq = 100;
  const mk = (group, name, status, author, hoursAgo, jobs, mrs) => ({
    id: seq++, name, path: `${group}/${name}`, group, web_url: '#', branch: 'main',
    last_activity_at: new Date(now - hoursAgo * 3600e3).toISOString(), open_mrs: mrs,
    pipeline: { id: 150 + seq, status, ref: 'main', sha: 'a1b2c3d4', web_url: '#',
      created_at: new Date(now - hoursAgo * 3600e3).toISOString(),
      jobs: jobs.map(([n, s, art]) => ({
        id: seq * 10 + n.length, name: n, stage: 'test', status: s, duration: 42, web_url: '#',
        artifacts_file: art ? { filename: art[0], size: art[1] } : null,
        artifact_download_url: art ? '#' : null,
        artifact_browse_url: art ? '#' : null,
      })) },
    last_commit: { short_id: 'a1b2c3d4', title: 'fix: contoh commit terakhir yang judulnya agak panjang biar kelihatan truncate-nya',
      author_name: author, author_email: 'x@pentacode.id',
      committed_date: new Date(now - hoursAgo * 3600e3).toISOString(), web_url: '#' },
  });
  const mkNone = (group, name, author, hoursAgo) => ({
    id: seq++, name, path: `${group}/${name}`, group, web_url: '#', branch: 'main',
    last_activity_at: new Date(now - hoursAgo * 3600e3).toISOString(), open_mrs: 0,
    pipeline: null,
    last_commit: { short_id: 'a1b2c3d4', title: 'chore: siapkan repo, pipeline belum dipasang',
      author_name: author, author_email: 'x@pentacode.id',
      committed_date: new Date(now - hoursAgo * 3600e3).toISOString(), web_url: '#' },
  });
  return { version: APP_VERSION, generated_at: new Date().toISOString(), projects: [
    mk('pentacode', 'poinq', 'success', 'Isman', 1,
      [['preflight', 'success'], ['php-lint', 'success'], ['phpunit', 'success', ['coverage.zip', 1843200]], ['deploy-production', 'success']], 2),
    mk('pentacode', 'sovi', 'success', 'Isman', 26,
      [['preflight', 'success'], ['phpunit', 'success'], ['deploy-production', 'success']], 0),
    mk('pentacode', 'sakatonik-goes-to-korea', 'failed', 'Kenny', 5,
      [['preflight', 'success'], ['semgrep', 'failed', ['semgrep-report.zip', 94208]], ['deploy-production', 'skipped']], 1),
    mk('pentacode', 'printex-admin', 'failed', 'Siddiq', 0.9,
      [['preflight', 'success'], ['phpunit', 'failed'], ['deploy-production', 'skipped']], 1),
    mk('pentacode', 'odakan', 'success', 'Isman', 5,
      [['preflight', 'success'], ['phpunit', 'success'], ['deploy-production', 'success']], 0),
    mk('pentacode', 'localice', 'running', 'Isman', 0.1,
      [['preflight', 'success'], ['phpunit', 'running'], ['deploy-production', 'pending']], 1),
    mk('pentacode', 'mgp', 'success', 'Siddiq', 20,
      [['preflight', 'success'], ['deploy-production', 'success']], 0),
    mkNone('pentacode', 'vines', 'Siddiq', 72),
    mk('djarum', 'djarum-mcd', 'running', 'Siddiq', 0.2,
      [['preflight', 'success'], ['phpunit', 'running'], ['deploy-production', 'pending']], 0),
    mk('djarum', 'mypoint', 'pending', 'Faisal', 3,
      [['preflight', 'pending'], ['phpunit', 'created']], 3),
    mk('djarum', 'dcdc', 'canceled', 'Kenny', 50,
      [['preflight', 'success'], ['phpunit', 'canceled']], 0),
    mk('internal', 'bib-lembang', 'skipped', 'Faisal', 96,
      [['preflight', 'skipped']], 1),
    mk('internal', 'nishikigoi-alliance', 'success', 'Siddiq', 8,
      [['preflight', 'success'], ['phpunit', 'success', ['test-results.zip', 512000]], ['deploy-production', 'success']], 0),
    mk('internal', 'gitlab-board', 'success', 'Isman', 10,
      [['preflight', 'success'], ['phpunit', 'success']], 0),
    mkNone('internal', 'pantawlink', 'Isman', 30),
  ]};
}

// Aktivitas contoh per nama project mock (pipeline/30 hari), biar
// tinggi menara kota 3D kelihatan bervariasi di mode MOCK.
const MOCK_ACTIVITY = {
  poinq: 112, sovi: 38, 'sakatonik-goes-to-korea': 54, 'printex-admin': 58,
  odakan: 41, localice: 66, mgp: 29, vines: 0, 'djarum-mcd': 71,
  mypoint: 86, dcdc: 24, 'bib-lembang': 63, 'nishikigoi-alliance': 33,
  'gitlab-board': 34, pantawlink: 0,
};
function mockActivity(since) {
  return {
    version: APP_VERSION, generated_at: new Date().toISOString(),
    window_days: ACTIVITY_WINDOW_DAYS, cap_pages: ACTIVITY_CAP_PAGES,
    cap_per_page: 100, since,
    projects: mockBoard().projects.map(p => ({
      id: p.id, count: MOCK_ACTIVITY[p.name] ?? 12, capped: false,
    })),
  };
}

function mockReport(by) {
  const buckets = makeBuckets(by);
  // Deret contoh deterministik biar grafik kelihatan hidup di tiga granularitas.
  buckets.forEach((b, i) => {
    b.commits = Math.round(14 + 11 * Math.sin(i * 1.7) + (i % 3) * 5 + i * 0.8);
    b.pipe_success = Math.round(9 + 6 * Math.cos(i * 1.3) + i * 0.5);
    b.pipe_failed = Math.max(0, Math.round(3 + 2.5 * Math.sin(i * 2.1 + 1)));
  });
  return { version: APP_VERSION, generated_at: new Date().toISOString(), by,
    range_label: by === 'day' ? '14 hari terakhir' : by === 'week' ? '12 minggu terakhir' : '12 bulan terakhir',
    series: buckets,
    committers: [{ name: 'Isman', count: 86 }, { name: 'Siddiq', count: 54 }, { name: 'Kenny', count: 31 }, { name: 'Faisal', count: 14 }],
    pipelines: { success: 142, failed: 23, other: 9 },
    stale: [{ name: 'contoh-basi', path: 'internal/contoh-basi', group: 'internal',
      last_activity_at: new Date(Date.now() - 21 * 86400e3).toISOString(), web_url: '#' }] };
}

// ---------- HTTP ----------
module.exports = {
  APP_VERSION, MOCK, buildBoard, buildReport, buildActivity, cached,
  listLatestPipelines, ACTIVITY_WINDOW_DAYS, ACTIVITY_CAP_PAGES, ACTIVITY_TTL_MS,
};
