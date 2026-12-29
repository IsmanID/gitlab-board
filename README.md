# gitlab-board

Papan monitoring GitLab self-hosted, satu layar:

- Status pipeline terakhir + tiap job per project (live), tab per grup,
  filter multi-status, dan CTA browse/download artifact per job
- Siapa terakhir commit, kapan, dan pesan commit-nya
- Report aktivitas grafik per hari/minggu/bulan: commit dan pipeline
  sukses vs gagal, kontributor teraktif, success rate, project basi
  (>14 hari tanpa aktivitas)
- Login TOTP (kode 6 digit aplikasi authenticator) dengan setup awal
  scan QR — board ini menampilkan data project kantor, jadi selalu
  terkunci kecuali mode demo lokal

Satu codebase, dua target deploy: **Docker/Portainer** (`server.js`) dan
**Vercel** (`api/*.js` + `middleware.js`). Logika inti bersama di
`lib/core.js`, handler API di `lib/handlers.js`, auth di `lib/auth.js`,
frontend statis di `public/`. Tanpa dependency npm. Data dari GitLab API
dengan cache 45 detik (di Vercel ditambah cache CDN
`s-maxage=45, stale-while-revalidate=120`) biar instance GitLab nggak
dibombardir.

## Autentikasi TOTP

- Login: kode 6 digit time-based (RFC 6238, SHA-1, periode 30 detik,
  toleransi ±1 langkah) dari aplikasi authenticator. Sesi cookie
  httpOnly bertanda tangan HMAC, berlaku 7 hari, ada tombol Keluar.
- Setup awal: halaman `/setup` men-generate secret, menampilkan QR
  (di-generate lokal di browser oleh `public/qr.js` — secret tidak
  pernah dikirim ke layanan QR pihak ketiga) + kunci manual, lalu
  konfirmasi kode pertama.
- Percobaan kode dibatasi: delay progresif + kunci 5 menit setelah
  5 kali gagal per IP. Di Vercel batas ini in-memory per instance
  serverless, jadi sifatnya best-effort, bukan jaminan global.
- Reset kalau authenticator hilang: hapus/ganti `TOTP_SECRET`
  (Vercel) atau hapus file `data/totp.json` (Docker), nyalakan
  `ALLOW_SETUP=1`, redeploy, ulangi setup, matikan lagi `ALLOW_SETUP`.

## Jalanin via Portainer (stack dari repository)

Portainer → Stacks → Add stack → **Repository**:

- Repository URL: repo ini
- Reference: `refs/heads/main`
- Compose path: `docker-compose.yml`
- Authentication: nyalakan (repo private), username + PAT GitHub

Environment variables di Portainer:

| Variable | Isi |
|---|---|
| `GITLAB_API_TOKEN` | PAT GitLab scope `read_api` |
| `GITLAB_GROUP_ID` | opsional, id grup (kosong = semua project membership) |
| `TOTP_SECRET` | opsional; kosongkan untuk setup lewat `/setup` |
| `BOARD_SECRET` | opsional, kunci tanda tangan sesi |

`GITLAB_BASE_URL` diatur di `docker-compose.yml`.

Buka `http://localhost:14080` — pertama kali diarahkan ke `/setup`,
secret hasil setup disimpan ke volume `gitlab-board-data`
(`/app/data/totp.json`), jadi cukup sekali. Port di-bind `127.0.0.1`;
jangan dibuka ke publik tanpa reverse proxy HTTPS.

## Deploy ke Vercel

Repo ini private dan plan Hobby tidak bisa Git integration untuk repo
private, jadi deploy lewat Vercel CLI dari folder repo:

```bash
npm i -g vercel   # sekali saja
vercel link       # sekali saja, pilih scope/project
vercel --prod
```

Environment variables di Vercel (Settings → Environment Variables,
target Production):

| Variable | Isi |
|---|---|
| `GITLAB_BASE_URL` | `https://git.pentacode.id` |
| `GITLAB_API_TOKEN` | PAT GitLab scope `read_api` |
| `GITLAB_GROUP_ID` | opsional, id grup |
| `ALLOW_SETUP` | `1` hanya saat setup awal, hapus setelahnya |
| `TOTP_SECRET` | secret dari setup awal (lihat di bawah) |
| `BOARD_SECRET` | opsional, kunci tanda tangan sesi |

Setup awal di Vercel (filesystem-nya ephemeral, secret final tinggal
di env):

1. Set env di atas dengan `ALLOW_SETUP=1`, **tanpa** `TOTP_SECRET`
   dulu, lalu `vercel --prod`.
2. Buka `https://<project>.vercel.app/setup`, scan QR dengan aplikasi
   authenticator, konfirmasi kode pertama.
3. Simpan secret yang ditampilkan sebagai env `TOTP_SECRET`, hapus
   `ALLOW_SETUP`, lalu `vercel --prod` lagi.
4. Setelah itu `/setup` nonaktif permanen dan login TOTP aktif.

Tanpa `TOTP_SECRET` dan tanpa `ALLOW_SETUP`, board **fail-closed**
(503) — tidak pernah terbuka tanpa auth. Jangan matikan mekanisme ini:
URL Vercel itu publik, isinya data project kantor.

Region function diset `sin1` dan `maxDuration` 60 detik di
`vercel.json`.

## Jalanin manual

```bash
GITLAB_BASE_URL=https://git.pentacode.id \
GITLAB_API_TOKEN=glpat-xxxx \
node server.js
# atau lihat tampilan tanpa token & tanpa login: MOCK=1 node server.js
```

`public/report.html` adalah salinan `public/index.html` (SPA yang sama,
routing dari pathname). Kalau mengubah frontend, edit `index.html`
lalu jalankan `npm run sync-pages`.
