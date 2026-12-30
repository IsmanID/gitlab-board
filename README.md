# gitlab-board

Papan monitoring GitLab self-hosted, satu layar:

- Status pipeline terakhir + tiap job per project (live), tab per grup,
  filter multi-status, dan CTA browse/download artifact per job
- Siapa terakhir commit, kapan, dan pesan commit-nya
- Report aktivitas grafik per hari/minggu/bulan: commit dan pipeline
  sukses vs gagal, kontributor teraktif, success rate, project basi
  (>14 hari tanpa aktivitas)
- Monitoring Sites di `/sites`: probe eksternal semua situs —
  up/down, HTTP code, latency, sisa hari SSL, tech stack terdeteksi,
  plugin WordPress yang terekspos, bulk import domain (lihat bagian
  Sites di bawah)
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
  5 kali gagal per IP. Dengan KV store batas ini persisten global;
  dengan Blob sifatnya best-effort (read-modify-write, tidak atomik);
  tanpa keduanya in-memory per instance serverless.
- **Auto-close**: begitu pairing pertama berhasil, secret disimpan
  permanen (KV atau Blob private di Vercel, file volume di Docker)
  dan setup tertutup selamanya — meskipun `ALLOW_SETUP` masih `1`,
  efektifnya 0. Tidak ada ritual copy secret ke env dan tidak perlu
  redeploy lagi. Urutan resolusi secret: env `TOTP_SECRET` → KV
  `gb:totp_secret` → Blob private `gitlab-board/state.json` → file
  `data/totp.json`. Secret hanya disimpan di blob mode **private**
  (butuh token untuk membaca), tidak pernah di blob public.
- Reset kalau authenticator hilang: hapus key `gb:totp_secret` +
  `gb:setup_closed` di KV, atau hapus blob
  `gitlab-board/state.json` di Blob store (atau hapus `TOTP_SECRET`
  dari env, atau hapus file `data/totp.json` di Docker), nyalakan
  `ALLOW_SETUP=1`, redeploy sekali, pairing ulang — setelah itu
  auto-close lagi.

## Monitoring Sites (probe eksternal)

Halaman `/sites` (navbar Board | Report | Sites; route lama
`/wordpress` redirect ke sini) memonitor **semua situs** dari luar,
tanpa agent/plugin apa pun di situs target — seperti monitoring
domain, ditambah info tech stack:

- **Tambah / Import situs** (collapsible, default tertutup): tambah
  satu situs (nama opsional + URL) atau **bulk import** tempel daftar
  domain, satu per baris (boleh pakai `https://` dan path, mis.
  `situs.id/blog`) — tiap domain langsung di-probe. Hapus per situs,
  atau centang beberapa lalu **Hapus terpilih**.
- Per situs tampil: badge Up/Down (dari keterjangkauan homepage),
  HTTP code, latency, URL final setelah redirect, sisa hari SSL
  berwarna (kuning <30 hari, merah <7 hari), terakhir dicek, titik
  riwayat 20 cek terakhir, link situs (+ `wp-admin` kalau WordPress),
  tombol cek ulang dan hapus. Ringkasan di atas: total situs, up,
  down, SSL <30 hari. Filter Semua/Up/Down/WordPress + chip per tech
  stack yang terdeteksi, pencarian nama/domain/stack/plugin.
- **Tech stack** dari sinyal yang benar-benar terekspos: header
  `Server`/`X-Powered-By`, meta generator, cookie khas, path aset
  khas — WordPress, WooCommerce, Next.js, Nuxt, Laravel (+Livewire),
  Shopify, Drupal, Joomla, Ghost, Hugo/Jekyll/Gatsby/Astro, Angular,
  Express, PHP, plus platform Vercel/Netlify/Cloudflare/LiteSpeed.
  Sinyal lemah ditandai `?` (dugaan), bukan diklaim pasti.
- Kalau WordPress: versi **bila terekspos** (banyak situs
  menyembunyikannya) dan **plugin yang terdeteksi dari luar** —
  namespace REST di `/wp-json/` (fallback `?rest_route=/`, mis.
  `wc/*` WooCommerce, `yoast/*`, `elementor/*`, `contact-form-7/*`)
  dan aset `/wp-content/plugins/<slug>/` di homepage. Ini daftar
  sebagian; daftar plugin lengkap + update menunggu **Fase 2**
  (agent plugin di tiap situs).
