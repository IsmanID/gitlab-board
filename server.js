// gitlab-board — papan monitoring GitLab: status pipeline+job live per grup,
// filter status, artifact, siapa terakhir commit, dan report aktivitas
// (grafik per hari/minggu/bulan). Satu file, tanpa dependency.
//
// Env:
//   GITLAB_BASE_URL   mis. https://git.pentacode.id
//   GITLAB_API_TOKEN  PAT scope read_api
//   GITLAB_GROUP_ID   opsional; kalau kosong ambil semua project membership
//   PORT              default 8080
//   CACHE_TTL_SECONDS default 45 (jaga-jaga biar GitLab nggak dibombardir)
//   MOCK=1            data contoh, buat lihat tampilan tanpa token
const http = require('http');

const APP_VERSION = '0.2.0-alpha.1';

const BASE = (process.env.GITLAB_BASE_URL || 'https://git.pentacode.id').replace(/\/$/, '');
const TOKEN = process.env.GITLAB_API_TOKEN || '';
const GROUP_ID = process.env.GITLAB_GROUP_ID || '';
const PORT = parseInt(process.env.PORT || '8080', 10);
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
  const path = GROUP_ID
    ? `/groups/${GROUP_ID}/projects?include_subgroups=true&per_page=100&order_by=last_activity_at&sort=desc`
    : `/projects?membership=true&per_page=100&order_by=last_activity_at&sort=desc`;
  const { data } = await gl(path);
  return data.filter(p => !p.archived);
}

function groupOf(p) {
  const ns = (p.namespace && p.namespace.full_path) || '';
  const top = ns.split('/')[0];
  if (top) return top;
  const parts = (p.path_with_namespace || '').split('/');
  return parts.length > 1 ? parts[0] : '(tanpa grup)';
}

async function projectBoard(p) {
  const branch = p.default_branch || 'main';
  const [pipelines, commits, mrs] = await Promise.all([
    gl(`/projects/${p.id}/pipelines?ref=${encodeURIComponent(branch)}&per_page=1`).catch(() => ({ data: [] })),
    gl(`/projects/${p.id}/repository/commits?ref_name=${encodeURIComponent(branch)}&per_page=1`).catch(() => ({ data: [] })),
    gl(`/projects/${p.id}/merge_requests?state=opened&per_page=1`).catch(() => ({ data: [], total: null })),
  ]);
  const pipe = pipelines.data[0] || null;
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
      id: pipe.id, status: pipe.status, ref: pipe.ref,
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

// ---------- cache ----------
const cache = new Map();
async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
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
  return { version: APP_VERSION, generated_at: new Date().toISOString(), projects: [
    mk('pentacode', 'poinq', 'success', 'Isman', 1,
      [['preflight', 'success'], ['php-lint', 'success'], ['phpunit', 'success', ['coverage.zip', 1843200]], ['deploy-production', 'success']], 2),
    mk('pentacode', 'sovi', 'success', 'Isman', 26,
      [['preflight', 'success'], ['phpunit', 'success'], ['deploy-production', 'success']], 0),
    mk('pentacode', 'sakatonik-goes-to-korea', 'failed', 'Kenny', 5,
      [['preflight', 'success'], ['semgrep', 'failed', ['semgrep-report.zip', 94208]], ['deploy-production', 'skipped']], 1),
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
  ]};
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
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/board') {
      const data = await cached('board', buildBoard);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    }
    if (url.pathname === '/api/report') {
      const by = ['day', 'week', 'month'].includes(url.searchParams.get('by'))
        ? url.searchParams.get('by') : 'day';
      const data = await cached(`report-${by}`, () => buildReport(by));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    }
    if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e.message || e) }));
  }
});
server.listen(PORT, () => console.log(`gitlab-board v${APP_VERSION} jalan di :${PORT} (mock=${MOCK})`));

const HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GitLab Board</title>
<style>
  :root{
    --bg:#f4f5f7;--surface:#fff;--text:#171a1f;--muted:#5f6b7a;--faint:#8a94a3;
    --border:#e2e5ea;--accent:#2563eb;--accent-soft:#eaf0fe;
    --ok:#15803d;--ok-soft:#e7f6ec;--fail:#dc2626;--fail-soft:#fdecec;
    --run:#2563eb;--run-soft:#eaf0fe;--pend:#b45309;--pend-soft:#fdf3e3;
    --skip:#6b7280;--skip-soft:#eef0f2;
    --r:10px;--shadow:0 1px 2px rgba(16,24,40,.05);
  }
  *{box-sizing:border-box}
  html{overflow-x:clip}
  body{margin:0;background:var(--bg);color:var(--text);
    font:15px/1.5 -apple-system,BlinkMacSystemFont,"Inter",Roboto,"Helvetica Neue",sans-serif;
    font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
  a{color:var(--accent);text-decoration:none}
  a:hover{text-decoration:underline}
  button{font:inherit;cursor:pointer}
  :focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:6px}

  /* ---------- top bar ---------- */
  header{position:sticky;top:0;z-index:20;background:var(--surface);
    border-bottom:1px solid var(--border)}
  .bar{max-width:1280px;margin:0 auto;padding:0 20px;min-height:56px;
    display:flex;align-items:center;gap:12px;flex-wrap:wrap}
  .logo{width:28px;height:28px;border-radius:8px;background:var(--text);color:#fff;
    display:grid;place-items:center;font-weight:700;font-size:14px;flex:none}
  h1{font-size:17px;margin:0;letter-spacing:-.01em}
  .ver{color:var(--faint);font-size:12px}
  .summary{color:var(--muted);font-size:13px}
  .summary b{color:var(--text);font-weight:600}
  .summary .bad{color:var(--fail);font-weight:600}
  .updated{margin-left:auto;color:var(--faint);font-size:12px;white-space:nowrap}

  .wrap{max-width:1280px;margin:0 auto;padding:20px;display:grid;gap:28px}
  section>h2{font-size:15px;margin:0 0 4px;letter-spacing:-.01em}
  .sub{color:var(--muted);font-size:13px;margin:0 0 14px}

  /* ---------- toolbar: tab grup + filter status ---------- */
  .toolbar{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);
    box-shadow:var(--shadow);padding:12px 16px;display:grid;gap:12px}
  .tabs{display:flex;gap:4px;overflow-x:auto;scrollbar-width:none;
    border-bottom:1px solid var(--border);margin:0 -16px;padding:0 16px}
  .tabs::-webkit-scrollbar{display:none}
  .tab{border:0;background:none;padding:10px 12px;min-height:44px;white-space:nowrap;
    font-size:14px;color:var(--muted);border-bottom:2px solid transparent;margin-bottom:-1px}
  .tab:hover{color:var(--text)}
  .tab[aria-selected="true"]{color:var(--text);font-weight:600;border-bottom-color:var(--accent)}
  .tab .n{color:var(--faint);font-size:12px;margin-left:5px}
  .filters{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .filters .lbl{font-size:13px;color:var(--muted);margin-right:2px}
  .chip{display:inline-flex;align-items:center;gap:7px;min-height:36px;padding:6px 12px;
    border:1px solid var(--border);border-radius:8px;background:var(--surface);
    font-size:13px;color:var(--muted);transition:background .15s,color .15s,border-color .15s}
  .chip:hover{border-color:#c9d0da;color:var(--text)}
  .chip[aria-pressed="true"]{background:var(--text);border-color:var(--text);color:#fff;font-weight:600}
  .chip .n{font-size:12px;opacity:.75}
  .dot{width:8px;height:8px;border-radius:50%;flex:none}
  .reset{border:0;background:none;color:var(--accent);font-size:13px;padding:8px 4px;min-height:36px}
  .reset[hidden]{display:none}
  .count{margin-left:auto;font-size:13px;color:var(--muted)}

  /* ---------- kartu project ---------- */
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(360px,100%),1fr));gap:14px}
  .card{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);
    box-shadow:var(--shadow);padding:16px;display:flex;flex-direction:column;gap:12px}
  .card-top{display:flex;align-items:flex-start;gap:10px}
  .card h3{margin:0;font-size:15px;line-height:1.35;letter-spacing:-.01em;
    overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .card h3 a{color:inherit}
  .path{color:var(--faint);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .badge{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:6px;
    padding:3px 10px;border-radius:999px;font-size:11px;font-weight:700;
    letter-spacing:.04em;text-transform:uppercase}
  .b-success{background:var(--ok-soft);color:var(--ok)}
  .b-failed{background:var(--fail-soft);color:var(--fail)}
  .b-running{background:var(--run-soft);color:var(--run)}
  .b-pending,.b-created,.b-waiting_for_resource,.b-preparing{background:var(--pend-soft);color:var(--pend)}
  .b-canceled,.b-skipped,.b-manual{background:var(--skip-soft);color:var(--skip)}
  .pipe-meta{font-size:13px;color:var(--muted)}
  .jobs{display:grid;gap:2px}
  .job{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:6px;font-size:13px;min-width:0}
  .job:hover{background:#f7f8fa}
  .job .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .job .stage{color:var(--faint);font-size:12px;flex:none}
  .job .dur{margin-left:auto;color:var(--faint);font-size:12px;flex:none}
  .d-success{background:var(--ok)}.d-failed{background:var(--fail)}
  .d-running{background:var(--run);animation:pulse 1.2s ease-in-out infinite}
  .d-pending,.d-created,.d-waiting_for_resource,.d-preparing{background:var(--pend)}
  .d-canceled,.d-skipped,.d-manual{background:var(--skip)}
  @keyframes pulse{50%{opacity:.3}}
  .artifact{display:flex;align-items:center;gap:8px;margin:2px 0 4px 24px;
    padding:8px 10px;background:#f7f8fa;border:1px solid var(--border);border-radius:8px;font-size:13px}
  .artifact svg{flex:none;color:var(--muted)}
  .artifact .fn{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
  .artifact .sz{color:var(--faint);font-size:12px;flex:none}
  .artifact .acts{margin-left:auto;display:flex;gap:12px;flex:none}
  .artifact .acts a{font-weight:600;font-size:13px;padding:4px 0}
  .commit{display:flex;gap:10px;border-top:1px solid var(--border);padding-top:12px;font-size:13px;min-width:0}
  .avatar{width:28px;height:28px;border-radius:50%;flex:none;display:grid;place-items:center;
    background:var(--accent-soft);color:var(--accent);font-size:11px;font-weight:700}
  .commit .who{font-weight:600}
  .commit .when{color:var(--faint)}
  .commit .title{color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .meta{display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:var(--muted);
    border-top:1px solid var(--border);padding-top:10px;margin-top:auto}
  .meta b{color:var(--text)}

  .empty{background:var(--surface);border:1px dashed #c9d0da;border-radius:var(--r);
    padding:36px 20px;text-align:center;color:var(--muted)}
  .empty p{margin:0 0 12px}
  .empty button{border:1px solid var(--border);background:var(--surface);border-radius:8px;
    padding:9px 16px;min-height:44px;font-size:14px}
  .err{background:var(--fail-soft);border:1px solid #f3c2c2;color:#8f1d1d;
    border-radius:var(--r);padding:12px 16px;font-size:14px}
  .err[hidden]{display:none}

  /* ---------- report ---------- */
  .seg{display:inline-flex;border:1px solid var(--border);border-radius:8px;overflow:hidden;background:var(--surface)}
  .seg button{border:0;background:none;padding:8px 16px;min-height:40px;font-size:13px;color:var(--muted)}
  .seg button[aria-pressed="true"]{background:var(--text);color:#fff;font-weight:600}
  .report-head{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:14px}
  .charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(420px,100%),1fr));gap:14px}
  .panel{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);
    box-shadow:var(--shadow);padding:16px}
  .panel h3{margin:0 0 2px;font-size:14px}
  .panel .hint{color:var(--faint);font-size:12px;margin:0 0 12px}
  .legend{display:flex;gap:16px;font-size:12px;color:var(--muted);margin-top:8px}
  .legend span{display:inline-flex;align-items:center;gap:6px}
  .sw{width:10px;height:10px;border-radius:3px}
  svg.chart{width:100%;height:auto;display:block}
  .cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:14px;margin-top:14px}
  .bar-row{display:grid;grid-template-columns:minmax(72px,110px) 1fr 40px;gap:10px;
    align-items:center;font-size:13px;padding:4px 0}
  .bar-row .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .bar{height:8px;background:#eef1f5;border-radius:4px;overflow:hidden}
  .bar i{display:block;height:100%;background:var(--accent);border-radius:4px}
  .bar-row .ct{text-align:right;color:var(--muted)}
  .big{font-size:30px;font-weight:700;letter-spacing:-.02em;line-height:1.1}
  .stale-row{display:flex;gap:8px;align-items:baseline;padding:5px 0;font-size:13px}
  .stale-row .when{margin-left:auto;color:var(--faint);font-size:12px;flex:none}
  footer{max-width:1280px;margin:0 auto;padding:0 20px 28px;color:var(--faint);font-size:12px}

  @media (max-width:640px){
    .wrap{padding:14px;gap:22px}
    .bar{padding:8px 14px}
    .updated{display:none}
    .count{margin-left:0;width:100%}
    .chip{min-height:40px}
    .artifact{margin-left:0;flex-wrap:wrap}
  }
  @media (prefers-reduced-motion:reduce){
    .d-running{animation:none}
    *{transition:none!important}
  }
</style></head><body>
<header><div class="bar">
  <span class="logo" aria-hidden="true">G</span>
  <h1>GitLab Board</h1>
  <span class="ver" id="ver"></span>
  <span class="summary" id="summary"></span>
  <span class="updated" id="updated">memuat…</span>
</div></header>

<div class="wrap">
  <div class="err" id="err" hidden></div>

  <section aria-label="Pipeline per project">
    <h2>Pipeline &amp; commit terakhir</h2>
    <p class="sub">Status pipeline terakhir di branch utama tiap project, beserta job dan artifact-nya.</p>
    <div class="toolbar">
      <div class="tabs" id="tabs" role="tablist" aria-label="Grup"></div>
      <div class="filters" id="filters">
        <span class="lbl">Status:</span>
        <span id="chips" style="display:contents"></span>
        <button class="reset" id="reset" hidden>Reset filter</button>
        <span class="count" id="count"></span>
      </div>
    </div>
    <div style="height:14px"></div>
    <div class="grid" id="board"></div>
    <div class="empty" id="empty" hidden>
      <p>Tidak ada project yang cocok dengan filter ini.</p>
      <button onclick="resetFilters()">Reset filter</button>
    </div>
  </section>

  <section aria-label="Report aktivitas">
    <div class="report-head">
      <div>
        <h2>Report aktivitas</h2>
        <p class="sub" id="rangeLabel" style="margin:0"></p>
      </div>
      <span style="flex:1"></span>
      <div class="seg" role="group" aria-label="Granularitas report">
        <button data-by="day" aria-pressed="true" onclick="setBy('day')">Hari</button>
        <button data-by="week" aria-pressed="false" onclick="setBy('week')">Minggu</button>
        <button data-by="month" aria-pressed="false" onclick="setBy('month')">Bulan</button>
      </div>
    </div>
    <div class="charts">
      <div class="panel">
        <h3>Commit</h3><p class="hint" id="hintCommits"></p>
        <div id="chartCommits"></div>
      </div>
      <div class="panel">
        <h3>Pipeline sukses vs gagal</h3><p class="hint" id="hintPipes"></p>
        <div id="chartPipes"></div>
        <div class="legend">
          <span><span class="sw" style="background:var(--ok)"></span>Sukses</span>
          <span><span class="sw" style="background:var(--fail)"></span>Gagal</span>
        </div>
      </div>
    </div>
    <div class="cols" id="reportCols"></div>
  </section>
</div>
<footer>Data dari GitLab API, cache server 45 detik, auto-refresh 60 detik.</footer>

<script>
const STATUSES = ['success','failed','running','pending','canceled','skipped'];
const STATUS_LABEL = {success:'Sukses',failed:'Gagal',running:'Running',pending:'Pending',canceled:'Canceled',skipped:'Skipped'};
let by = 'day';
let boardData = null;
let activeGroup = 'Semua';
let activeStatuses = new Set();

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function ago(iso){
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return 'baru saja';
  if (s < 3600) return Math.floor(s/60) + ' menit lalu';
  if (s < 86400) return Math.floor(s/3600) + ' jam lalu';
  return Math.floor(s/86400) + ' hari lalu';
}
function fmtSize(n){
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n/1024).toFixed(0) + ' KB';
  return (n/1048576).toFixed(1) + ' MB';
}
function fmtDur(s){
  if (s == null) return '';
  if (s < 60) return Math.round(s) + 'd';
  return Math.floor(s/60) + 'm ' + Math.round(s%60) + 'd';
}
function initials(name){
  return String(name || '?').trim().split(/\\s+/).slice(0,2).map(w => w[0]).join('').toUpperCase();
}
// Status pipeline dinormalisasi ke enam status filter; sisanya masuk pending/skipped.
function normStatus(p){
  if (!p.pipeline) return null;
  const s = p.pipeline.status;
  if (STATUSES.includes(s)) return s;
  if (['created','waiting_for_resource','preparing','scheduled'].includes(s)) return 'pending';
  return 'skipped';
}

function renderToolbar(){
  const projects = boardData.projects;
  const groups = ['Semua', ...new Set(projects.map(p => p.group))];
  if (!groups.includes(activeGroup)) activeGroup = 'Semua';
  document.getElementById('tabs').innerHTML = groups.map(g => {
    const n = g === 'Semua' ? projects.length : projects.filter(p => p.group === g).length;
    return '<button class="tab" role="tab" aria-selected="' + (g === activeGroup) +
      '" onclick="setGroup(this.dataset.g)" data-g="' + esc(g) + '">' + esc(g) +
      '<span class="n">' + n + '</span></button>';
  }).join('');
  const inGroup = projects.filter(p => activeGroup === 'Semua' || p.group === activeGroup);
  document.getElementById('chips').innerHTML = STATUSES.map(s => {
    const n = inGroup.filter(p => normStatus(p) === s).length;
    return '<button class="chip" aria-pressed="' + activeStatuses.has(s) +
      '" onclick="toggleStatus(\\'' + s + '\\')"><span class="dot d-' + s + '"></span>' +
      STATUS_LABEL[s] + '<span class="n">' + n + '</span></button>';
  }).join('');
  document.getElementById('reset').hidden = !(activeGroup !== 'Semua' || activeStatuses.size);
}

function visibleProjects(){
  return boardData.projects.filter(p =>
    (activeGroup === 'Semua' || p.group === activeGroup) &&
    (!activeStatuses.size || activeStatuses.has(normStatus(p))));
}

const DL_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

function cardHTML(p){
  const pipe = p.pipeline;
  const jobs = pipe ? pipe.jobs.map(j => {
    const art = j.artifacts_file
      ? '<div class="artifact">' + DL_ICON +
        '<span class="fn" title="' + esc(j.artifacts_file.filename) + '">' + esc(j.artifacts_file.filename) + '</span>' +
        '<span class="sz">' + fmtSize(j.artifacts_file.size) + '</span>' +
        '<span class="acts"><a href="' + esc(j.artifact_browse_url) + '" target="_blank" rel="noopener">Browse</a>' +
        '<a href="' + esc(j.artifact_download_url) + '">Download</a></span></div>'
      : '';
    return '<div><div class="job"><span class="dot d-' + esc(j.status) + '"></span>' +
      '<span class="name" title="' + esc(j.name) + '">' + esc(j.name) + '</span>' +
      '<span class="stage">' + esc(j.stage) + '</span>' +
      '<span class="dur">' + fmtDur(j.duration) + '</span></div>' + art + '</div>';
  }).join('') : '';
  const c = p.last_commit;
  return '<article class="card">' +
    '<div><div class="card-top"><div style="min-width:0">' +
      '<h3><a href="' + esc(p.web_url) + '" target="_blank" rel="noopener">' + esc(p.name) + '</a></h3>' +
      '<div class="path">' + esc(p.path) + ' · ' + esc(p.branch) + '</div></div>' +
      (pipe ? '<span class="badge b-' + esc(pipe.status) + '">' + esc(pipe.status) + '</span>' : '') +
    '</div>' +
    (pipe
      ? '<div class="pipe-meta">Pipeline <a href="' + esc(pipe.web_url) + '" target="_blank" rel="noopener">#' + pipe.id + '</a>' +
        (pipe.sha ? ' · ' + esc(pipe.sha) : '') + ' · ' + ago(pipe.created_at) + '</div>'
      : '<div class="pipe-meta">Belum ada pipeline di branch ini.</div>') +
    '</div>' +
    (jobs ? '<div class="jobs">' + jobs + '</div>' : '') +
    (c ? '<div class="commit"><span class="avatar" aria-hidden="true">' + esc(initials(c.author_name)) + '</span>' +
      '<div style="min-width:0"><span class="who">' + esc(c.author_name) + '</span> ' +
      '<span class="when">commit terakhir · ' + ago(c.committed_date) + '</span>' +
      '<div class="title"><a href="' + esc(c.web_url) + '" target="_blank" rel="noopener">' + esc(c.short_id) + '</a> ' +
      esc(c.title) + '</div></div></div>' : '') +
    '<div class="meta"><span>MR terbuka <b>' + (p.open_mrs ?? '–') + '</b></span>' +
    '<span>Aktivitas terakhir ' + ago(p.last_activity_at) + '</span></div>' +
  '</article>';
}

function renderBoard(){
  renderToolbar();
  const vis = visibleProjects();
  document.getElementById('board').innerHTML = vis.map(cardHTML).join('');
  document.getElementById('empty').hidden = vis.length > 0;
  document.getElementById('count').textContent =
    'Menampilkan ' + vis.length + ' dari ' + boardData.projects.length + ' project';
  const failed = boardData.projects.filter(p => normStatus(p) === 'failed').length;
  const running = boardData.projects.filter(p => normStatus(p) === 'running').length;
  document.getElementById('summary').innerHTML =
    '<b>' + boardData.projects.length + '</b> project' +
    (failed ? ' · <span class="bad">' + failed + ' pipeline gagal</span>' : '') +
    (running ? ' · ' + running + ' running' : '');
}

function setGroup(g){ activeGroup = g; renderBoard(); }
function toggleStatus(s){
  activeStatuses.has(s) ? activeStatuses.delete(s) : activeStatuses.add(s);
  renderBoard();
}
function resetFilters(){ activeGroup = 'Semua'; activeStatuses.clear(); renderBoard(); }
document.getElementById('reset').addEventListener('click', resetFilters);

// ---------- grafik SVG ----------
function barChart(series, keys, colors){
  const W = 560, H = 190, padL = 34, padB = 26, padT = 10;
  const iw = W - padL - 8, ih = H - padB - padT;
  const max = Math.max(1, ...series.map(d => keys.reduce((a,k) => a + d[k], 0)));
  const step = iw / series.length;
  const bw = Math.min(30, step * 0.62);
  const grid = [0, 0.5, 1].map(f => {
    const y = padT + ih * (1 - f);
    return '<line x1="' + padL + '" y1="' + y + '" x2="' + (W-8) + '" y2="' + y +
      '" stroke="#e2e5ea" stroke-width="1"/>' +
      '<text x="' + (padL-6) + '" y="' + (y+4) + '" text-anchor="end" font-size="11" fill="#8a94a3">' +
      Math.round(max*f) + '</text>';
  }).join('');
  const bars = series.map((d, i) => {
    const x = padL + step * i + (step - bw) / 2;
    let yCursor = padT + ih;
    const segs = keys.map((k, ki) => {
      const h = ih * d[k] / max;
      yCursor -= h;
      return d[k] ? '<rect x="' + x.toFixed(1) + '" y="' + yCursor.toFixed(1) +
        '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="2" fill="' + colors[ki] + '">' +
        '<title>' + esc(d.label) + ': ' + d[k] + '</title></rect>' : '';
    }).join('');
    const showLabel = series.length <= 14 || i % 2 === 0;
    const label = showLabel
      ? '<text x="' + (x + bw/2).toFixed(1) + '" y="' + (H-8) + '" text-anchor="middle" font-size="10.5" fill="#8a94a3">' +
        esc(d.label) + '</text>' : '';
    return segs + label;
  }).join('');
  return '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img">' + grid + bars + '</svg>';
}

function renderReport(r){
  const unit = by === 'day' ? 'per hari' : by === 'week' ? 'per minggu' : 'per bulan';
  document.getElementById('rangeLabel').textContent = r.range_label + ', dikelompokkan ' + unit + '.';
  document.getElementById('hintCommits').textContent = 'Total ' +
    r.series.reduce((a,d) => a + d.commits, 0) + ' commit ' + unit + '.';
  document.getElementById('hintPipes').textContent = 'Total ' +
    (r.pipelines.success + r.pipelines.failed + r.pipelines.other) + ' pipeline ' + unit + '.';
  document.getElementById('chartCommits').innerHTML =
    barChart(r.series, ['commits'], ['#2563eb']);
  document.getElementById('chartPipes').innerHTML =
    barChart(r.series, ['pipe_success','pipe_failed'], ['#15803d','#dc2626']);
  const max = Math.max(1, ...r.committers.map(c => c.count));
  const tot = r.pipelines.success + r.pipelines.failed;
  const rate = tot ? Math.round(r.pipelines.success / tot * 100) : 0;
  document.getElementById('reportCols').innerHTML =
    '<div class="panel"><h3>Siapa paling aktif commit</h3><p class="hint">' + esc(r.range_label) + '</p>' +
      (r.committers.length ? r.committers.slice(0,10).map(c =>
        '<div class="bar-row"><span class="nm" title="' + esc(c.name) + '">' + esc(c.name) + '</span>' +
        '<span class="bar"><i style="width:' + Math.round(c.count/max*100) + '%"></i></span>' +
        '<span class="ct">' + c.count + '</span></div>').join('')
      : '<p class="hint">Tidak ada commit pada rentang ini.</p>') + '</div>' +
    '<div class="panel"><h3>Success rate pipeline</h3><p class="hint">' + esc(r.range_label) + '</p>' +
      '<div class="big">' + rate + '%</div>' +
      '<div class="legend"><span><span class="dot d-success"></span>Sukses ' + r.pipelines.success + '</span>' +
      '<span><span class="dot d-failed"></span>Gagal ' + r.pipelines.failed + '</span>' +
      '<span><span class="dot d-skipped"></span>Lainnya ' + r.pipelines.other + '</span></div></div>' +
    '<div class="panel"><h3>Project basi</h3><p class="hint">Lebih dari 14 hari tanpa aktivitas</p>' +
      (r.stale.length ? r.stale.map(s =>
        '<div class="stale-row"><a href="' + esc(s.web_url) + '" target="_blank" rel="noopener">' + esc(s.name) + '</a>' +
        '<span class="when">' + ago(s.last_activity_at) + '</span></div>').join('')
      : '<p class="hint">Tidak ada, semua project bergerak.</p>') + '</div>';
}

function setBy(v){
  by = v;
  document.querySelectorAll('.seg button').forEach(b =>
    b.setAttribute('aria-pressed', String(b.dataset.by === v)));
  loadReport();
}

async function loadReport(){
  const r = await fetch('/api/report?by=' + by).then(x => x.json());
  if (r.error) throw new Error(r.error);
  renderReport(r);
}

async function load(){
  try {
    const b = await fetch('/api/board').then(x => x.json());
    if (b.error) throw new Error(b.error);
    boardData = b;
    document.getElementById('err').hidden = true;
    document.getElementById('ver').textContent = b.version ? 'v' + b.version : '';
    document.getElementById('updated').textContent =
      'Diperbarui ' + new Date(b.generated_at).toLocaleTimeString('id-ID');
    renderBoard();
    await loadReport();
  } catch (e) {
    const el = document.getElementById('err');
    el.hidden = false;
    el.textContent = 'Gagal ambil data GitLab: ' + e.message;
  }
}
load(); setInterval(load, 60000);
</script></body></html>`;
