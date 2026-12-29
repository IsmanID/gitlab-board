// middleware.js — gerbang auth Vercel (Edge runtime).
// Tanpa sesi valid: halaman diarahkan ke /login, API balas 401.
// Tanpa TOTP_SECRET: fail-closed 503 (atau arahkan ke /setup bila ALLOW_SETUP=1).
// Token sesi sama persis dengan lib/auth.js: v1.<exp>.<hmac-sha256 base64url>,
// kunci = SHA-256(BOARD_SECRET || "gb-session:" + TOTP_SECRET).

export const config = {
  matcher: ['/((?!login|setup|qr\\.js|favicon\\.ico|api/login|api/logout|api/setup).*)'],
};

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
  const isApi = url.pathname.startsWith('/api/');
  const secret = (process.env.TOTP_SECRET || '')
    .toUpperCase().replace(/[\s=-]/g, '');

  if (!secret) {
    if (process.env.ALLOW_SETUP === '1') {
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
        message: 'Board belum dikonfigurasi: set env TOTP_SECRET, atau nyalakan ALLOW_SETUP=1 untuk setup awal.',
      }, { status: 503 });
    }
    return new Response(
      'GitLab Board belum dikonfigurasi. Set env TOTP_SECRET, ' +
      'atau nyalakan ALLOW_SETUP=1 lalu redeploy untuk setup awal.',
      { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  const token = cookieValue(req, 'gb_session');
  if (await verifySession(token, secret)) return; // lanjut
  if (isApi) {
    return Response.json(
      { error: 'unauthorized', message: 'Masuk dulu dengan kode authenticator.' },
      { status: 401 });
  }
  return Response.redirect(new URL('/login', req.url), 307);
}
