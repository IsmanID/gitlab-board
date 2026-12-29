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

const APP_VERSION = '0.3.0-alpha.2';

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
    --bg:#f5f6f8;--surface:#fff;--ink:#14181f;--muted:#5b6572;--faint:#8b95a3;
    --border:#e3e7ec;--border-strong:#ccd3dc;
    --accent:#3346d3;--accent-ink:#27379f;--accent-soft:#e9ecfc;
    --ok:#147a3d;--ok-soft:#e5f4ea;--fail:#d92d20;--fail-soft:#fdecea;
    --run:#2f5fe8;--run-soft:#e8eefd;--pend:#b54708;--pend-soft:#fdf1e0;
    --skip:#66707c;--skip-soft:#eef0f3;
    --r:12px;
    --shadow-sm:0 1px 2px rgba(16,24,40,.05),0 1px 3px rgba(16,24,40,.04);
    --shadow-md:0 4px 10px rgba(16,24,40,.07),0 2px 4px rgba(16,24,40,.05);
    --shadow-lg:0 12px 28px rgba(16,24,40,.12),0 4px 8px rgba(16,24,40,.06);
    --ease-out:cubic-bezier(.2,0,0,1);
    --ease-spring:cubic-bezier(.34,1.4,.64,1);
  }
  *{box-sizing:border-box}
  html{overflow-x:clip;scroll-behavior:smooth}
  body{margin:0;background:var(--bg);color:var(--ink);
    font:15px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
    letter-spacing:-.005em;
    font-variant-numeric:tabular-nums;
    -webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;
    text-rendering:optimizeLegibility}
  a{color:var(--accent);text-decoration:none}
  a:hover{text-decoration:underline}
  button{font:inherit;cursor:pointer;color:inherit}
  :focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:6px}
  ::selection{background:var(--accent-soft)}

  /* ---------- navbar ---------- */
  header{position:sticky;top:0;z-index:30;background:var(--surface);
    border-bottom:1px solid var(--border);transition:box-shadow .25s var(--ease-out)}
  header.scrolled{box-shadow:var(--shadow-md)}
  .bar{max-width:1280px;margin:0 auto;padding:0 20px;min-height:60px;
    display:flex;align-items:center;gap:14px}
  .logo{width:32px;height:32px;border-radius:9px;background:var(--ink);color:#fff;flex:none;
    display:grid;place-items:center;font-weight:700;font-size:16px;letter-spacing:-.02em;
    box-shadow:inset 0 -3px 0 var(--accent)}
  .brand{display:flex;align-items:baseline;gap:8px;min-width:0}
  h1{font-size:17px;margin:0;letter-spacing:-.02em;font-weight:700;white-space:nowrap}
  .ver{color:var(--faint);font-size:12px;white-space:nowrap}
  nav{display:flex;gap:2px;margin-left:10px;background:var(--bg);
    border:1px solid var(--border);border-radius:10px;padding:3px;position:relative}
  nav a{position:relative;z-index:1;padding:7px 16px;border-radius:7px;font-size:14px;
    color:var(--muted);font-weight:500;transition:color .2s var(--ease-out);white-space:nowrap}
  nav a:hover{text-decoration:none;color:var(--ink)}
  nav a[aria-current="page"]{color:var(--ink);font-weight:600;background:var(--surface);box-shadow:var(--shadow-sm)}
  .nav-thumb{position:absolute;top:3px;bottom:3px;left:0;border-radius:7px;background:var(--surface);
    box-shadow:var(--shadow-sm);border:1px solid var(--border);
    transition:transform .32s var(--ease-spring),width .32s var(--ease-spring)}
  .bar-right{margin-left:auto;display:flex;align-items:center;gap:12px}
  .updated{color:var(--faint);font-size:12px;white-space:nowrap}
  .refresh-dot{width:8px;height:8px;border-radius:50%;background:var(--ok);flex:none;
    transition:background .2s}
  .refresh-dot.busy{background:var(--pend);animation:pulse 1s ease-in-out infinite}
  .refresh-dot.off{background:var(--fail)}
  @keyframes pulse{50%{opacity:.25}}
  .progress{height:2px;background:transparent;overflow:hidden}
  .progress i{display:block;height:100%;width:38%;background:var(--accent);border-radius:2px;
    transform:translateX(-110%);opacity:0}
  .progress.on i{opacity:1;animation:slide 1.1s var(--ease-out) infinite}
  @keyframes slide{to{transform:translateX(290%)}}

  /* ---------- banner offline/error ---------- */
  .banner{max-width:1280px;margin:16px auto 0;padding:0 20px}
  .banner-in{display:flex;align-items:center;gap:12px;flex-wrap:wrap;
    background:#fff8ec;border:1px solid #f2d9ae;color:#7a4a06;border-radius:var(--r);
    padding:12px 16px;font-size:14px;box-shadow:var(--shadow-sm);
    animation:drop-in .3s var(--ease-out)}
  .banner-in button{margin-left:auto;border:1px solid #e3c88f;background:#fff;border-radius:8px;
    padding:7px 14px;min-height:38px;font-size:13px;font-weight:600;color:#7a4a06;
    transition:transform .15s var(--ease-out),background .15s}
  .banner-in button:hover{background:#fdf3e0}
  .banner-in button:active{transform:scale(.97)}
  @keyframes drop-in{from{opacity:0;transform:translateY(-8px)}}

  .wrap{max-width:1280px;margin:0 auto;padding:24px 20px 36px}
  .page{animation:page-in .34s var(--ease-out)}
  .page[hidden]{display:none}
  @keyframes page-in{from{opacity:0;transform:translateY(10px)}}
  h2{font-size:20px;margin:0;letter-spacing:-.02em;font-weight:700;line-height:1.25}
  .sub{color:var(--muted);font-size:13.5px;margin:4px 0 0}

  /* ---------- KPI strip ---------- */
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:20px 0}
  .kpi{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);
    box-shadow:var(--shadow-sm);padding:14px 16px;position:relative;overflow:hidden;
    animation:rise .45s var(--ease-out) both}
  .kpi::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--border-strong)}
  .kpi.k-fail::before{background:var(--fail)} .kpi.k-run::before{background:var(--run)}
  .kpi.k-ok::before{background:var(--ok)}
  .kpi .num{font-size:30px;font-weight:700;letter-spacing:-.03em;line-height:1.05}
  .kpi.k-fail .num{color:var(--fail)} .kpi.k-run .num{color:var(--run)}
  .kpi .lbl{color:var(--muted);font-size:12.5px;font-weight:500;margin-top:2px;
    text-transform:uppercase;letter-spacing:.05em}
  @keyframes rise{from{opacity:0;transform:translateY(12px)}}

  /* ---------- toolbar ---------- */
  .toolbar{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);
    box-shadow:var(--shadow-sm);padding:6px 16px 14px;display:grid;gap:12px}
  .tabs{display:flex;gap:2px;overflow-x:auto;scrollbar-width:none;position:relative;
    border-bottom:1px solid var(--border);margin:0 -16px;padding:0 16px}
  .tabs::-webkit-scrollbar{display:none}
  .tab{border:0;background:none;padding:12px 12px 10px;min-height:44px;white-space:nowrap;
    font-size:14px;color:var(--muted);font-weight:500;transition:color .2s var(--ease-out)}
  .tab:hover{color:var(--ink)}
  .tab[aria-selected="true"]{color:var(--ink);font-weight:700}
  .tab .n{color:var(--faint);font-size:12px;margin-left:5px;font-weight:500}
  .tab-line{position:absolute;bottom:-1px;left:0;height:2px;background:var(--accent);
    border-radius:2px;transition:transform .32s var(--ease-spring),width .32s var(--ease-spring)}
  .filters{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .filters .lbl{font-size:13px;color:var(--muted);font-weight:500}
  .chip{display:inline-flex;align-items:center;gap:7px;min-height:38px;padding:6px 13px;
    border:1px solid var(--border);border-radius:999px;background:var(--surface);
    font-size:13px;font-weight:500;color:var(--muted);
    transition:background .18s var(--ease-out),color .18s,border-color .18s,transform .12s var(--ease-out)}
  .chip:hover{border-color:var(--border-strong);color:var(--ink);transform:translateY(-1px)}
  .chip:active{transform:scale(.96)}
  .chip[aria-pressed="true"]{background:var(--ink);border-color:var(--ink);color:#fff}
  .chip .n{font-size:12px;opacity:.7}
  .dot{width:8px;height:8px;border-radius:50%;flex:none}
  .reset{border:0;background:none;color:var(--accent);font-size:13px;font-weight:600;
    padding:8px 4px;min-height:38px}
  .reset[hidden]{display:none}
  .count{margin-left:auto;font-size:13px;color:var(--muted)}
  .view-toggle{display:inline-flex;background:var(--bg);border:1px solid var(--border);
    border-radius:9px;padding:3px;position:relative}
  .view-toggle button{position:relative;z-index:1;border:0;background:none;padding:6px 14px;
    min-height:34px;border-radius:6px;font-size:13px;font-weight:500;color:var(--muted);
    display:inline-flex;align-items:center;gap:6px;transition:color .2s var(--ease-out)}
  .view-toggle button[aria-pressed="true"]{color:var(--ink);font-weight:700;background:var(--surface);box-shadow:var(--shadow-sm)}
  .vt-thumb{position:absolute;top:3px;bottom:3px;left:0;border-radius:6px;background:var(--surface);
    border:1px solid var(--border);box-shadow:var(--shadow-sm);
    transition:transform .3s var(--ease-spring),width .3s var(--ease-spring)}

  /* ---------- kartu project ---------- */
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(360px,100%),1fr));
    gap:14px;margin-top:16px}
  .card{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);
    box-shadow:var(--shadow-sm);padding:16px;display:flex;flex-direction:column;gap:12px;
    position:relative;overflow:hidden;
    transition:transform .22s var(--ease-out),box-shadow .22s var(--ease-out),border-color .22s}
  .card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--border-strong)}
  .card[data-status="success"]::before{background:var(--ok)}
  .card[data-status="failed"]::before{background:var(--fail)}
  .card[data-status="running"]::before{background:var(--run)}
  .card[data-status="pending"]::before{background:var(--pend)}
  @media (hover:hover){
    .card:hover{transform:translateY(-3px);box-shadow:var(--shadow-lg);border-color:var(--border-strong)}
  }
  .card.enter{animation:card-in .42s var(--ease-out) both}
  .card.leave{animation:card-out .18s ease-in both}
  .card.flash{animation:flash 1.1s var(--ease-out)}
  @keyframes card-in{from{opacity:0;transform:translateY(14px) scale(.985)}}
  @keyframes card-out{to{opacity:0;transform:translateY(6px) scale(.99)}}
  @keyframes flash{0%{box-shadow:0 0 0 3px var(--accent-soft)}100%{box-shadow:var(--shadow-sm)}}
  .card-top{display:flex;align-items:flex-start;gap:10px}
  .card h3{margin:0;font-size:15.5px;line-height:1.35;letter-spacing:-.01em;font-weight:700;
    overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .card h3 a{color:inherit;transition:color .15s}
  .card h3 a:hover{color:var(--accent);text-decoration:none}
  .path{color:var(--faint);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .badge{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:6px;
    padding:3px 10px;border-radius:999px;font-size:11px;font-weight:700;
    letter-spacing:.05em;text-transform:uppercase}
  .badge .dot{width:6px;height:6px}
  .b-success{background:var(--ok-soft);color:var(--ok)}
  .b-failed{background:var(--fail-soft);color:var(--fail)}
  .b-running{background:var(--run-soft);color:var(--run)}
  .b-pending,.b-created,.b-waiting_for_resource,.b-preparing{background:var(--pend-soft);color:var(--pend)}
  .b-canceled,.b-skipped,.b-manual{background:var(--skip-soft);color:var(--skip)}
  .pipe-meta{font-size:13px;color:var(--muted)}
  .jobs{display:grid;gap:2px}
  .job{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:7px;font-size:13px;min-width:0;
    transition:background .15s}
  .job:hover{background:#f6f7f9}
  .job .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
  .job .stage{color:var(--faint);font-size:12px;flex:none}
  .job .dur{margin-left:auto;color:var(--faint);font-size:12px;flex:none}
  .d-success{background:var(--ok)}.d-failed{background:var(--fail)}
  .d-running{background:var(--run);animation:pulse 1.1s ease-in-out infinite}
  .d-pending,.d-created,.d-waiting_for_resource,.d-preparing{background:var(--pend)}
  .d-canceled,.d-skipped,.d-manual{background:var(--skip)}
  .artifact{display:flex;align-items:center;gap:8px;margin:2px 0 4px 24px;
    padding:8px 10px;background:#f7f8fa;border:1px solid var(--border);border-radius:9px;font-size:13px;
    transition:border-color .15s,background .15s}
  .artifact:hover{border-color:var(--border-strong);background:#fbfcfd}
  .artifact svg{flex:none;color:var(--muted)}
  .artifact .fn{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
  .artifact .sz{color:var(--faint);font-size:12px;flex:none}
  .artifact .acts{margin-left:auto;display:flex;gap:12px;flex:none}
  .artifact .acts a{font-weight:600;font-size:13px;padding:4px 0}
  .commit{display:flex;gap:10px;border-top:1px solid var(--border);padding-top:12px;font-size:13px;min-width:0}
  .avatar{width:30px;height:30px;border-radius:50%;flex:none;display:grid;place-items:center;
    background:var(--accent-soft);color:var(--accent-ink);font-size:11px;font-weight:700;
    box-shadow:inset 0 0 0 1px rgba(51,70,211,.18)}
  .commit .who{font-weight:600}
  .commit .when{color:var(--faint)}
  .commit .title{color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .meta{display:flex;gap:16px;flex-wrap:wrap;font-size:12.5px;color:var(--muted);
    border-top:1px solid var(--border);padding-top:10px;margin-top:auto}
  .meta b{color:var(--ink)}

  /* ---------- tabel ---------- */
  .table-wrap{margin-top:16px;background:var(--surface);border:1px solid var(--border);
    border-radius:var(--r);box-shadow:var(--shadow-sm);overflow-x:auto;
    animation:page-in .3s var(--ease-out)}
  table{width:100%;border-collapse:collapse;font-size:13.5px;min-width:820px}
  thead th{text-align:left;font-size:11.5px;text-transform:uppercase;letter-spacing:.06em;
    color:var(--faint);font-weight:700;padding:12px 14px;border-bottom:1px solid var(--border);
    background:#fafbfc;white-space:nowrap}
  tbody td{padding:11px 14px;border-bottom:1px solid #eef0f3;vertical-align:middle}
  tbody tr{transition:background .15s}
  tbody tr:hover{background:#f7f8fa}
  tbody tr:last-child td{border-bottom:0}
  tbody tr.enter{animation:row-in .36s var(--ease-out) both}
  @keyframes row-in{from{opacity:0;transform:translateY(6px)}}
  td .pname{font-weight:700;letter-spacing:-.01em}
  td .pname a{color:inherit}
  td .pname a:hover{color:var(--accent);text-decoration:none}
  td .ppath{color:var(--faint);font-size:12px}
  .jobdots{display:inline-flex;gap:4px;align-items:center}
  .jobdots .dot{width:9px;height:9px}
  .jobs-cell{white-space:nowrap;color:var(--muted)}
  .who-cell{display:flex;align-items:center;gap:8px;white-space:nowrap}
  .who-cell .avatar{width:24px;height:24px;font-size:9.5px}
  .ago{color:var(--faint);font-size:12px}
  .art-link{display:inline-flex;align-items:center;gap:4px;font-weight:600;font-size:12.5px;margin-left:8px}

  /* ---------- skeleton & state ---------- */
  .skel{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);
    padding:16px;display:grid;gap:12px;box-shadow:var(--shadow-sm)}
  .sk{border-radius:7px;background:#e8ebef;animation:skpulse 1.3s ease-in-out infinite}
  @keyframes skpulse{50%{opacity:.45}}
  .empty{background:var(--surface);border:1.5px dashed var(--border-strong);border-radius:var(--r);
    padding:40px 20px;text-align:center;color:var(--muted);margin-top:16px;
    animation:page-in .3s var(--ease-out)}
  .empty .ic{font-size:30px;margin-bottom:8px}
  .empty p{margin:0 0 14px}
  .btn{border:1px solid var(--border);background:var(--surface);border-radius:9px;
    padding:9px 18px;min-height:42px;font-size:14px;font-weight:600;
    transition:transform .15s var(--ease-out),border-color .15s,background .15s}
  .btn:hover{border-color:var(--border-strong);background:#fafbfc}
  .btn:active{transform:scale(.97)}
  .btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
  .btn.primary:hover{background:var(--accent-ink)}

  /* ---------- report ---------- */
  .report-head{display:flex;align-items:flex-end;gap:14px;flex-wrap:wrap;margin-bottom:18px}
  .seg{display:inline-flex;background:var(--surface);border:1px solid var(--border);
    border-radius:10px;padding:3px;position:relative;box-shadow:var(--shadow-sm)}
  .seg button{position:relative;z-index:1;border:0;background:none;padding:8px 18px;min-height:38px;
    border-radius:7px;font-size:13.5px;font-weight:500;color:var(--muted);
    transition:color .2s var(--ease-out),background .25s var(--ease-out)}
  .seg button[aria-pressed="true"]{color:#fff;font-weight:700;background:var(--ink)}
  .seg-thumb{position:absolute;top:3px;bottom:3px;left:0;border-radius:7px;background:var(--ink);
    transition:transform .32s var(--ease-spring),width .32s var(--ease-spring)}
  .charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(440px,100%),1fr));gap:14px}
  .panel{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);
    box-shadow:var(--shadow-sm);padding:18px;animation:rise .45s var(--ease-out) both;
    transition:box-shadow .22s var(--ease-out)}
  @media (hover:hover){.panel:hover{box-shadow:var(--shadow-md)}}
  .panel h3{margin:0 0 2px;font-size:14.5px;font-weight:700;letter-spacing:-.01em}
  .panel .hint{color:var(--faint);font-size:12.5px;margin:0 0 14px}
  .legend{display:flex;gap:16px;font-size:12.5px;color:var(--muted);margin-top:10px;flex-wrap:wrap}
  .legend span{display:inline-flex;align-items:center;gap:6px}
  .sw{width:10px;height:10px;border-radius:3px}
  svg.chart{width:100%;height:auto;display:block}
  svg.chart rect.bar-anim{transform-box:fill-box;transform-origin:50% 100%;
    animation:grow .55s var(--ease-out) both}
  @keyframes grow{from{transform:scaleY(0)}}
  .cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:14px;margin-top:14px}
  .bar-row{display:grid;grid-template-columns:minmax(72px,110px) 1fr 40px;gap:10px;
    align-items:center;font-size:13.5px;padding:4px 0}
  .bar-row .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
  .cbar{display:block;height:9px;background:#e6eaf0;border-radius:5px;overflow:hidden}
  .cbar i{display:block;height:100%;min-width:3px;background:var(--accent);border-radius:5px;
    transform-origin:0 50%;animation:growx .6s var(--ease-out) both}
  @keyframes growx{from{transform:scaleX(0)}}
  .bar-row .ct{text-align:right;color:var(--muted);font-weight:600}
  .big{font-size:38px;font-weight:700;letter-spacing:-.03em;line-height:1.05}
  .stale-row{display:flex;gap:8px;align-items:baseline;padding:6px 0;font-size:13.5px;
    border-bottom:1px solid #eef0f3}
  .stale-row:last-child{border-bottom:0}
  .stale-row .when{margin-left:auto;color:var(--faint);font-size:12px;flex:none}
  footer{max-width:1280px;margin:0 auto;padding:0 20px 30px;color:var(--faint);font-size:12px}

  @media (max-width:680px){
    .wrap{padding:16px 14px 30px}
    .bar{padding:0 14px;gap:10px}
    .updated{display:none}
    .brand .ver{display:none}
    nav{margin-left:auto}
    nav a{padding:7px 12px}
    .count{margin-left:0;width:100%}
    .chip{min-height:40px}
    .artifact{margin-left:0;flex-wrap:wrap}
    .kpis{grid-template-columns:repeat(2,1fr)}
    .kpi .num{font-size:25px}
  }
  @media (prefers-reduced-motion:reduce){
    *,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;
      transition-duration:.01ms!important;scroll-behavior:auto!important}
  }
</style></head><body>
<header id="hdr">
  <div class="bar">
    <span class="logo" aria-hidden="true">G</span>
    <div class="brand"><h1>GitLab Board</h1><span class="ver" id="ver"></span></div>
    <nav aria-label="Halaman">
      <span class="nav-thumb" id="navThumb"></span>
      <a href="/" data-nav="board">Board</a>
      <a href="/report" data-nav="report">Report</a>
    </nav>
    <div class="bar-right">
      <span class="refresh-dot" id="refreshDot" title="Status koneksi"></span>
      <span class="updated" id="updated">memuat…</span>
    </div>
  </div>
  <div class="progress" id="progress"><i></i></div>
</header>

<div class="banner" id="banner" hidden>
  <div class="banner-in" role="alert">
    <span id="bannerText"></span>
    <button id="retryBtn" type="button">Coba lagi</button>
  </div>
</div>

<main class="wrap">
  <!-- ================= BOARD ================= -->
  <section class="page" id="page-board" aria-label="Board pipeline">
    <h2>Pipeline &amp; commit terakhir</h2>
    <p class="sub">Status pipeline terakhir di branch utama tiap project, beserta job dan artifact-nya.</p>
    <div class="kpis" id="kpis"></div>
    <div class="toolbar">
      <div class="tabs" id="tabs" role="tablist" aria-label="Grup">
        <span class="tab-line" id="tabLine"></span>
      </div>
      <div class="filters">
        <span class="lbl">Status:</span>
        <span id="chips" style="display:contents"></span>
        <button class="reset" id="reset" hidden>Reset filter</button>
        <span class="count" id="count"></span>
        <span class="view-toggle" role="group" aria-label="Tampilan">
          <span class="vt-thumb" id="vtThumb"></span>
          <button id="viewGrid" aria-pressed="true" type="button">▦ Grid</button>
          <button id="viewTable" aria-pressed="false" type="button">☰ Tabel</button>
        </span>
      </div>
    </div>
    <div id="boardArea"></div>
    <div class="empty" id="empty" hidden>
      <div class="ic" aria-hidden="true">⌕</div>
      <p>Tidak ada project yang cocok dengan filter ini.</p>
      <button class="btn" onclick="resetFilters()">Reset filter</button>
    </div>
    <div class="empty" id="boardError" hidden>
      <div class="ic" aria-hidden="true">⚠</div>
      <p id="boardErrorText">Gagal ambil data GitLab.</p>
      <button class="btn primary" onclick="refresh(true)">Coba lagi</button>
    </div>
  </section>

  <!-- ================= REPORT ================= -->
  <section class="page" id="page-report" aria-label="Report aktivitas" hidden>
    <div class="report-head">
      <div>
        <h2>Report aktivitas</h2>
        <p class="sub" id="rangeLabel">Memuat report…</p>
      </div>
      <span style="flex:1"></span>
      <div class="seg" role="group" aria-label="Granularitas report">
        <span class="seg-thumb" id="segThumb"></span>
        <button data-by="day" aria-pressed="true" type="button">Hari</button>
        <button data-by="week" aria-pressed="false" type="button">Minggu</button>
        <button data-by="month" aria-pressed="false" type="button">Bulan</button>
      </div>
    </div>
    <div id="reportArea"></div>
    <div class="empty" id="reportError" hidden>
      <div class="ic" aria-hidden="true">⚠</div>
      <p id="reportErrorText">Gagal ambil report.</p>
      <button class="btn primary" onclick="refresh(true)">Coba lagi</button>
    </div>
  </section>
</main>
<footer>Data dari GitLab API · cache server 45 detik · auto-refresh 60 detik.</footer>

<script>
'use strict';
const STATUSES = ['success','failed','running','pending','canceled','skipped'];
const STATUS_LABEL = {success:'Sukses',failed:'Gagal',running:'Running',pending:'Pending',canceled:'Canceled',skipped:'Skipped'};
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;

let page = location.pathname === '/report' ? 'report' : 'board';
let by = 'day';
let view = localStorage.getItem('gb-view') === 'table' ? 'table' : 'grid';
let boardData = null, reportData = null;
let boardAt = null, reportAt = null;
let activeGroup = 'Semua';
let activeStatuses = new Set();
let cardEls = new Map();       // project id -> elemen kartu (diff update)
let cardSig = new Map();       // project id -> signature data terakhir
let firstBoardPaint = true;
let fetching = false;

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function ago(iso){
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return 'baru saja';
  if (s < 3600) return Math.floor(s/60) + ' menit lalu';
  if (s < 86400) return Math.floor(s/3600) + ' jam lalu';
  return Math.floor(s/86400) + ' hari lalu';
}
function clock(iso){
  return new Date(iso).toLocaleTimeString('id-ID', {hour:'2-digit', minute:'2-digit'});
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
  return String(name || '?').trim().split(/\s+/).slice(0,2).map(w => w[0]).join('').toUpperCase();
}
function normStatus(p){
  if (!p.pipeline) return null;
  const s = p.pipeline.status;
  if (STATUSES.includes(s)) return s;
  if (['created','waiting_for_resource','preparing','scheduled'].includes(s)) return 'pending';
  return 'skipped';
}

/* ---------- count-up (rAF, easeOutExpo) ---------- */
function countUp(el, to){
  const from = parseInt(el.dataset.v || '0', 10);
  el.dataset.v = to;
  if (REDUCED || from === to) { el.textContent = to; return; }
  const t0 = performance.now(), dur = 650;
  (function tick(t){
    const k = Math.min(1, (t - t0) / dur);
    const e = 1 - Math.pow(2, -10 * k);
    el.textContent = Math.round(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(tick);
  })(t0);
}

/* ---------- sliding thumb helper ---------- */
function slideThumb(thumb, target){
  if (!thumb || !target) return;
  if (!target.offsetWidth) {           // masih hidden / belum layout
    requestAnimationFrame(() => slideThumb(thumb, target));
    return;
  }
  thumb.style.width = target.offsetWidth + 'px';
  thumb.style.transform = 'translateX(' + target.offsetLeft + 'px)';
}

/* ---------- navigasi halaman ---------- */
function showPage(p, push){
  page = p;
  $('page-board').hidden = p !== 'board';
  $('page-report').hidden = p !== 'report';
  document.querySelectorAll('nav a').forEach(a => {
    if (a.dataset.nav === p) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  slideThumb($('navThumb'), document.querySelector('nav a[data-nav="' + p + '"]'));
  requestAnimationFrame(() => { positionSegThumb(); positionVtThumb(); positionTabLine(); });
  const sec = $(p === 'board' ? 'page-board' : 'page-report');
  sec.classList.remove('page'); void sec.offsetWidth; sec.classList.add('page');
  if (push) history.pushState({page:p}, '', p === 'report' ? '/report' : '/');
  document.title = p === 'report' ? 'Report · GitLab Board' : 'GitLab Board';
  if (p === 'report' && !reportData) refresh();
  if (p === 'board' && !boardData) refresh();
}
document.querySelectorAll('nav a').forEach(a => {
  a.addEventListener('click', e => {
    e.preventDefault();
    if (a.dataset.nav !== page) showPage(a.dataset.nav, true);
  });
});
addEventListener('popstate', () => {
  showPage(location.pathname === '/report' ? 'report' : 'board', false);
});
addEventListener('scroll', () => {
  $('hdr').classList.toggle('scrolled', scrollY > 4);
}, {passive:true});
addEventListener('resize', () => {
  slideThumb($('navThumb'), document.querySelector('nav a[aria-current="page"]'));
  positionTabLine(); positionSegThumb(); positionVtThumb();
});

/* ---------- skeleton ---------- */
function skeletonCards(n){
  let h = '<div class="grid">';
  for (let i = 0; i < n; i++) {
    h += '<div class="skel" aria-hidden="true">' +
      '<div class="sk" style="height:18px;width:55%"></div>' +
      '<div class="sk" style="height:13px;width:38%"></div>' +
      '<div class="sk" style="height:13px;width:82%"></div>' +
      '<div class="sk" style="height:13px;width:70%"></div>' +
      '<div class="sk" style="height:13px;width:46%"></div></div>';
  }
  return h + '</div>';
}
function skeletonReport(){
  const panel = '<div class="panel" aria-hidden="true">' +
    '<div class="sk" style="height:16px;width:42%;margin-bottom:14px"></div>' +
    '<div class="sk" style="height:150px"></div></div>';
  return '<div class="charts">' + panel + panel + '</div>' +
    '<div class="cols">' + panel + panel + panel + '</div>';
}

/* ---------- board: toolbar ---------- */
function renderToolbar(){
  const projects = boardData.projects;
  const groups = ['Semua', ...new Set(projects.map(p => p.group))];
  if (!groups.includes(activeGroup)) activeGroup = 'Semua';
  $('tabs').innerHTML = '<span class="tab-line" id="tabLine"></span>' + groups.map(g => {
    const n = g === 'Semua' ? projects.length : projects.filter(p => p.group === g).length;
    return '<button class="tab" role="tab" aria-selected="' + (g === activeGroup) +
      '" data-g="' + esc(g) + '">' + esc(g) + '<span class="n">' + n + '</span></button>';
  }).join('');
  document.querySelectorAll('#tabs .tab').forEach(t =>
    t.addEventListener('click', () => setGroup(t.dataset.g)));
  const inGroup = projects.filter(p => activeGroup === 'Semua' || p.group === activeGroup);
  $('chips').innerHTML = STATUSES.map(s => {
    const n = inGroup.filter(p => normStatus(p) === s).length;
    return '<button class="chip" aria-pressed="' + activeStatuses.has(s) + '" data-s="' + s + '">' +
      '<span class="dot d-' + s + '"></span>' + STATUS_LABEL[s] +
      '<span class="n">' + n + '</span></button>';
  }).join('');
  document.querySelectorAll('#chips .chip').forEach(c =>
    c.addEventListener('click', () => toggleStatus(c.dataset.s)));
  $('reset').hidden = !(activeGroup !== 'Semua' || activeStatuses.size);
  requestAnimationFrame(positionTabLine);
}
function positionTabLine(){
  const line = $('tabLine');
  const tab = document.querySelector('#tabs .tab[aria-selected="true"]');
  if (line && tab) slideThumb(line, tab);
}
function visibleProjects(){
  return boardData.projects.filter(p =>
    (activeGroup === 'Semua' || p.group === activeGroup) &&
    (!activeStatuses.size || activeStatuses.has(normStatus(p))));
}

const DL_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

function cardInner(p){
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
  return '<div><div class="card-top"><div style="min-width:0">' +
      '<h3><a href="' + esc(p.web_url) + '" target="_blank" rel="noopener">' + esc(p.name) + '</a></h3>' +
      '<div class="path">' + esc(p.path) + ' · ' + esc(p.branch) + '</div></div>' +
      (pipe ? '<span class="badge b-' + esc(pipe.status) + '"><span class="dot d-' + esc(pipe.status) + '"></span>' + esc(pipe.status) + '</span>' : '') +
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
    '<span>Aktivitas terakhir ' + ago(p.last_activity_at) + '</span></div>';
}

function renderKpis(){
  const ps = boardData.projects;
  const failed = ps.filter(p => normStatus(p) === 'failed').length;
  const running = ps.filter(p => normStatus(p) === 'running').length;
  const ok = ps.filter(p => normStatus(p) === 'success').length;
  const mrs = ps.reduce((a,p) => a + (p.open_mrs || 0), 0);
  const defs = [
    ['k-total','Total project', ps.length],
    ['k-ok','Pipeline sukses', ok],
    ['k-fail','Pipeline gagal', failed],
    ['k-run','Sedang running', running],
    ['k-mr','MR terbuka', mrs],
  ];
  const wrap = $('kpis');
  if (!wrap.children.length) {
    wrap.innerHTML = defs.map((d,i) =>
      '<div class="kpi ' + d[0] + '" style="animation-delay:' + (i*55) + 'ms">' +
      '<div class="num" data-kpi="' + d[0] + '">0</div>' +
      '<div class="lbl">' + d[1] + '</div></div>').join('');
  }
  defs.forEach(d => countUp(wrap.querySelector('[data-kpi="' + d[0] + '"]'), d[2]));
}

/* Render grid dengan diff: kartu yang datanya sama tidak disentuh,
   yang berubah di-update di tempat (+flash), yang baru masuk stagger,
   yang hilang fade-out. Polling tidak bikin flicker / scroll lompat. */
function renderGrid(vis, animateIn){
  const area = $('boardArea');
  let grid = area.querySelector('.grid');
  if (grid) grid.querySelectorAll('.skel').forEach(el => el.remove());
  if (!grid) {
    area.innerHTML = '<div class="grid"></div>';
    grid = area.querySelector('.grid');
    cardEls.clear(); cardSig.clear();
  }
  const want = new Set(vis.map(p => p.id));
  // keluar
  cardEls.forEach((el, id) => {
    if (!want.has(id)) {
      cardEls.delete(id); cardSig.delete(id);
      if (REDUCED) { el.remove(); return; }
      el.classList.add('leave');
      setTimeout(() => el.remove(), 190);
    }
  });
  // masuk / update, urutan mengikuti data
  let prev = null, enterIdx = 0;
  vis.forEach(p => {
    let el = cardEls.get(p.id);
    const sig = JSON.stringify(p);
    if (!el) {
      el = document.createElement('article');
      el.className = 'card';
      el.dataset.status = normStatus(p) || '';
      el.innerHTML = cardInner(p);
      if (animateIn && !REDUCED) {
        el.classList.add('enter');
        el.style.animationDelay = Math.min(enterIdx * 36, 360) + 'ms';
        enterIdx++;
      }
      cardEls.set(p.id, el); cardSig.set(p.id, sig);
    } else if (cardSig.get(p.id) !== sig) {
      el.dataset.status = normStatus(p) || '';
      el.innerHTML = cardInner(p);
      cardSig.set(p.id, sig);
      if (!REDUCED) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
    }
    if (prev) { if (prev.nextSibling !== el) prev.after(el); }
    else if (grid.firstChild !== el) grid.prepend(el);
    prev = el;
  });
}

function renderTable(vis){
  const rows = vis.map((p, i) => {
    const pipe = p.pipeline;
    const jobsOk = pipe ? pipe.jobs.filter(j => j.status === 'success').length : 0;
    const dots = pipe ? pipe.jobs.map(j =>
      '<span class="dot d-' + esc(j.status) + '" title="' + esc(j.name) + ' · ' + esc(j.status) + '"></span>').join('') : '';
    const art = pipe ? pipe.jobs.find(j => j.artifacts_file) : null;
    const c = p.last_commit;
    return '<tr class="enter" style="animation-delay:' + Math.min(i*28, 300) + 'ms">' +
      '<td><div class="pname"><a href="' + esc(p.web_url) + '" target="_blank" rel="noopener">' + esc(p.name) + '</a></div>' +
      '<div class="ppath">' + esc(p.path) + ' · ' + esc(p.branch) + '</div></td>' +
      '<td>' + (pipe ? '<span class="badge b-' + esc(pipe.status) + '"><span class="dot d-' + esc(pipe.status) + '"></span>' + esc(pipe.status) + '</span>' : '<span class="ago">—</span>') + '</td>' +
      '<td class="jobs-cell">' + (pipe
        ? '<a href="' + esc(pipe.web_url) + '" target="_blank" rel="noopener">#' + pipe.id + '</a> <span class="ago">' + ago(pipe.created_at) + '</span>'
        : '<span class="ago">belum ada</span>') + '</td>' +
      '<td class="jobs-cell"><span class="jobdots">' + dots + '</span>' +
        (pipe ? ' ' + jobsOk + '/' + pipe.jobs.length : '') +
        (art ? '<a class="art-link" href="' + esc(art.artifact_download_url) + '" title="Download ' + esc(art.artifacts_file.filename) + '">⬇ Artifact</a>' : '') + '</td>' +
      '<td>' + (c ? '<span class="who-cell"><span class="avatar" aria-hidden="true">' + esc(initials(c.author_name)) + '</span>' +
        '<span><b>' + esc(c.author_name) + '</b><br><span class="ago">' + ago(c.committed_date) + '</span></span></span>' : '—') + '</td>' +
      '<td><b>' + (p.open_mrs ?? '–') + '</b></td>' +
      '<td class="ago">' + ago(p.last_activity_at) + '</td></tr>';
  }).join('');
  $('boardArea').innerHTML =
    '<div class="table-wrap"><table><thead><tr>' +
    '<th>Project</th><th>Status</th><th>Pipeline</th><th>Jobs</th>' +
    '<th>Commit terakhir</th><th>MR</th><th>Aktivitas</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  cardEls.clear(); cardSig.clear();
}

function renderBoard(animateIn){
  renderToolbar();
  renderKpis();
  const vis = visibleProjects();
  $('empty').hidden = vis.length > 0;
  $('boardError').hidden = true;
  if (view === 'table') renderTable(vis);
  else renderGrid(vis, animateIn);
  $('count').textContent = 'Menampilkan ' + vis.length + ' dari ' + boardData.projects.length + ' project';
}
function setGroup(g){ activeGroup = g; renderBoard(true); }
function toggleStatus(s){
  activeStatuses.has(s) ? activeStatuses.delete(s) : activeStatuses.add(s);
  renderBoard(true);
}
function resetFilters(){ activeGroup = 'Semua'; activeStatuses.clear(); renderBoard(true); }
$('reset').addEventListener('click', resetFilters);

function positionVtThumb(){
  slideThumb($('vtThumb'), $(view === 'grid' ? 'viewGrid' : 'viewTable'));
}
function setView(v){
  if (v === view && boardData) { positionVtThumb(); return; }
  view = v;
  localStorage.setItem('gb-view', v);
  $('viewGrid').setAttribute('aria-pressed', String(v === 'grid'));
  $('viewTable').setAttribute('aria-pressed', String(v === 'table'));
  positionVtThumb();
  if (boardData) renderBoard(true);
}
$('viewGrid').addEventListener('click', () => setView('grid'));
$('viewTable').addEventListener('click', () => setView('table'));

/* ---------- report ---------- */
function barChart(series, keys, colors){
  const W = 560, H = 200, padL = 34, padB = 26, padT = 12;
  const iw = W - padL - 8, ih = H - padB - padT;
  const max = Math.max(1, ...series.map(d => keys.reduce((a,k) => a + d[k], 0)));
  const step = iw / series.length;
  const bw = Math.min(30, step * 0.6);
  const grid = [0, 0.5, 1].map(f => {
    const y = padT + ih * (1 - f);
    return '<line x1="' + padL + '" y1="' + y + '" x2="' + (W-8) + '" y2="' + y +
      '" stroke="#e3e7ec" stroke-width="1"/>' +
      '<text x="' + (padL-6) + '" y="' + (y+4) + '" text-anchor="end" font-size="11" fill="#8b95a3">' +
      Math.round(max*f) + '</text>';
  }).join('');
  const bars = series.map((d, i) => {
    const x = padL + step * i + (step - bw) / 2;
    let yCursor = padT + ih;
    const segs = keys.map((k, ki) => {
      const h = ih * d[k] / max;
      yCursor -= h;
      return d[k] ? '<rect class="bar-anim" style="animation-delay:' + (i*34) + 'ms" x="' + x.toFixed(1) +
        '" y="' + yCursor.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) +
        '" rx="2.5" fill="' + colors[ki] + '"><title>' + esc(d.label) + ': ' + d[k] + '</title></rect>' : '';
    }).join('');
    const showLabel = series.length <= 14 || i % 2 === 0;
    const label = showLabel
      ? '<text x="' + (x + bw/2).toFixed(1) + '" y="' + (H-8) + '" text-anchor="middle" font-size="10.5" fill="#8b95a3">' +
        esc(d.label) + '</text>' : '';
    return segs + label;
  }).join('');
  return '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img">' + grid + bars + '</svg>';
}

function renderReport(r){
  const unit = by === 'day' ? 'per hari' : by === 'week' ? 'per minggu' : 'per bulan';
  $('rangeLabel').textContent = r.range_label + ', dikelompokkan ' + unit + '.';
  const max = Math.max(1, ...r.committers.map(c => c.count));
  const tot = r.pipelines.success + r.pipelines.failed;
  const rate = tot ? Math.round(r.pipelines.success / tot * 100) : 0;
  $('reportError').hidden = true;
  $('reportArea').innerHTML =
    '<div class="charts">' +
      '<div class="panel"><h3>Commit</h3><p class="hint">Total ' +
        r.series.reduce((a,d) => a + d.commits, 0) + ' commit ' + unit + '.</p>' +
        barChart(r.series, ['commits'], ['#3346d3']) + '</div>' +
      '<div class="panel" style="animation-delay:70ms"><h3>Pipeline sukses vs gagal</h3><p class="hint">Total ' +
        (r.pipelines.success + r.pipelines.failed + r.pipelines.other) + ' pipeline ' + unit + '.</p>' +
        barChart(r.series, ['pipe_success','pipe_failed'], ['#147a3d','#d92d20']) +
        '<div class="legend"><span><span class="sw" style="background:var(--ok)"></span>Sukses</span>' +
        '<span><span class="sw" style="background:var(--fail)"></span>Gagal</span></div></div>' +
    '</div>' +
    '<div class="cols">' +
      '<div class="panel" style="animation-delay:120ms"><h3>Siapa paling aktif commit</h3><p class="hint">' + esc(r.range_label) + '</p>' +
        (r.committers.length ? r.committers.slice(0,10).map((c,i) =>
          '<div class="bar-row"><span class="nm" title="' + esc(c.name) + '">' + esc(c.name) + '</span>' +
          '<span class="cbar"><i style="width:' + Math.round(c.count/max*100) + '%;animation-delay:' + (i*45) + 'ms"></i></span>' +
          '<span class="ct">' + c.count + '</span></div>').join('')
        : '<p class="hint">Tidak ada commit pada rentang ini.</p>') + '</div>' +
      '<div class="panel" style="animation-delay:170ms"><h3>Success rate pipeline</h3><p class="hint">' + esc(r.range_label) + '</p>' +
        '<div class="big" id="rateNum">0%</div>' +
        '<div class="legend"><span><span class="dot d-success"></span>Sukses ' + r.pipelines.success + '</span>' +
        '<span><span class="dot d-failed"></span>Gagal ' + r.pipelines.failed + '</span>' +
        '<span><span class="dot d-skipped"></span>Lainnya ' + r.pipelines.other + '</span></div></div>' +
      '<div class="panel" style="animation-delay:220ms"><h3>Project basi</h3><p class="hint">Lebih dari 14 hari tanpa aktivitas</p>' +
        (r.stale.length ? r.stale.map(s =>
          '<div class="stale-row"><a href="' + esc(s.web_url) + '" target="_blank" rel="noopener">' + esc(s.name) + '</a>' +
          '<span class="when">' + ago(s.last_activity_at) + '</span></div>').join('')
        : '<p class="hint">Tidak ada, semua project bergerak.</p>') + '</div>' +
    '</div>';
  const rateEl = $('rateNum');
  if (REDUCED) rateEl.textContent = rate + '%';
  else {
    const t0 = performance.now();
    (function tick(t){
      const k = Math.min(1, (t - t0) / 700);
      rateEl.textContent = Math.round(rate * (1 - Math.pow(2, -10*k))) + '%';
      if (k < 1) requestAnimationFrame(tick);
    })(t0);
  }
}
function positionSegThumb(){
  slideThumb($('segThumb'), document.querySelector('.seg button[aria-pressed="true"]'));
}
document.querySelectorAll('.seg button').forEach(b => {
  b.addEventListener('click', () => {
    if (b.dataset.by === by && reportData) return;
    by = b.dataset.by;
    document.querySelectorAll('.seg button').forEach(x =>
      x.setAttribute('aria-pressed', String(x.dataset.by === by)));
    positionSegThumb();
    loadReport(true);
  });
});

/* ---------- fetch + offline/error ---------- */
function setBusy(busy){
  fetching = busy;
  $('progress').classList.toggle('on', busy);
  $('refreshDot').classList.toggle('busy', busy);
}
function showBanner(msg){
  $('bannerText').textContent = msg;
  $('banner').hidden = false;
  $('refreshDot').classList.add('off');
}
function hideBanner(){
  $('banner').hidden = true;
  $('refreshDot').classList.remove('off');
}
$('retryBtn').addEventListener('click', () => refresh(true));

async function fetchJSON(url){
  const opts = {};
  try { opts.signal = AbortSignal.timeout(15000); } catch (_) {}
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

const skelTimers = {};
function armSkelWatchdog(key, ms, fn){
  clearTimeout(skelTimers[key]);
  skelTimers[key] = setTimeout(fn, ms);
}
function disarmSkelWatchdog(key){ clearTimeout(skelTimers[key]); }

async function loadBoard(manual){
  if (!boardData) {
    $('boardArea').innerHTML = skeletonCards(6);
    armSkelWatchdog('board', 12000, () => {
      if (boardData) return;
      $('boardArea').innerHTML = '';
      $('boardErrorText').textContent = 'Memuat data terlalu lama. Server GitLab mungkin sedang sibuk.';
      $('boardError').hidden = false;
    });
  }
  try {
    const b = await fetchJSON('/api/board');
    disarmSkelWatchdog('board');
    const animateIn = firstBoardPaint;
    boardData = b; boardAt = b.generated_at; firstBoardPaint = false;
    $('ver').textContent = b.version ? 'v' + b.version : '';
    $('updated').textContent = 'Diperbarui ' + clock(b.generated_at);
    hideBanner();
    renderBoard(animateIn);
    return true;
  } catch (e) {
    disarmSkelWatchdog('board');
    if (boardData) {
      showBanner('Offline / gagal ambil data (' + e.message + ') — menampilkan data terakhir pukul ' + clock(boardAt) + '.');
    } else {
      $('boardArea').innerHTML = '';
      $('boardErrorText').textContent = 'Gagal ambil data GitLab: ' + e.message +
        (navigator.onLine ? '' : ' (browser sedang offline)');
      $('boardError').hidden = false;
      $('updated').textContent = 'gagal memuat';
    }
    return false;
  }
}

async function loadReport(manual){
  if (!reportData) {
    $('reportArea').innerHTML = skeletonReport();
    armSkelWatchdog('report', 12000, () => {
      if (reportData) return;
      $('reportArea').innerHTML = '';
      $('reportErrorText').textContent = 'Memuat report terlalu lama. Server GitLab mungkin sedang sibuk.';
      $('reportError').hidden = false;
    });
  }
  try {
    const r = await fetchJSON('/api/report?by=' + by);
    disarmSkelWatchdog('report');
    reportData = r; reportAt = r.generated_at;
    hideBanner();
    renderReport(r);
    return true;
  } catch (e) {
    disarmSkelWatchdog('report');
    if (reportData) {
      showBanner('Offline / gagal ambil report (' + e.message + ') — menampilkan data terakhir pukul ' + clock(reportAt) + '.');
    } else {
      $('reportArea').innerHTML = '';
      $('reportErrorText').textContent = 'Gagal ambil report: ' + e.message +
        (navigator.onLine ? '' : ' (browser sedang offline)');
      $('reportError').hidden = false;
    }
    return false;
  }
}

let refreshQueued = false;
async function refresh(manual){
  if (fetching) { refreshQueued = true; return; }
  setBusy(true);
  try {
    if (page === 'board') await loadBoard(manual);
    else await loadReport(manual);
  } finally {
    setBusy(false);
    if (refreshQueued) { refreshQueued = false; refresh(manual); }
  }
}

addEventListener('offline', () => {
  const at = page === 'board' ? boardAt : reportAt;
  showBanner('Kamu sedang offline' + (at ? ' — menampilkan data terakhir pukul ' + clock(at) + '.' : '.'));
});
addEventListener('online', () => { hideBanner(); refresh(true); });

/* ---------- init ---------- */
$('viewGrid').setAttribute('aria-pressed', String(view === 'grid'));
$('viewTable').setAttribute('aria-pressed', String(view === 'table'));
showPage(page, false);
requestAnimationFrame(() => { positionVtThumb(); positionSegThumb(); });
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => {
  slideThumb($('navThumb'), document.querySelector('nav a[aria-current="page"]'));
  positionSegThumb(); positionVtThumb(); positionTabLine();
});
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 60000);
</script></body></html>`;