- Probe budget 8 detik per situs, konkurensi 10, cap body 512 KB,
  redirect diikuti manual maks 5 hop. Hasil disimpan sebagai cache:
  halaman membuka cache dan cek ulang otomatis bila cache >10 menit
  atau dari versi probe lama; ada tombol **Cek ulang semua** dan cek
  per situs.
- Registry persisten: Blob private `gitlab-board/wp.json` di Vercel
  (nama pathname lama dipertahankan supaya data tidak hilang;
  terpisah dari state auth `gitlab-board/state.json`), KV key
  `gb:wp_sites` bila KV ada, atau file `data/wp.json` di volume
  Docker. API-nya `GET/POST/DELETE /api/sites` +
  `POST /api/sites/check` (alias lama `/api/wp` tetap jalan), semua
  di belakang login TOTP yang sama (tanpa sesi 401).
- SSRF guard: hanya http/https ke host publik. Localhost, IP
  privat/link-local, dan hostname intranet ditolak; hasil DNS
  divalidasi lalu koneksi di-pin ke IP itu, redirect divalidasi
  ulang tiap hop. (`WP_PROBE_ALLOW_PRIVATE=1` hanya untuk harness
  test stub lokal — jangan pernah diset di produksi.)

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
| `BLOB_READ_WRITE_TOKEN` | dari Blob store **private** yang di-connect ke project, terpasang otomatis (atau `BLOB_STORE_ID` + OIDC) |
| `KV_REST_API_URL` + `KV_REST_API_TOKEN` | alternatif: dari KV store, terpasang otomatis saat store di-connect |
| `ALLOW_SETUP` | `1` untuk membuka pairing awal; setelah pairing berhasil setup auto-close, nilai ini tidak berpengaruh lagi |
| `TOTP_SECRET` | opsional, hanya fallback lama tanpa KV/Blob |
| `BOARD_SECRET` | opsional, kunci tanda tangan sesi |

Setup awal di Vercel dengan Blob private (sekali pairing, langsung
auto-close):

1. Buat Blob store **private** dan connect ke project (dashboard
   Vercel → project gitlab-board → **Storage** → Create Database →
   **Blob** → access **Private**), atau lewat API/tool. Env
   `BLOB_READ_WRITE_TOKEN` terpasang otomatis. Alternatifnya KV
   store Upstash Redis seperti sebelumnya.
2. Set env di atas dengan `ALLOW_SETUP=1`, lalu deploy.
3. Buka `https://<project>.vercel.app/setup`, scan QR dengan aplikasi
   authenticator, konfirmasi kode pertama. **Selesai** — secret masuk
   blob private `gitlab-board/state.json`, setup tertutup otomatis
   permanen, kamu langsung masuk board. Tidak ada copy secret ke env,
   tidak ada redeploy susulan.

Tanpa KV/Blob, alur lama tetap berlaku sebagai fallback: setelah konfirmasi
kode, halaman setup menampilkan secret untuk disimpan sebagai env
`TOTP_SECRET`, lalu hapus `ALLOW_SETUP` dan redeploy.

Tanpa secret di mana pun dan tanpa `ALLOW_SETUP`, board
**fail-closed** (503) — tidak pernah terbuka tanpa auth. Jangan
matikan mekanisme ini: URL Vercel itu publik, isinya data project
kantor. Selama `ALLOW_SETUP=1` dan belum pairing, halaman `/setup`
terbuka publik — pairing segera setelah deploy, jangan dibiarkan.

Region function diset `sin1` dan `maxDuration` 60 detik di
`vercel.json`.

## Jalanin manual

```bash
GITLAB_BASE_URL=https://git.pentacode.id \
GITLAB_API_TOKEN=glpat-xxxx \
node server.js
# atau lihat tampilan tanpa token & tanpa login: MOCK=1 node server.js
```

`public/report.html` dan `public/sites.html` adalah salinan
`public/index.html` (SPA yang sama, routing dari pathname). Kalau
mengubah frontend, edit `index.html` lalu jalankan
`npm run sync-pages`.
