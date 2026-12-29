// gitlab-board — papan monitoring GitLab: status pipeline+job live,
// siapa terakhir commit, dan report aktivitas. Satu file, tanpa dependency.
//
// Env:
//   GITLAB_BASE_URL   mis. https://git.pentacode.id
//   GITLAB_API_TOKEN  PAT scope read_api
//   GITLAB_GROUP_ID   opsional; kalau kosong ambil semua project membership
//   PORT              default 8080
//   CACHE_TTL_SECONDS default 45 (jaga-jaga biar GitLab nggak dibombardir)
//   MOCK=1            data contoh, buat lihat tampilan tanpa token
const http = require('http');

const APP_VERSION = '0.1.0-alpha.1';

const BASE = (process.env.GITLAB_BASE_URL || 'https://git.pentacode.id').replace(/\/$/, '');
const TOKEN = process.env.GITLAB_API_TOKEN || '';
const GROUP_ID = process.env.GITLAB_GROUP_ID || '';
const PORT = parseInt(process.env.PORT || '8080', 10);
const TTL = parseInt(process.env.CACHE_TTL_SECONDS || '45', 10) * 1000;
const MOCK = process.env.MOCK === '1';

// ---------- GitLab API ----------
async function gl(path) {
  const res = await fetch(`${BASE}/api/v4${path}`, {
    headers: { 'PRIVATE-TOKEN': TOKEN },
  });
  if (!res.ok) throw new Error(`GitLab ${res.status} ${path}`);
  return { data: await res.json(), total: res.headers.get('x-total') };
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
      name: x.name, stage: x.stage, status: x.status,
      duration: x.duration, web_url: x.web_url,
    }));
  }
  const c = commits.data[0] || null;
  return {
    id: p.id,
    name: p.name,
    path: p.path_with_namespace,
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

async function buildReport(days) {
  if (MOCK) return mockReport(days);
  const since = new Date(Date.now() - days * 86400e3).toISOString();
  const projects = await listProjects();
  const perProject = await pool(projects, 4, async (p) => {
    const branch = p.default_branch || 'main';
    const [commits, pipes] = await Promise.all([
      gl(`/projects/${p.id}/repository/commits?ref_name=${encodeURIComponent(branch)}&since=${encodeURIComponent(since)}&per_page=100`)
        .catch(() => ({ data: [] })),
      gl(`/projects/${p.id}/pipelines?ref=${encodeURIComponent(branch)}&updated_after=${encodeURIComponent(since)}&per_page=100`)
        .catch(() => ({ data: [] })),
    ]);
    return { project: p, commits: commits.data, pipes: pipes.data };
  });

  const committers = {};
  let pipeOk = 0, pipeFail = 0, pipeOther = 0;
  const stale = [];
  const staleCutoff = Date.now() - 14 * 86400e3;
  for (const { project, commits, pipes } of perProject) {
    for (const c of commits) {
      const k = c.author_name || c.author_email || '?';
      committers[k] = (committers[k] || 0) + 1;
    }
    for (const pl of pipes) {
      if (pl.status === 'success') pipeOk++;
      else if (pl.status === 'failed') pipeFail++;
      else pipeOther++;
    }
    if (new Date(project.last_activity_at).getTime() < staleCutoff) {
      stale.push({ name: project.name, path: project.path_with_namespace, last_activity_at: project.last_activity_at, web_url: project.web_url });
    }
  }
  return {
    generated_at: new Date().toISOString(), days,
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
  const mk = (name, status, author, hoursAgo, jobs, mrs) => ({
    id: name.length, name, path: `pentacode/${name}`, web_url: '#', branch: 'main',
    last_activity_at: new Date(now - hoursAgo * 3600e3).toISOString(), open_mrs: mrs,
    pipeline: { id: 152, status, ref: 'main', sha: 'a1b2c3d4', web_url: '#', created_at: new Date(now - hoursAgo * 3600e3).toISOString(),
      jobs: jobs.map(([n, s]) => ({ name: n, stage: 'test', status: s, duration: 42, web_url: '#' })) },
    last_commit: { short_id: 'a1b2c3d4', title: 'fix: contoh commit terakhir', author_name: author,
      author_email: 'x@pentacode.id', committed_date: new Date(now - hoursAgo * 3600e3).toISOString(), web_url: '#' },
  });
  return { version: APP_VERSION, generated_at: new Date().toISOString(), projects: [
    mk('poinq', 'success', 'Isman', 1, [['preflight','success'],['php-lint','success'],['phpunit','success'],['deploy-production','success']], 2),
    mk('djarum-mcd', 'running', 'Siddiq', 0.2, [['preflight','success'],['phpunit','running'],['deploy-production','pending']], 0),
    mk('sakatonik-goes-to-korea', 'failed', 'Kenny', 5, [['preflight','success'],['semgrep','failed'],['deploy-production','skipped']], 1),
    mk('sovi', 'success', 'Isman', 26, [['preflight','success'],['phpunit','success'],['deploy-production','success']], 0),
    mk('bib-lembang', 'pending', 'Faisal', 50, [['preflight','pending']], 3),
  ]};
}
function mockReport(days) {
  return { version: APP_VERSION, generated_at: new Date().toISOString(), days,
    committers: [{ name: 'Isman', count: 34 }, { name: 'Siddiq', count: 21 }, { name: 'Kenny', count: 12 }, { name: 'Faisal', count: 5 }],
    pipelines: { success: 58, failed: 9, other: 4 },
    stale: [{ name: 'contoh-basi', path: 'pentacode/contoh-basi', last_activity_at: new Date(Date.now() - 21 * 86400e3).toISOString(), web_url: '#' }] };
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
      const days = [7, 30].includes(parseInt(url.searchParams.get('days'), 10))
        ? parseInt(url.searchParams.get('days'), 10) : 7;
      const data = await cached(`report-${days}`, () => buildReport(days));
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
  :root{--bg:#f6f7f9;--card:#fff;--text:#1a1d21;--muted:#6b7280;--border:#e5e7eb;
    --ok:#16a34a;--fail:#dc2626;--run:#2563eb;--pend:#d97706;--skip:#9ca3af}
  *{box-sizing:border-box}body{margin:0;font-family:-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text)}
  header{display:flex;align-items:center;gap:12px;padding:16px 20px;flex-wrap:wrap}
  h1{font-size:20px;margin:0}.muted{color:var(--muted);font-size:13px}
  .wrap{padding:0 20px 28px;display:grid;gap:20px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:14px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:14px 16px}
  .card h3{margin:0 0 2px;font-size:16px}.card h3 a{color:inherit;text-decoration:none}
  .path{color:var(--muted);font-size:12px;margin-bottom:10px}
  .badge{display:inline-block;padding:2px 10px;border-radius:999px;color:#fff;font-size:12px;font-weight:600;text-transform:uppercase}
  .b-success{background:var(--ok)}.b-failed{background:var(--fail)}.b-running{background:var(--run)}
  .b-pending,.b-created,.b-waiting_for_resource,.b-preparing{background:var(--pend)}
  .b-canceled,.b-skipped,.b-manual{background:var(--skip)}
  .jobs{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
  .job{font-size:12px;border:1px solid var(--border);border-radius:999px;padding:2px 9px;display:inline-flex;gap:6px;align-items:center}
  .dot{width:8px;height:8px;border-radius:50%;background:var(--skip)}
  .d-success{background:var(--ok)}.d-failed{background:var(--fail)}.d-running{background:var(--run);animation:pulse 1.2s infinite}
  .d-pending,.d-created{background:var(--pend)}
  @keyframes pulse{50%{opacity:.35}}
  .commit{font-size:13px;border-top:1px solid var(--border);padding-top:10px}
  .commit b{font-weight:600}.commit a{color:var(--run);text-decoration:none}
  .meta{display:flex;gap:14px;font-size:12px;color:var(--muted);margin-top:8px;flex-wrap:wrap}
  section h2{font-size:16px;margin:0 0 10px}
  .cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px}
  .bar-row{display:grid;grid-template-columns:110px 1fr 36px;gap:8px;align-items:center;font-size:13px;margin:5px 0}
  .bar{height:10px;background:#eef2ff;border-radius:6px;overflow:hidden}
  .bar i{display:block;height:100%;background:var(--run)}
  button{border:1px solid var(--border);background:#fff;border-radius:8px;padding:5px 12px;cursor:pointer;font-size:13px}
  button.on{background:var(--run);color:#fff;border-color:var(--run)}
  .err{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:12px;padding:12px 16px;font-size:14px}
</style></head><body>
<header>
  <h1>GitLab Board</h1>
  <span class="muted" id="ver"></span>
  <span class="muted" id="updated">memuat…</span>
  <span style="flex:1"></span>
  <span class="muted">Report:</span>
  <button id="d7" class="on" onclick="setDays(7)">7 hari</button>
  <button id="d30" onclick="setDays(30)">30 hari</button>
</header>
<div class="wrap">
  <div id="err"></div>
  <section><h2>Pipeline &amp; commit terakhir per project</h2><div class="grid" id="board"></div></section>
  <section><h2>Report aktivitas</h2><div class="cols" id="report"></div></section>
</div>
<script>
let days = 7;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function ago(iso){
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return 'baru saja';
  if (s < 3600) return Math.floor(s/60) + ' menit lalu';
  if (s < 86400) return Math.floor(s/3600) + ' jam lalu';
  return Math.floor(s/86400) + ' hari lalu';
}
async function load(){
  try {
    const [b, r] = await Promise.all([
      fetch('/api/board').then(x => x.json()),
      fetch('/api/report?days=' + days).then(x => x.json()),
    ]);
    if (b.error) throw new Error(b.error);
    document.getElementById('err').innerHTML = '';
    document.getElementById('ver').textContent = b.version ? 'v' + b.version : '';
    document.getElementById('updated').textContent =
      'diperbarui ' + new Date(b.generated_at).toLocaleTimeString('id-ID') + ' · auto-refresh 60 detik';
    document.getElementById('board').innerHTML = b.projects.map(p => \`
      <div class="card">
        <h3><a href="\${esc(p.web_url)}" target="_blank">\${esc(p.name)}</a></h3>
        <div class="path">\${esc(p.path)} · branch \${esc(p.branch)}</div>
        \${p.pipeline ? \`<span class="badge b-\${esc(p.pipeline.status)}">\${esc(p.pipeline.status)}</span>
          <span class="muted">pipeline <a href="\${esc(p.pipeline.web_url)}" target="_blank">#\${p.pipeline.id}</a> · \${ago(p.pipeline.created_at)}</span>
          <div class="jobs">\${p.pipeline.jobs.map(j =>
            \`<span class="job" title="\${esc(j.stage)} · \${esc(j.status)}"><span class="dot d-\${esc(j.status)}"></span>\${esc(j.name)}</span>\`).join('')}</div>\`
        : '<span class="muted">belum ada pipeline</span>'}
        \${p.last_commit ? \`<div class="commit">Commit terakhir oleh <b>\${esc(p.last_commit.author_name)}</b> · \${ago(p.last_commit.committed_date)}<br>
          <a href="\${esc(p.last_commit.web_url)}" target="_blank">\${esc(p.last_commit.short_id)}</a> \${esc(p.last_commit.title)}</div>\` : ''}
        <div class="meta"><span>MR terbuka: <b>\${p.open_mrs ?? '–'}</b></span>
        <span>aktivitas terakhir \${ago(p.last_activity_at)}</span></div>
      </div>\`).join('');
    const max = Math.max(1, ...r.committers.map(c => c.count));
    const tot = r.pipelines.success + r.pipelines.failed;
    const rate = tot ? Math.round(r.pipelines.success / tot * 100) : 0;
    document.getElementById('report').innerHTML = \`
      <div class="card"><h3>Siapa paling aktif commit (\${days} hari)</h3>
        \${r.committers.length ? r.committers.slice(0,10).map(c => \`
          <div class="bar-row"><span>\${esc(c.name)}</span>
          <span class="bar"><i style="width:\${Math.round(c.count/max*100)}%"></i></span>
          <span>\${c.count}</span></div>\`).join('') : '<span class="muted">tidak ada commit</span>'}
      </div>
      <div class="card"><h3>Pipeline \${days} hari terakhir</h3>
        <p style="font-size:28px;margin:6px 0">\${rate}% <span class="muted" style="font-size:13px">success rate</span></p>
        <div class="meta"><span style="color:var(--ok)">● sukses \${r.pipelines.success}</span>
        <span style="color:var(--fail)">● gagal \${r.pipelines.failed}</span>
        <span>● lainnya \${r.pipelines.other}</span></div>
      </div>
      <div class="card"><h3>Project basi (&gt;14 hari tanpa aktivitas)</h3>
        \${r.stale.length ? r.stale.map(s => \`<div class="commit" style="border:0;padding:4px 0">
          <a href="\${esc(s.web_url)}" target="_blank">\${esc(s.name)}</a>
          <span class="muted">· \${ago(s.last_activity_at)}</span></div>\`).join('')
        : '<span class="muted">tidak ada, semua project bergerak</span>'}
      </div>\`;
  } catch (e) {
    document.getElementById('err').innerHTML =
      '<div class="err">Gagal ambil data GitLab: ' + esc(e.message) + '</div>';
  }
}
function setDays(d){
  days = d;
  document.getElementById('d7').classList.toggle('on', d === 7);
  document.getElementById('d30').classList.toggle('on', d === 30);
  load();
}
load(); setInterval(load, 60000);
</script></body></html>`;
