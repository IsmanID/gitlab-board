# gitlab-board

![Versi](https://img.shields.io/badge/versi-0.9.0--alpha.19-blue)
![Node](https://img.shields.io/badge/Node-%3E%3D%2018-339933)
![Dependency](https://img.shields.io/badge/dependency-nol-brightgreen)

Papan monitoring GitLab self-hosted + monitoring situs, satu layar:

- Status pipeline terakhir + tiap job per project (live), tab per grup,
  filter multi-status, dan CTA browse/download artifact per job —
  tiga view mode: **Grid**, **Tabel**, dan **3D kota project**
  (menara isometrik bertekstur: tinggi = aktivitas pipeline 30 hari,
  warna/material = status, grup = distrik; lihat bagian View 3D)
- Siapa terakhir commit, kapan, dan pesan commit-nya
- Report aktivitas grafik per hari/minggu/bulan: commit dan pipeline
  sukses vs gagal, kontributor teraktif, success rate, project basi
  (>14 hari tanpa aktivitas)
- Monitoring Sites di `/sites`: probe eksternal semua situs —
  up/down, HTTP code, latency, sisa hari SSL, tech stack terdeteksi,
  grup manual, situs nonaktif (disabled), breakdown up per tech stack
  dan per grup, bulk import domain — plus agent
  [Pantawlink](https://github.com/IsmanID/pantawlink) buat situs
  WordPress: update core/plugin/theme, PHP (+peringatan EOL), backup,
  cron (lihat bagian Sites di bawah)
- **PWA installable** + halaman ringkasan `/summary` mobile-first:
  Sites up/total + yang down + SSL kritis (<7 hari), pipeline
  sukses/gagal/running + project gagal terakhir, sekali lirik dari
  home screen Android (lihat bagian PWA di bawah)
- **Push notification** ke HP (Web Push standar VAPID, tanpa
  dependency): situs terkonfirmasi down/pulih, pipeline gagal baru,
  SSL <7 hari — anti-spam flap, tombol aksi kontekstual per
  kejadian, pemicu berkala cron-job.org
  (lihat bagian Push notification di bawah)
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

## Screenshot

Semua screenshot memakai data contoh (mode `MOCK=1` + registry demo),
bukan data produksi.

**Board** — pipeline & commit terakhir per project:

![Board](docs/screenshots/board-desktop.png)

**Board view 3D** — kota project: menara bertekstur prosedural,
tinggi dari aktivitas pipeline 30 hari, warna dari status terakhir:

![Board 3D](docs/screenshots/city3d-desktop.png)

**Report** — aktivitas commit/pipeline per hari/minggu/bulan:

![Report](docs/screenshots/report-desktop.png)

**Sites** — KPI up/total, breakdown per tech stack + per grup, kartu
situs dengan badge agent Pantawlink, dan situs nonaktif yang redup:

![Sites desktop](docs/screenshots/sites-desktop.png)

![Sites mobile](docs/screenshots/sites-mobile.png)

**Summary (PWA)** — ringkasan sekali lirik, halaman awal aplikasi
terinstall, dengan bar install fixed di atas dan kartu notifikasi
push di bawah:

![Summary mobile](docs/screenshots/summary-mobile.png)

## View 3D — kota project

Toggle **Grid | Tabel | 3D** di toolbar Board (pilihan tersimpan di
`localStorage`). Di view 3D tiap project jadi menara isometrik di
distrik grupnya, digambar SVG prosedural murni — tanpa library 3D
(Three.js dkk), tanpa aset eksternal, tanpa function Vercel baru.

- **Tinggi menara = aktivitas pipeline 30 hari terakhir** per project
  dari GitLab API (semua branch, skala akar biar project kecil tetap
  kelihatan), diambil lewat `/api/board?activity=1` — numpang endpoint
  board biar tetap dalam batas 12 functions Hobby. Satu request per
  project, total dari header `x-total` GitLab; kalau header itu tidak
  ada, fallback menghitung halaman dengan cap **3 halaman × 100**
  pipeline per project dan angkanya ditandai `≥`. Cache aktivitas
  **1 jam** (server + CDN), keterangan waktu diperbarui tampil di
  bawah kota. Kalau data aktivitas gagal diambil, tinggi menara
  seragam sementara dan keterangannya bilang begitu — warna status
  tetap asli.
- **Material/tekstur per status** (prinsip material apple_design:
  highlight tepi atas + diagonal kaca, shading tiga sisi satu sumber
  cahaya, legenda translusen blur, label solid kontras): sukses =
  kaca hijau terang, jendela menyala hangat (deterministik dari nama
  project, kepadatan mengikuti aktivitas); gagal = fasad merah kusam,
  jendela gelap, retak + asap halus; running = biru dengan garis
  cahaya naik; pending = amber; canceled/skipped = slate kusam;
  belum ada pipeline = fondasi beton bergaris konstruksi + crane
  kecil. Atap berdetail per tinggi: antena + lampu merah berkedip
  untuk menara tertinggi, unit AC, helipad untuk project besar
  (≥80 pipeline/30 hari). Tanah distrik bertekstur jalan grid +
  trotoar, bayangan lembut per menara, langit gradien mengikuti tema
  board.
- Filter grup/status yang sama bekerja di 3D, label menara
  anti-tabrakan otomatis, tap/klik menara (atau Tab + Enter, panah
  kiri/kanan pindah menara) membuka panel detail + penanda terpilih.
  Di mobile kota bisa digeser horizontal di dalam kartu dan panel
  detail pindah ke bawah; `prefers-reduced-motion` mematikan garis
  cahaya, asap, dan kedip beacon.

## PWA / install di Android

Board bisa diinstall ke home screen sebagai aplikasi (standalone,
tanpa chrome browser) yang membuka halaman ringkasan `/summary`:
Sites up/total + nama situs yang down + SSL kritis (<7 hari),
pipeline sukses/gagal/running + project gagal terakhir, waktu
diperbarui, tombol Refresh, dan navigasi ke Board/Report/Sites.
Sesi login TOTP yang sama tetap berlaku — tanpa sesi, `/summary`
mengarahkan ke `/login` seperti halaman lain.

Cara install (Chrome Android):

1. Buka board di Chrome Android, login seperti biasa.
2. Di bar hitam **"Install GitLab Board"** yang fixed di atas
   halaman Board/Report/Sites/Summary, tap **Install app** bila
   tombolnya tampil, lalu konfirmasi **Install**.
3. Bila tombolnya tidak tampil (prompt native belum siap): menu
   **⋮** Chrome → **Install app** / **Add to Home screen** →
   **Install** / **Add**.
4. Ikon **GitLab Board** muncul di home screen; membukanya langsung
   masuk ke `/summary`. Long-press ikon untuk shortcut
   Board/Report/Sites.

Bar install bisa ditutup (✕) dan tidak muncul lagi setelah ditutup
atau setelah aplikasi terinstall (mode standalone).

Keamanan service worker: hanya aset statis publik yang di-cache
(ikon, manifest, `pwa.js`, `qr.js`, `wa.js`, halaman offline). Respons
`/api/*`, halaman login/setup, dan HTML halaman terautentikasi
**tidak pernah** masuk cache; navigasi selalu network-first dan
saat offline menampilkan halaman offline yang jujur, bukan data
basi seolah-olah live. Nama cache mengikuti versi aplikasi dan
cache lama dibersihkan saat update.

## Push notification

Notifikasi dikirim ke perangkat yang mengaktifkan (per perangkat,
bisa lebih dari satu) saat ada transisi yang berarti — bukan tiap
cek. Web Push standar: VAPID (RFC 8292) + enkripsi payload
aes128gcm (RFC 8291) diimplementasikan murni dengan Node crypto di
`lib/push.js`, tanpa dependency npm dan tanpa CDN. Payload
terenkripsi ujung-ke-ujung; push service (FCM/Mozilla/Apple) tidak
bisa membaca isinya.

**Cara mengaktifkan di HP:**

1. Buka aplikasi terinstall (atau board di Chrome Android), login,
   masuk halaman **Summary**.
2. Di kartu **Notifikasi push**, tap **Aktifkan notifikasi**, lalu
   **Allow/Izinkan** pada prompt browser.
3. Tap **Tes notifikasi** — notifikasi tes harus muncul di HP,
   lengkap dengan dua tombol contoh (**Kirim WA** dan
   **Lihat Sites**). Tombol **Matikan notifikasi** melepas
   perangkat ini kapan pun.
4. Bila statusnya "izin diblokir": aktifkan izin notifikasi lewat
   pengaturan situs/aplikasi di HP, lalu muat ulang Summary.

**Aturan anti-spam** (diff di `lib/monitor.js`, state di Blob
private `gitlab-board/push-state.json`, subscription di
`gitlab-board/push.json` — terpisah dari state auth dan registry
Sites):

- Situs down: hanya setelah **2 cek berurutan gagal**, sekali saja
  sampai situs pulih. Down 1x lalu up (flap) = tidak ada
  notifikasi sama sekali, termasuk notifikasi pulihnya.
- Situs pulih: hanya bila sebelumnya terkonfirmasi down.
- Pipeline gagal: per id pipeline, sekali saja. Run pertama
  pemeriksa adalah baseline — pipeline yang sudah gagal sebelum
  fitur aktif dicatat tanpa notifikasi, biar tidak banjir lama.
- SSL sisa <7 hari: maks **1x per hari** (WIB) per situs.
- Situs nonaktif (disabled) tidak dicek dan tidak dinotifikasi.
  Banyak event sejenis dalam satu run (≥4) digabung jadi satu
  notifikasi ringkasan. Subscription kedaluwarsa (push service
  balas 404/410) dihapus otomatis.

**Tombol aksi kontekstual:** tiap notifikasi membawa maks 2 tombol
sesuai kejadiannya — situs down/pulih/SSL: **Kirim WA** +
**Lihat Sites**; ringkasan agregat situs: **Kirim WA** (kalimat
ringkas, maks 3 domain disebut) + **Lihat Sites**; pipeline gagal:
**Lihat Pipeline** (board) + **Summary**; ringkasan pipeline:
**Summary** + board; notifikasi tes: **Kirim WA** + **Lihat Sites**
sebagai contoh (teks WA-nya bilang itu contoh). Tombol **Kirim WA**
notifikasi membuka halaman internal board
**`/wa-forward?text=…`** (alpha.15, manual alpha.16), bukan skema kustom/intent
langsung dari service worker: SW tidak punya document/user
gesture halaman dan Chrome membatasi `clients.openWindow` ke
skema kustom/intent dari SW — terbukti di HP user 2027-01-01,
semua varian halaman diagnostik `/wa-test` A–F masuk aplikasi
dari halaman (termasuk intent lengkap varian B), yang gagal
hanya tombol notifikasi yang membuka intent/skema dari SW.
Halaman forward (terautentikasi seperti halaman lain; sesi
habis diarahkan login lalu kembali ke halaman itu) menampilkan
kalimat yang akan dikirim dan **berhenti di situ** — sejak
alpha.16 load halaman tidak membuka WhatsApp sendiri di
platform mana pun (permintaan user: di mobile cukup sampai
halaman forward, dia yang manual tap tombol besarnya). Tombol
besar **Kirim WA** (href intent persis varian B di Android,
deeplink `whatsapp://send?text=…` di Firefox Android/iOS,
`wa.me` di desktop) + tombol menu share Web Share API sebagai
cadangan, keduanya manual dari tap user.
Tinggal pilih penerima/grup lalu tekan kirim di WhatsApp, jadi
tetap forward manual, bukan kirim otomatis. Klik tombol lain
membuka/fokus halamannya; klik badan notifikasi tetap membuka
halaman terkait seperti sebelumnya. Di lockscreen Android
tombol kadang baru muncul setelah notifikasi di-expand (tarik
ke bawah / tap panah), dan browser tanpa dukungan tombol aksi
tetap menampilkan notifikasi biasa. Keamanan: payload tidak
membawa URL eksternal — hanya teks kalimat (`wa_text`); service
worker memvalidasi teksnya (satu baris, maks 300 karakter,
tanpa URL berskema) lalu membuka URL forward internalnya
sendiri (teks tidak valid jatuh ke `/summary`), dan membuang
tombol yang rusak/eksternal. URL tombol lain hanya path
internal board.

**Template pesan WhatsApp** (alpha.17): kalimat yang diforward
tombol **Kirim WA** bisa diedit dari halaman **Sites** — buka
collapsible **Template pesan WhatsApp** persis di bawah
**Tambah / Import situs** (di atas toolbar Filter). Ada editor
per jenis kejadian: situs down, normal, pulih, SSL kritis, belum
dicek, nonaktif, plus agregat down/pulih/SSL (≥4 kejadian
sejenis). Tiap kolom ada pratinjau data contoh yang berubah
langsung saat mengetik, badge Bawaan/Custom tersimpan/Diubah,
hitung karakter, dan tombol **Reset jenis ini**; di bawah ada
**Simpan template** dan **Reset semua ke bawaan** (dengan dialog
konfirmasi). Placeholder yang bisa dipakai — tap chip-nya buat
menyisipkan ke kolom aktif: `{domain}` domain situs, `{http}`
mis. `HTTP 500` (down tanpa HTTP: `timeout`/`tidak terjangkau`),
`{waktu}` jam cek mis. `14.05 WIB`, `{ssl_hari}` sisa hari SSL,
`{jumlah}` banyak situs agregat, `{daftar}` maks 3 domain +
`, +n lainnya`. Placeholder lain dibiarkan apa adanya di pesan
dan ditandai kuning di pratinjau. Aturan simpan: satu baris,
maks 300 karakter, tanpa URL berskema dan tanpa token/secret —
yang tidak valid ditolak editor dan server dengan pesan per
jenis, tidak ada simpan separuh. Kolom kosong, sama persis
bawaan, atau di-reset = tidak disimpan, dan kalimat bawaan
alpha.16 yang dipakai persis (termasuk varian timeout dan SSL
sudah kedaluwarsa). Template custom tersimpan di Blob private
`gitlab-board/wa-templates.json` (fallback KV
`gb:wa_templates`, file `data/wa-templates.json` di Docker)
lewat endpoint `/api/sites` yang sudah ada — tanpa function
Vercel baru. Hasilnya dipakai tombol Kirim WA tiap kartu Sites,
`wa_text` tombol Kirim WA notifikasi push berikutnya, dan
halaman forward `/wa-forward` yang menampilkannya. Pemeriksa
berkala membaca template dengan cache 60 detik; bila
penyimpanan gagal dibaca, notifikasi tetap jalan memakai cache
terakhir atau kalimat bawaan. Sejak alpha.18 tombol **Simpan
template** aktif untuk editan valid walau cek situs otomatis
sedang jalan (kliknya antre dan langsung terkirim begitu cek
selesai, dengan keterangan menunggu di dekat tombol) — sebelumnya
tombol ikut terkunci flag sibuk cek situs dan bisa nyangkut
disabled sesudah cek selesai. Template tidak valid tetap
menonaktifkan Simpan, sekarang dengan alasan + nama jenisnya
tampil di dekat tombol, bukan cuma di kolomnya.

**Pemeriksa berkala:** `GET|POST /api/cron/check` mem-probe situs
aktif (homepage saja, budget ketat, SSRF guard yang sama; hasil
digabung ke cache Sites tanpa menghapus deteksi stack/plugin),
mengambil pipeline terakhir tiap project, membandingkan dengan
state terakhir, lalu mengirim push hanya untuk transisi di atas.
Endpoint terproteksi `CRON_SECRET` (header `x-cron-secret` atau
`Authorization: Bearer …`, dibandingkan constant-time; tanpa
secret yang benar selalu 401). Vercel Hobby cron terlalu terbatas,
jadi pemicunya eksternal — contoh cron-job.org tiap 5–10 menit:

- URL: `https://<project>.vercel.app/api/cron/check`
- Method: GET (atau POST), interval 5–10 menit
- Header: `x-cron-secret: <nilai CRON_SECRET dari env Vercel>`

Env yang dibutuhkan (Production): `VAPID_PUBLIC_KEY`,
`VAPID_PRIVATE_KEY` (rahasia, tidak pernah ditampilkan ke
frontend/log), `VAPID_SUBJECT` (`mailto:…` atau URL https), dan
`CRON_SECRET`. Public key hanya disajikan ke sesi login lewat
`GET /api/push`. Mengganti pasangan kunci VAPID membuat semua
subscription lama tidak berlaku — perangkat harus mengaktifkan
ulang. Tes harness: `npm test` (vektor RFC 8291, JWT VAPID, stub
push service, diff anti-spam, tombol aksi + kalimat Kirim WA,
gerbang secret cron).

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

## Monitoring Sites (probe eksternal + agent Pantawlink)

Halaman `/sites` (navbar Board | Report | Sites; route lama
`/wordpress` redirect ke sini) memonitor **semua situs** dari luar —
seperti monitoring domain, ditambah info tech stack. Situs WordPress
bisa ditambah agent [Pantawlink](https://github.com/IsmanID/pantawlink)
buat data lengkap dari dalam situs:

- **Tambah / Import situs** (collapsible, default tertutup): tambah
  satu situs (nama opsional + URL) atau **bulk import** tempel daftar
  domain, satu per baris (boleh pakai `https://` dan path, mis.
  `situs.id/blog`) — tiap domain langsung di-probe. Hapus per situs,
  atau centang beberapa lalu **Hapus terpilih**.
- Per situs tampil: badge Up/Down (dari keterjangkauan homepage),
  HTTP code, latency, URL final setelah redirect, sisa hari SSL
  berwarna (kuning <30 hari, merah <7 hari), terakhir dicek, titik
  riwayat 20 cek terakhir, link situs (+ `wp-admin` kalau WordPress),
  tombol cek ulang dan hapus. KPI di atas: up/total dicek, down,
  situs aktif (+nonaktif), SSL <30 hari — plus **breakdown up
  dua-duanya**: per tech stack utama dan per grup manual (mis.
  WordPress 12/13, Klien A 3/3), klik pecahan untuk filter. Filter
  Semua/Up/Down/WordPress + chip per tech stack + Nonaktif,
  pencarian nama/domain/grup/stack/plugin.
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
  sebagian dari luar; daftar lengkapnya dari agent Pantawlink (di
  bawah).
- **Tombol Kirim WA di tiap kartu** (termasuk situs nonaktif):
  di HP membuka **langsung aplikasi WhatsApp** tanpa halaman
  perantara `api.whatsapp.com` — href anchor dinavigasikan
  browser sendiri dari tap user (klik tidak diintersep JS,
  supaya gesture/user activation utuh): Android Chrome/PWA
  lewat intent URI lengkap (action `VIEW` + category
  `BROWSABLE` + package `com.whatsapp` +
  `browser_fallback_url` ke `wa.me`; konsekuensinya WhatsApp
  Business tidak ikut kebuka dari jalur Android ini, HP yang
  hanya punya Business jatuh ke `wa.me`), Firefox Android +
  iOS/mobile lain lewat deeplink `whatsapp://send?text=…`
  (di sana Business masih bisa jadi penangan skema). Fallback
  `wa.me` jalur intent Android murni `browser_fallback_url`
  bawaan Chrome **tanpa timer JS** (alpha.13: timer 1,5 detik
  alpha.12 diduga balapan menavigasi ke `wa.me` sebelum intent
  membuka aplikasi, sehingga yang terbuka halaman perantara
  `api.whatsapp.com`); fallback timer visibilitychange/
  pagehide + timeout hanya di jalur `whatsapp://` Firefox
  Android/iOS, jadi `wa.me` tidak ikut kebuka bila aplikasi
  berhasil terbuka. Jalur sebelumnya terbukti gagal di HP
  Android user (alpha.10 intent setengah + navigasi script,
  alpha.11 `whatsapp://` polos jadi tab blank, alpha.12 intent
  + timer masuk halaman perantara, dan alpha.13 intent tanpa
  timer pun tetap masuk halaman `api.whatsapp.com` — gejala
  `browser_fallback_url` terpicu karena intent tidak
  ter-resolve di perangkat itu, sebab persisnya belum
  diketahui: kandidatnya package WhatsApp bukan `com.whatsapp`
  (Business/clone), penanganan intent dari PWA standalone,
  atau penangan skema lain). Karena itu alpha.14 menambah
  halaman diagnostik terautentikasi **`/wa-test`** (link dari
  `/summary`): enam tombol uji berlabel A–F dengan teks contoh
  sama — A Web Share API `navigator.share({text})` (share
  sheet Android, pilih WhatsApp), B intent `com.whatsapp`
  (jalur sekarang), C intent tanpa package (chooser penangan
  skema `whatsapp`), D intent `com.whatsapp.w4b` (Business),
  E `whatsapp://send?text=` polos, F `https://wa.me/?text=`
  (perantara, pembanding) — plus info perangkat yang terbaca
  halaman (mode PWA standalone vs browser, platform,
  `navigator.share` tersedia atau tidak, user agent). Tap
  satu-satu, kabari huruf mana yang masuk aplikasi. Hasil tes
  user 2027-01-01: **semua varian A–F berhasil masuk aplikasi
  dari halaman**, termasuk intent B — jadi format
  intent/package di HP itu beres, yang beda konteks tombol
  notifikasi (service worker tanpa document/gesture). Karena
  itu alpha.15 mengubah tombol Kirim WA **notifikasi** membuka
  halaman forward internal `/wa-forward` (lihat bagian Push),
  sedangkan tombol Kirim WA Sites tetap intent alpha.13 yang
  terbukti. Di
  desktop membuka `wa.me/?text=…` di tab baru (WhatsApp
  Web/desktop). Kalimat
  alert singkatnya sudah terisi dari status terakhir — mis.
  "⚠️ contoh.id down (HTTP 500), dicek 00.09 WIB. Tolong dicek ya.",
  "✅ contoh.id normal (HTTP 200), dicek 00.09 WIB.", SSL kritis
  (<7 hari) didahulukan dari kalimat normal ("⚠️ SSL contoh.id
  tinggal 3 hari, tolong diperpanjang ya."), belum dicek dan
  nonaktif punya kalimat statusnya sendiri. Tinggal pilih
  penerima/grup di WhatsApp lalu tekan kirim — ini forward manual,
  **bukan kirim otomatis** (board tidak punya nomor tujuan dan
  tidak mengirim apa pun sendiri). Kalimatnya dibentuk
  `public/wa.js`, pembentuk yang sama dengan tombol Kirim WA di
  push notification; isinya hanya domain + status + jam cek WIB.
- **Grup manual + disabled site:** tiap situs bisa diberi label grup
  (tombol Grup per kartu, bulk set grup via centang, atau saat tambah
  situs) buat breakdown per grup. Situs bisa **dinonaktifkan**
  (toggle per kartu / bulk via centang): tidak diprobe, keluar dari
  KPI dan breakdown, tampil redup berlabel Nonaktif, ada filter
  Nonaktif — cocok buat situs arsip/demo yang tidak perlu dialert.
- **Agent Pantawlink (Fase 2):** di kartu situs WordPress, tombol
  **Pasang Pantawlink** membuka dialog pairing: buat kode koneksi per
  situs (kode asli hanya tampil sekali; registry hanya menyimpan
  hash SHA-256-nya, yang sekaligus jadi kunci HMAC dua sisi),
  instruksi install plugin dari direktori WordPress.org (target
  publik, auto-update lewat wp.org) atau zip pilot yang bisa diunduh
  dari board (`/api/pantawlink-zip`, terautentikasi), status agent
  (belum terpasang/menunggu/terhubung/stale/terakhir terlihat/versi),
  rotate + revoke token. Saat situs dicek, board menarik status agent
  (HMAC-SHA256 atas timestamp+path, anti-replay 5 menit) dan kartu
  menampilkan badge update core/plugin/theme, versi PHP +
  peringatan EOL, versi agent, plugin aktif, backup terakhir, dan
  cron overdue. **Agent gagal dihubungi tidak membuat situs DOWN** —
  up/down tetap murni dari probe eksternal, agent ditandai stale.
  Plugin-nya pasif (tidak phone-home); repo + rilisnya di
  [IsmanID/pantawlink](https://github.com/IsmanID/pantawlink).
- Probe (alpha.19): homepage dapat budget sendiri (cek manual
  10 detik, pemeriksa berkala 8 detik); yang timeout/koneksi-reset
  di-retry sekali dengan budget lebih lama (20/15 detik) di dalam
  budget total bulk (50/45 detik, konkurensi 25/20) supaya situs
  lambat tapi sehat tidak divonis down dan bulk 61 situs tetap di
  bawah batas function 60 detik. Deteksi `/wp-json/` budget
  terpisah 5 detik dan tidak pernah mengubah up/down. Cap body
  512 KB, redirect diikuti manual maks 5 hop. Tiap kartu
  menampilkan **Load time** hasil probe terakhir (waktu respons
  probe homepage dari board, bukan full page load browser;
  >3 detik kuning, >8 detik oranye + badge Lambat, status tetap
  up) dan KPI **Lambat >3 dtk**. Hasil disimpan sebagai cache:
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
- Authentication: hanya bila repo private; repo ini publik, jadi bisa tanpa auth

Environment variables di Portainer:

| Variable | Isi |
|---|---|
| `GITLAB_API_TOKEN` | PAT GitLab scope `read_api` |
| `GITLAB_GROUP_ID` | opsional, id grup (kosong = semua project membership) |
| `TOTP_SECRET` | opsional; kosongkan untuk setup lewat `/setup` |
| `BOARD_SECRET` | opsional, kunci tanda tangan sesi |
| `VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` + `VAPID_SUBJECT` | opsional, push notification (lihat bagian Push) |
| `CRON_SECRET` | opsional, secret pemicu `/api/cron/check` |

`GITLAB_BASE_URL` diatur di `docker-compose.yml`.

Buka `http://localhost:14080` — pertama kali diarahkan ke `/setup`,
secret hasil setup disimpan ke volume `gitlab-board-data`
(`/app/data/totp.json`), jadi cukup sekali. Port di-bind `127.0.0.1`;
jangan dibuka ke publik tanpa reverse proxy HTTPS.

## Deploy ke Vercel

Deploy produksi lewat Vercel CLI dari folder repo (env tidak diubah
oleh rilis; registry Sites + state auth persisten di Blob private):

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
| `VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` + `VAPID_SUBJECT` | push notification; private key tipe sensitive |
| `CRON_SECRET` | secret pemicu `/api/cron/check` (header `x-cron-secret`) |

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
