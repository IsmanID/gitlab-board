// middleware.js — gerbang auth Vercel (Edge runtime).
// Tanpa sesi valid: halaman diarahkan ke /login, API balas 401.
// Secret TOTP: env TOTP_SECRET -> KV gb:totp_secret -> Blob private
// gitlab-board/state.json (hasil pairing,
// setup auto-close permanen setelahnya). Tanpa secret: fail-closed 503,
// atau arahkan ke /setup bila ALLOW_SETUP=1 dan setup belum ditutup.
// Token sesi sama persis dengan lib/auth.js: v1.<exp>.<hmac-sha256 base64url>,
// kunci = SHA-256(BOARD_SECRET || "gb-session:" + secret).

export const config = {
  // api/cron/check dikecualikan dari gerbang sesi: pemicunya
  // cron-job.org (bukan browser) dan handler-nya sendiri yang
  // memeriksa CRON_SECRET constant-time (tanpa secret benar = 401).
  matcher: ['/((?!login|setup|qr\\.js|favicon\\.ico|api/login|api/logout|api/setup|api/cron/check|manifest\\.webmanifest|sw\\.js|pwa\\.js|wa\\.js|offline|icons/).*)'],
};

function normalize(s) {
  return String(s || '').toUpperCase().replace(/[\s=-]/g, '');
}

function kvConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return { url: String(url).replace(/\/+$/, ''), token };
}

async function kvGet(key) {
  const cfg = kvConfig();
  if (!cfg) return null;
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['GET', key]),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.error) return null;
    return data.result;
  } catch (_) {
    return null;
  }
}

// State Blob private: baca tanpa cache CDN (cache=0), token RW atau OIDC.
async function blobState(req) {
  const oidc = (req && req.headers.get('x-vercel-oidc-token')) ||
    process.env.VERCEL_OIDC_TOKEN || '';
  let storeId = String(process.env.BLOB_STORE_ID || '').replace(/^store_/, '');
  let token = '';
  if (oidc && storeId) token = oidc;
  else if (process.env.BLOB_READ_WRITE_TOKEN) {
    token = process.env.BLOB_READ_WRITE_TOKEN;
    if (!storeId) storeId = token.split('_')[3] || '';
  }
  if (!token || !storeId) return null;
  const base = process.env.GB_BLOB_READ_BASE ||
    `https://${storeId}.private.blob.vercel-storage.com`;
  const pathname = process.env.BLOB_STATE_PATHNAME || 'gitlab-board/state.json';
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/${pathname}?cache=0`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store',
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch (_) {
    return null;
  }
}

// Cache secret ter-resolusi 30 detik di instance Edge. Null tidak di-cache:
// begitu pairing selesai, request berikutnya langsung melihat secret.
let secretCache = { at: 0, secret: null };
async function resolveSecret(req) {
  const env = normalize(process.env.TOTP_SECRET);
  if (env) return { secret: env, setupClosed: false };
  const now = Date.now();
  if (secretCache.secret && now - secretCache.at < 30000) {
    return { secret: secretCache.secret, setupClosed: true };
  }
  const [kvSecret, closed] = await Promise.all([
    kvGet('gb:totp_secret'), kvGet('gb:setup_closed'),
  ]);
  let secret = normalize(kvSecret) || null;
  let setupClosed = closed === '1' || closed === 1;
  if (!secret) {
    const st = await blobState(req);
    if (st) {
      secret = normalize(st.totp_secret) || null;
      if (st.setup_closed) setupClosed = true;
    }
  }
  if (secret) secretCache = { at: now, secret };
  return { secret, setupClosed };
}

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') +
    '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function verifySession(token, totpSecret) {
  if (!token || !totpSecret) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const exp = parseInt(parts[1], 10);
  if (!exp || exp < Math.floor(Date.now() / 1000)) return false;
  const enc = new TextEncoder();
  const material = process.env.BOARD_SECRET || `gb-session:${totpSecret}`;
  const keyHash = await crypto.subtle.digest('SHA-256', enc.encode(material));
  const key = await crypto.subtle.importKey(
    'raw', keyHash, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  let sig;
  try { sig = b64urlToBytes(parts[2]); } catch (_) { return false; }
  return crypto.subtle.verify('HMAC', key, sig, enc.encode(`v1.${parts[1]}`));
}

function cookieValue(req, name) {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      return decodeURIComponent(part.slice(i + 1).trim());
    }
  }
  return null;
}

export default async function middleware(req) {
  const url = new URL(req.url);
  // Route lama halaman WordPress -> Sites (sebelum gerbang auth,
  // supaya link lama tetap mendarat benar; /sites sendiri tetap
  // di belakang login).
  if (url.pathname === '/wordpress') {
    return Response.redirect(new URL('/sites', req.url), 307);
  }
  const isApi = url.pathname.startsWith('/api/');
  const { secret, setupClosed } = await resolveSecret(req);

  if (!secret) {
    if (process.env.ALLOW_SETUP === '1' && !setupClosed) {
      if (isApi) {
        return Response.json(
          { error: 'setup_required', message: 'Setup awal belum selesai.' },
          { status: 503 });
      }
      return Response.redirect(new URL('/setup', req.url), 307);
    }
    // fail-closed: jangan pernah terbuka tanpa auth
    if (isApi) {
      return Response.json({
        error: 'not_configured',
        message: 'Board belum dikonfigurasi: pairing authenticator lewat /setup ' +
          '(nyalakan ALLOW_SETUP=1 untuk setup awal).',
      }, { status: 503 });
    }
    return new Response(
      'GitLab Board belum dikonfigurasi. Nyalakan ALLOW_SETUP=1 lalu redeploy ' +
      'untuk pairing authenticator sekali di /setup; setelah itu setup ' +
      'tertutup otomatis.',
      { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  const token = cookieValue(req, 'gb_session');
  if (await verifySession(token, secret)) return; // lanjut
  if (isApi) {
    return Response.json(
      { error: 'unauthorized', message: 'Masuk dulu dengan kode authenticator.' },
      { status: 401 });
  }
  // Sesi habis: login dulu, lalu kembali ke halaman tujuan
  // (mis. /wa-forward?text=... dari tombol notifikasi).
  // login.html memvalidasi next hanya path internal.
  const loginUrl = new URL('/login', req.url);
  loginUrl.searchParams.set('next', url.pathname + url.search);
  return Response.redirect(loginUrl, 307);
}
