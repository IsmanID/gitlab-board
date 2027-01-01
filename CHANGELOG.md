# Changelog

Semua rilis gitlab-board dicatat di sini. Versi mengikuti semver;
selama belum stabil memakai suffix alpha/beta. Setiap rilis diberi
tag git `v<versi>` dan versinya tampil di header dashboard.

## v0.9.0-alpha.19 — 2027-01-01

Perbaikan status down palsu situs lambat + keterangan load time,
laporan user: "kenapa ya, gua cek drm sama rallybase bisa dibuka
di web, tapi statusnya down" lalu "kalo gitu kasih keterangan
load time di tiap site".

- **Akar masalah (terbukti curl):** kedua situs sehat tapi lambat
  — drmwear.id HTTP 200 total ~6,0 detik (TTFB ~5,3 detik),
  rally-base-lac.vercel.app HTTP 200 total ~8,2–8,7 detik.
  Budget probe lama terlalu pendek: pemeriksa berkala 6 detik
  memvonis keduanya timeout/down, cek manual 8 detik (dibagi
  homepage + wp-json) juga melewati rally-base.
- **Probe tidak lagi memvonis situs lambat sehat:** homepage dapat
  budget sendiri (manual 10 detik, berkala 8 detik); timeout /
  koneksi-reset di-retry sekali dengan budget lebih lama
  (20/15 detik) di dalam budget total bulk (50/45 detik,
  konkurensi 25/20) supaya bulk 61 situs tetap di bawah batas
  function 60 detik. DNS gagal, koneksi ditolak, dan HTTP 5xx
  tidak di-retry (kegagalan nyata). Yang tetap diam sesudah retry
  error-nya jujur: "Timeout (dicoba 2x, terakhir >15 dtk tidak
  merespons)". Deteksi `/wp-json/` budget terpisah 5 detik —
  wp-json lambat tidak mengubah up/down. Deadline sekarang total
  (timer keras + DNS dibatasi deadline), body yang menetes pelan
  tidak bisa melewati budget. `PROBE_VERSION` naik ke 3: cache
  hasil lama otomatis cek ulang saat halaman dibuka.
- **Load time di tiap kartu Sites:** pill "Load time 850 ms" /
  "1,2 dtk" / "8,7 dtk" (koma desimal Indonesia) dari probe
  terakhir, tersimpan di cache probe (`latency_ms`). Tooltip
  jujur: waktu respons probe homepage dari board, bukan full
  page load browser. >3 detik kuning, >8 detik oranye + badge
  **Lambat** — status tetap Up. KPI baru **Lambat >3 dtk**.
- Tes: `test/probe.test.js` baru (stub lokal: lambat sehat up
  sesudah retry, hang tetap down 2x coba, HTTP 500 down tanpa
  retry, body trickle dipotong deadline, wp-json menggantung
  tidak membuat down, budget bulk memotong, summary lambat,
  format load time). Simulasi timing persis dua domain dengan
  opsi cron baru: drm ~6,0 dtk up 1x coba, rally ~8,7 dtk up
  sesudah retry. Harness browser mobile 390px: kartu 850 ms /
  1,2 / 6,0 kuning / 8,7 oranye + badge Lambat tampil, KPI
  Lambat = 2, tanpa overflow horizontal. `npm test` hijau,
  `node --check` semua file JS yang diubah.

## v0.9.0-alpha.18 — 2027-01-01

Perbaikan bug editor template WhatsApp alpha.17, laporan user:
"gua dah ubah template nya (muncul info diubah) tapi tombol
simpannya disabled."

- **Akar masalah:** tombol **Simpan template** (dan **Reset semua
  ke bawaan**) ikut dikunci `wpBusy`, flag sibuk cek/mutasi situs.
  Auto-check situs basi berjalan lama, jadi editan valid pun
  tombolnya mati selama cek jalan; lebih parah, `wpMutate`
  selesai tanpa me-refresh editor, jadi tombol **tetap mati
  sesudah cek selesai** sampai user mengetik lagi. Tereproduksi
  persis di harness browser: data situs basi, auto-check tertahan,
  edit satu template valid → badge "Diubah — belum disimpan",
  Simpan disabled, dan tetap disabled sesudah cek dilepas.
  Template bawaan semua jenis terbukti lolos validasinya sendiri
  (emoji, placeholder, tanda baca) — bukan itu sebabnya.
- **Perbaikan:** Simpan/Reset sekarang hanya dikunci validasi +
  simpan/reset template sendiri yang sedang antre/jalan
  (`waTplBusy`), tidak lagi `wpBusy`. Edit valid langsung
  mengaktifkan Simpan walau cek situs masih jalan; kliknya antre
  menunggu cek selesai lalu langsung terkirim (tidak hilang,
  tidak balapan mutasi), dengan keterangan "Menunggu cek situs
  selesai, lalu template langsung disimpan" di dekat tombol.
  `wpMutate` selesai sekarang me-refresh editor. Status dirty
  dihitung dari isi kolom vs tersimpan (bukan flag lengket), dan
  editan yang dibuat selagi antre/simpan tidak ditimpa hasil
  simpan. Reset jenis ini lalu Simpan juga aktif seperti biasa.
- **Invalid tetap disabled, alasannya jelas:** template tidak
  valid (URL berskema, token, >300 karakter, multi-baris) tetap
  menonaktifkan Simpan, sekarang dengan alasan + nama jenisnya
  tampil di dekat tombol ("Belum bisa disimpan — SSL kritis:
  Template tidak boleh memuat URL berskema."), selain error
  per-kolom yang sudah ada.
- Tes: harness browser mobile 390px + desktop dengan auto-check
  tertahan — edit valid Simpan aktif, klik antre lalu tersimpan
  begitu cek selesai, badge jadi Custom tersimpan dan kalimat
  tombol kartu berubah, edit kecil jenis lain, invalid URL
  disabled + alasan di dekat tombol lalu aktif lagi sesudah
  diperbaiki, reset jenis ini + simpan kembali Bawaan, reset
  semua lewat dialog konfirmasi, tanpa overflow horizontal.
  `npm test` hijau (termasuk tes baru: bawaan semua jenis lolos
  validasi sendiri + edit kecil valid, dan Simpan tidak dikunci
  `wpBusy`), `node --check` semua file JS yang diubah.

## v0.9.0-alpha.17 — 2027-01-01

Pengaturan template pesan WhatsApp, atas permintaan user:
kalimat forward tombol Kirim WA sekarang bisa diedit sendiri,
tidak lagi terkunci di kode.

- **Editor di halaman Sites:** collapsible **Template pesan
  WhatsApp** persis di bawah **Tambah / Import situs** (di atas
  toolbar Filter), default tertutup seperti form tambah/import.
  Editor per jenis kejadian — situs down, normal, pulih, SSL
  kritis, belum dicek, nonaktif, agregat down/pulih/SSL (≥4
  sejenis) — masing-masing dengan pratinjau data contoh yang
  berubah langsung, badge Bawaan/Custom tersimpan/Diubah, hitung
  karakter, **Reset jenis ini**, lalu **Simpan template** dan
  **Reset semua ke bawaan** (dialog konfirmasi custom). Chip
  placeholder bisa di-tap buat menyisipkan ke kolom aktif:
  `{domain}`, `{http}` (mis. `HTTP 500`; down tanpa HTTP:
  `timeout`/`tidak terjangkau`), `{waktu}` (mis. `14.05 WIB`),
  `{ssl_hari}`, `{jumlah}`, `{daftar}` (maks 3 domain +
  `, +n lainnya`). Placeholder tidak dikenal dibiarkan apa
  adanya di pesan dan ditandai kuning + diperingatkan di
  pratinjau, bukan diam-diam hilang.
- **Validasi + bawaan persis:** satu baris, maks 300 karakter,
  tanpa URL berskema dan tanpa token/secret — aturan yang sama
  di editor dan server (`validateWaTemplate` di `public/wa.js`),
  satu jenis tidak valid menolak seluruh simpan dengan pesan per
  jenis. Kolom kosong / sama persis bawaan / reset tidak
  disimpan; pembentuk kalimat bawaan alpha.16 yang jalan persis,
  termasuk varian down timeout dan SSL sudah kedaluwarsa.
  Hasil render custom dipotong 300 supaya selalu lolos validasi
  service worker + halaman forward.
- **Penyimpanan tanpa function baru:** template custom di Blob
  private `gitlab-board/wa-templates.json` (terpisah dari state
  auth, registry Sites, dan push; fallback KV
  `gb:wa_templates`, file `data/wa-templates.json` di Docker),
  dibaca/ditulis lewat endpoint `/api/sites` yang sudah ada
  (`wa_templates_save` / `wa_templates_reset`, di belakang
  gerbang login yang sama; functions tetap 10). Payload
  `GET /api/sites` membawa `wa_templates` +
  `wa_template_defaults` buat editor dan tombol kartu.
- **Dipakai di semua jalur:** tombol Kirim WA tiap kartu Sites,
  `wa_text` tombol Kirim WA notifikasi push (satuan + agregat,
  lewat `lib/monitor.js`), dan halaman forward `/wa-forward`
  yang menampilkan kalimat hasil render itu — tetap manual,
  tidak ada yang berubah dari perilaku alpha.16. Pemeriksa
  berkala membaca template dengan cache 60 detik per instance
  dan fallback cache terakhir / kalimat bawaan bila penyimpanan
  gagal dibaca; notifikasi tidak pernah gagal gara-gara
  template.
- Tes: harness baru `test/wa-templates.test.js` (bawaan persis
  semua jenis, custom + placeholder, placeholder asing,
  validasi, push custom satuan/agregat, simpan/reset lewat
  handler `/api/sites`, cache + fallback, lokasi editor +
  mobile) dan harness browser mobile 390px + desktop: buka
  editor, edit, pratinjau placeholder asing tertandai, validasi
  URL menonaktifkan simpan, simpan mengubah kalimat tombol
  kartu, reset mengembalikan bawaan, tanpa overflow horizontal.
  `npm test` hijau, `node --check` semua file JS yang diubah.

## v0.9.0-alpha.16 — 2027-01-01

Halaman forward WhatsApp jadi manual penuh, atas permintaan
user persis: "kalo di mobile jangan auto masuk ke whatsapp.
cukup sampe halaman forward aja. nanti gua yg manual klik
tombol besarnya".

- **`/wa-forward` tidak lagi auto-intent saat load:** percobaan
  intent sekali + penanda `tried=1` alpha.15 dicabut. Load
  halaman berhenti di halaman forward di semua platform
  (mobile/desktop/iOS) — tidak ada navigasi ke
  intent/`whatsapp://`/`wa.me` dan tidak ada timer pembuka.
  Halaman menampilkan kalimat alert, tombol besar **Kirim WA**
  (href intent terbukti varian B di Android, deeplink
  `whatsapp://` Firefox Android/iOS dengan timer fallback
  setelah tap, `wa.me` desktop), dan tombol menu share Web
  Share API sebagai cadangan. WhatsApp hanya kebuka kalau
  user sendiri yang tap tombol besarnya; teks halaman
  disesuaikan supaya jujur soal itu.
- Tombol Kirim WA Sites dan tombol notifikasi tidak berubah:
  notifikasi tetap membuka `/wa-forward?text=…`, Sites tetap
  intent alpha.13 dari tap halaman.
- Tes: harness load menjalankan script inline halaman apa
  adanya (Android/iOS/desktop) — nol navigasi, nol timer,
  href tombol besar persis jalur terbukti, share terpasang;
  assert statis penanda/navigasi auto lama hilang, versi
  konsisten. Verifikasi di HP user: tap tombol Kirim WA
  notifikasi harus berhenti di halaman forward, lalu tap
  tombol besarnya yang masuk aplikasi.

## v0.9.0-alpha.15 — 2027-01-01

Perbaikan tombol Kirim WA di notifikasi push: hasil tes user
2027-01-01 setelah alpha.14 — "tes uji di seluruh tombol
berhasil. muncul intent dan bisa ke app langsung. tapi kenapa
di notif nggak ya?" Semua varian `/wa-test` A–F masuk aplikasi
dari halaman, termasuk intent lengkap varian B persis jalur
alpha.13. Yang masih gagal hanya tombol Kirim WA di notifikasi
push, yang membuka intent/skema langsung dari service worker.

- **Kenapa notif beda dari halaman:** tombol halaman
  dinavigasikan browser dari tap user di document, sedangkan
  tombol notifikasi dijalankan service worker yang tidak punya
  document/user gesture halaman, dan Chrome membatasi
  `clients.openWindow` ke skema kustom/intent dari SW —
  hasilnya jatuh ke halaman perantara / tidak masuk aplikasi.
  Format intent + package di HP user sudah terbukti beres dari
  halaman, jadi perbaikannya memindahkan konteksnya, bukan
  format baru.
- **Alur baru notif → halaman forward → aplikasi:** klik tombol
  Kirim WA notifikasi membuka halaman internal board
  `/wa-forward?text=<ter-encode>` (teks divalidasi ulang di SW:
  satu baris, maks 300, tanpa skema URL; tidak valid jatuh ke
  `/summary`). Halaman itu terautentikasi seperti halaman lain
  (sesi habis diarahkan login lalu kembali ke halaman forward
  lewat parameter `next` yang divalidasi hanya path internal),
  menampilkan kalimat yang akan dikirim, segera mencoba intent
  lengkap varian B sekali saat load di Android (penanda
  `tried=1` supaya Back/reload tidak memantul), dan menampilkan
  tombol besar **Kirim WA** (href intent persis varian B di
  Android, deeplink `whatsapp://` Firefox Android/iOS dengan
  timer fallback, `wa.me` desktop) + tombol menu share Web
  Share API sebagai cadangan bila auto-intent diblokir tanpa
  gesture. Klik badan notifikasi dan aksi lain tidak berubah;
  tombol Kirim WA Sites tetap intent alpha.13 yang terbukti.
- **`public/wa.js`:** `validWaText` + `waForwardUrl` bersama
  (aturan sama persis duplikatnya di `public/sw.js`, yang tidak
  lagi membangun intent/skema/`wa.me` sama sekali). Route
  `/wa-forward` di `server.js` + `vercel.json`, functions tetap
  ≤12, nol dependency.
- Tes: SW action `wa` membuka `/wa-forward?text=…` persis di
  semua UA (Android/iOS/desktop), teks rusak/berskema fallback
  `/summary`, halaman forward render teks + href intent benar +
  auto sekali + share + mobile tanpa overflow + reduced-motion,
  auth gate + login `next`, versi konsisten. Verifikasi live
  di HP user masih perlu: tap tombol Kirim WA di notifikasi
  tes — halaman forward harus membuka aplikasi (auto) atau
  tombol besarnya yang masuk aplikasi.

## v0.9.0-alpha.14 — 2027-01-01

Diagnosis deeplink WhatsApp Android: laporan user setelah
alpha.13, tap Kirim WA "belum bisa masuk aplikasi" — intent
lengkap tanpa timer tetap masuk halaman `api.whatsapp.com`,
bukan aplikasi. Rilis ini tahap cek, bukan tebakan perbaikan
kelima: tombol Kirim WA utama **tidak diubah** sampai ada
bukti dari HP user varian mana yang benar-benar masuk
aplikasi.

- **Bacaan gejalanya:** format intent alpha.12/13 sudah sesuai
  dokumentasi Chrome for Developers (Android Intents with
  Chrome: `intent://…#Intent;scheme=…;package=…;
  S.browser_fallback_url=<ter-encode>;end`, hanya activity
  `BROWSABLE` yang bisa dibuka dari browser, fallback dibuka
  saat intent tidak ter-resolve / aplikasi tidak ter-launch),
  dan `whatsapp://send?text=…` adalah skema deeplink WhatsApp
  yang dikenal. Tanpa timer JS (alpha.13), yang membuka
  halaman perantara tinggal `browser_fallback_url` Chrome
  sendiri — artinya intent `package=com.whatsapp` tidak
  ter-resolve / tidak ter-launch di perangkat user. Sebab
  persisnya belum diketahui dan tidak dikarang: kandidat
  terurutnya (1) WhatsApp di HP itu bukan package
  `com.whatsapp` (Business `com.whatsapp.w4b` / clone),
  (2) penanganan intent dari PWA standalone berbeda dari tab
  Chrome biasa, (3) penangan skema `whatsapp` lain yang
  merebut resolusi, (4) fallback terpicu walau aplikasi ada
  (launch gagal di sisi Chrome/Android).
- **Halaman diagnostik terautentikasi `/wa-test`** (di
  belakang login TOTP seperti `/summary`, link dari
  `/summary`): enam tombol uji berlabel jelas dengan teks
  contoh yang sama — **A** Web Share API
  `navigator.share({text})` (share sheet Android, user
  memilih WhatsApp; jalur yang tidak bergantung resolusi
  intent/skema), **B** intent lengkap `com.whatsapp` (jalur
  alpha.13), **C** intent lengkap tanpa package (chooser
  penangan skema `whatsapp`), **D** intent
  `com.whatsapp.w4b` (Business), **E**
  `whatsapp://send?text=` polos, **F** `https://wa.me/?text=`
  (perantara, pembanding terbukti). Href B–F dari builder
  bersama `GbWa.waTestVariants` di `public/wa.js`,
  dinavigasikan browser sendiri dari tap user tanpa
  `preventDefault`/timer, persis tombol utama. Halaman
  menampilkan info perangkat yang terbaca: mode PWA
  standalone vs browser, platform, `navigator.share`
  tersedia atau tidak, user agent — hanya tampil di halaman,
  tidak dikirim ke server. Instruksi di halaman: tap
  satu-satu, kabari huruf mana yang masuk aplikasi.
- **`public/wa.js`:** `waIntentUrl(text, {package})` — default
  tetap `com.whatsapp` persis alpha.13, `package: null` tanpa
  package, package lain ter-validasi pola nama package
  Android (tidak bisa menyuntik fragment Intent); builder
  `waTestVariants` + `waDeviceInfo` buat halaman diagnostik.
  Perilaku tombol Kirim WA Sites + push notification tidak
  berubah.
- Tes: varian A–F persis (teks sama ter-decode balik, fragment
  C lima bagian tanpa package, D `com.whatsapp.w4b`, package
  jahat jatuh ke default), `waDeviceInfo`, halaman `/wa-test`
  (label A–F, `navigator.share({text})`, info perangkat,
  mobile tanpa overflow), auth gate (route di `server.js` +
  `vercel.json`, tidak di `PUBLIC_ASSETS`, tidak dikecualikan
  matcher middleware), link dari Summary, versi konsisten.
  Rekomendasi sementara: Web Share API (A) jalur paling andal
  masuk aplikasi lewat share sheet — tapi keputusan jalur
  utama menunggu hasil tes user di HP asli.

## v0.9.0-alpha.13 — 2027-01-01

Perbaikan deeplink WhatsApp Android percobaan keempat: laporan
user setelah alpha.12, tap Kirim WA "masuk kek halaman api
whatsapp, bukan ke app langsung" — yang terbuka halaman
perantara `wa.me`/`api.whatsapp.com`, bukan aplikasi.

- **Dugaan penyebab:** timer fallback JS 1,5 detik yang di
  alpha.12 tetap dipasang di jalur intent itu redundan (intent
  sudah punya `browser_fallback_url` bawaan Chrome) dan
  balapan — timer menavigasi ke `wa.me` sebelum intent selesai
  membuka aplikasi, jadi yang terlihat halaman perantara.
- **Halaman Sites:** intent URI lengkap alpha.12 **tetap**
  sebagai href anchor tanpa `preventDefault`, tapi timer
  fallback JS **dihapus dari jalur intent Android**
  Chrome/PWA: handler klik return sebelum `armWaFallback`
  (guard Android non-Firefox), dan `armWaFallback` sendiri no-op
  tanpa timer/listener di jalur intent. Chrome menangani
  intent + `browser_fallback_url`-nya sendiri tanpa balapan
  navigasi. Firefox Android + iOS/mobile lain tetap
  `whatsapp://send?text=…` + timer fallback 1,5 detik +
  visibilitychange/pagehide; desktop tetap `wa.me/?text=…`
  tab baru; push notification service worker tetap intent
  Android tanpa timer (sudah begitu sejak alpha.12).
  Konsekuensi package terkunci `com.whatsapp` tetap: WhatsApp
  Business tidak ikut kebuka dari jalur Android, jatuh ke
  fallback `wa.me` Chrome.
- **Encoding intent dicek:** `encodeURIComponent` meng-encode
  `;`/`#`/`=`/`&`/`?` di teks maupun fallback, fragment
  `#Intent;…;end` selalu persis enam bagian dan teks +
  `browser_fallback_url` ter-decode balik utuh — encoding
  bukan penyebabnya, kalimat contoh tidak perlu disederhanakan.
- Tes: klik/arm jalur intent Android tidak memasang timer/
  listener dan tidak menavigasi `wa.me` walau waktu berjalan
  jauh, href intent persis + fragment utuh untuk teks berisi
  `;#=&?`, `openWa` Android intent tanpa timer (penolakan
  sinkron tetap fallback seketika), Firefox/iOS tetap
  `whatsapp://` + timer, desktop `wa.me`, handler klik guard
  Android non-Firefox sebelum `armWaFallback` tanpa
  `preventDefault`/`openWa`, SW tidak regresi. Verifikasi
  penentu tetap tes user di HP Android asli; bila masih masuk
  halaman perantara, pertanyaan penentunya: WhatsApp terinstall
  itu WhatsApp utama atau Business (package terkunci
  `com.whatsapp` bisa jadi sebab fallback).

## v0.9.0-alpha.12 — 2027-01-01

Perbaikan deeplink WhatsApp Android percobaan ketiga: laporan
user setelah alpha.11 (screenshot HP), tap Kirim WA membuka tab
browser blank ber-URL `whatsapp://send?text=…`, aplikasi tidak
kebuka, fallback timer ikut mati.

- **Diagnosis dua kegagalan sebelumnya:** alpha.10 intent
  berskema `whatsapp` tanpa `action`/`category`/`package` +
  klik diintersep `preventDefault()` lalu dinavigasikan ulang
  lewat JS (intent setengah + user activation putus); alpha.11
  href anchor `whatsapp://send?text=…` polos tanpa intersep
  (Chrome/PWA Android malah menavigasikannya jadi tab blank,
  bukan menyerahkannya ke aplikasi).
- **Halaman Sites:** Android Chrome/PWA kini href anchor
  **intent URI lengkap** yang dinavigasikan browser sendiri
  dari tap user, tetap tanpa `preventDefault`:
  `intent://send?text=<ter-encode>#Intent;scheme=whatsapp;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;package=com.whatsapp;S.browser_fallback_url=<wa.me ter-encode>;end`.
  Bila WhatsApp tidak terinstall, Chrome sendiri membuka
  fallback `wa.me`-nya. **Konsekuensi package terkunci
  `com.whatsapp`: WhatsApp Business tidak ikut kebuka dari
  jalur Android ini** — HP yang hanya punya Business jatuh ke
  `wa.me`. Firefox Android (tidak menangani `intent://`
  seandal Chrome) + iOS/mobile lain tetap
  `whatsapp://send?text=…` + fallback `wa.me` via timer 1,5
  detik + visibilitychange/pagehide, yang juga tetap dipasang
  di jalur intent sebagai jaring pengaman terakhir bila intent
  diam saja. Desktop tetap `wa.me/?text=…` tab baru; kalimat +
  encoding tidak berubah.
- **Push notification:** tombol Kirim WA di service worker kini
  `clients.openWindow` intent lengkap yang sama bila UA
  Android, fallback `wa.me` bila ditolak/null; HP lain tetap
  `whatsapp://`, desktop `wa.me`. Batas jujur SW sama (tidak
  ada timer/visibility, tidak tahu WhatsApp terinstall).
- Tes: href per platform persis (Android Chrome intent lengkap
  termasuk `browser_fallback_url` ter-encode, Firefox Android/
  iOS `whatsapp://`, desktop `wa.me`), `openWa` Android intent
  + timer fallback + batal saat hidden, `armWaFallback` tidak
  menavigasi sendiri, handler klik Sites tanpa
  `preventDefault`/`openWa`, SW Android intent + fallback
  ditolak/null + non-Android `whatsapp://` + desktop `wa.me`,
  tidak ada URL aktif `api.whatsapp.com` di aset publik,
  harness mobile 390 tanpa overflow. Verifikasi penentu tetap
  tes user di HP Android asli.

## v0.9.0-alpha.11 — 2027-01-01

Perbaikan deeplink WhatsApp Android: laporan user setelah
alpha.10, di HP Android tombol Kirim WA "gak kebuka ke appnya".

- **Diagnosis alpha.10:** jalur Android memakai intent berskema
  `whatsapp` tanpa `action`/`category`/`package`, dan kliknya
  diintersep `preventDefault()` lalu dinavigasikan ulang lewat
  JS. Kombinasi itu rapuh di Chrome/PWA Android — intent tanpa
  action `VIEW` + category `BROWSABLE` tidak selalu cocok
  dengan intent-filter WhatsApp, dan navigasi intent dari
  script (bukan anchor yang benar-benar ditap) bisa kehilangan
  user activation sehingga browser menolak/mendiamkannya.
- **Halaman Sites:** jalur intent dibuang total (bukan
  ditambal). Semua mobile — Android termasuk PWA/Chrome dan
  Firefox, iOS, mobile lain — kini href anchor langsung
  `whatsapp://send?text=…` ter-encode yang dinavigasikan
  browser sendiri dari tap user; handler klik **tidak**
  `preventDefault` dan tidak navigasi ulang, hanya memasang
  fallback `wa.me` via timer 1,5 detik + visibilitychange/
  pagehide (`GbWa.armWaFallback`, satu arm aktif) yang batal
  permanen begitu aplikasi kebuka dan hanya jalan bila halaman
  tetap terlihat. Tanpa mengunci package tertentu, jadi
  WhatsApp Business penangan skema `whatsapp` ikut bisa kebuka
  (mengunci package WhatsApp biasa akan menutup jalan
  Business). Desktop tetap `wa.me/?text=…` tab baru; kalimat +
  encoding tidak berubah. `openWa` programatik disamakan:
  Android = `whatsapp://` + timer fallback seperti iOS.
- **Push notification:** tidak berubah — tombol Kirim WA di
  service worker sudah `whatsapp://send?text=…` sejak alpha.10
  (bukan intent yang gagal) dengan fallback `wa.me` bila
  `clients.openWindow` menolak/null; batas jujur SW sama.
- Tes: href Android/Firefox/iOS persis `whatsapp://send?text=`
  ter-encode dan `waIntentUrl` sudah tidak ada, `openWa`
  Android deeplink + fallback timer + batal saat hidden,
  `armWaFallback` tidak menavigasi sendiri + fallback hanya
  bila aplikasi tidak kebuka + tap beruntun satu timer,
  handler klik Sites tanpa `preventDefault`/`openWa`, tidak ada
  skema intent / URL aktif `api.whatsapp.com` di aset publik.
  Verifikasi penentu tetap tes user di HP Android asli.

## v0.9.0-alpha.10 — 2027-01-01

Tombol Kirim WA langsung deeplink ke aplikasi WhatsApp di HP,
tanpa halaman perantara `api.whatsapp.com`.

- **Halaman Sites:** tombol **Kirim WA** tiap kartu kini membuka
  aplikasi WhatsApp langsung di perangkat mobile — Android lewat
  intent berskema `whatsapp` (`intent://send?text=…#Intent;
  scheme=whatsapp;S.browser_fallback_url=<wa.me>;end`, tanpa
  package jadi WhatsApp Business penangan skema ikut bisa kebuka;
  bila aplikasi tidak ada, browser sendiri yang membuka fallback
  `wa.me`, bukan halaman error skema), iOS/mobile lain (dan
  Firefox Android, yang tidak menangani `intent://` seandal
  Chrome) lewat `whatsapp://send?text=…` + fallback `wa.me`
  setelah jeda 1,5 detik bila halaman tetap terlihat. Fallback
  dibatalkan permanen begitu halaman hidden/pagehide (aplikasi
  kebuka), termasuk bila user balik sebelum timer habis, dan
  timer yang terlambat jauh akibat throttle background tidak
  membuka `wa.me` kedua kalinya. Deteksi platform dari UA + UA
  Client Hints + `maxTouchPoints` (iPadOS ber-UA Macintosh);
  tidak dikenal = desktop. Di desktop tetap `wa.me/?text=…` di
  tab baru (WhatsApp Web/desktop). Kalimat alert + encoding
  tidak berubah.
- **Push notification:** tombol **Kirim WA** di HP kini mencoba
  deeplink `whatsapp://send?text=…` langsung dari service
  worker; bila `clients.openWindow` menolak skema kustom itu
  (promise reject) atau mengembalikan null, fallback ke
  `wa.me/?text=…`. Di desktop langsung `wa.me`. Batas jujur:
  service worker tidak punya document (tidak ada pola
  visibilitychange/timer) dan tidak bisa tahu WhatsApp
  terinstall atau tidak — bila browser menerima skema tapi
  aplikasinya tidak ada, perilaku akhir di tangan
  Android/browser. Validasi teks SW (satu baris, maks 300
  karakter, tanpa URL berskema) tetap sama; payload tetap hanya
  membawa `wa_text`, bukan URL.
- Tes: deteksi platform (Android/Firefox Android/iPhone/iPadOS
  sentuh/Mac/desktop/Client Hints), URL deeplink + intent
  ter-encode dengan fallback `wa.me` persis di dalamnya, href per
  platform, `openWa` mock (desktop `wa.me`, Android intent tanpa
  timer, iOS fallback saat app tidak kebuka, tidak fallback saat
  hidden/pagehide/timer terlambat, penolakan sinkron langsung
  fallback tanpa dobel), halaman Sites memakai `waShareUrl` +
  intersep klik mobile dan tidak ada URL aktif
  `api.whatsapp.com` di aset publik, SW deeplink di HP +
  fallback saat ditolak/null + desktop `wa.me` langsung.

## v0.9.0-alpha.9 — 2027-01-01

Tombol forward alert ke WhatsApp di tiap site + di push notification.

- **Halaman Sites:** tiap kartu situs — termasuk yang nonaktif —
  punya tombol **Kirim WA** (ikon digambar SVG sendiri, target
  sentuh 38px) yang membuka share WhatsApp (`wa.me/?text=…`)
  dengan kalimat alert **singkat satu kalimat** terisi otomatis
  dari status terakhir: down "⚠️ <domain> down (HTTP 500), dicek
  00.09 WIB. Tolong dicek ya." (timeout/tidak terjangkau bila tanpa
  HTTP), normal "✅ <domain> normal (HTTP 200), dicek 00.09 WIB.",
  SSL kritis <7 hari didahulukan dari kalimat normal "⚠️ SSL
  <domain> tinggal <n> hari, tolong diperpanjang ya.", belum dicek
  "Info: <domain> belum ada hasil cek terakhir.", nonaktif "Info:
  <domain> nonaktif di monitoring, tidak dicek.". User tinggal
  memilih penerima/grup di WhatsApp lalu menekan kirim — forward
  manual, **bukan kirim otomatis**. Isi kalimat hanya domain +
  status + jam cek WIB, tanpa token/data sensitif.
- **Push notification:** notifikasi situs down/pulih/SSL kini
  membawa tombol **Kirim WA** + **Lihat Sites** (menggantikan
  Summary untuk kejadian situs; pipeline tetap **Lihat Pipeline**
  + **Summary**). Ringkasan agregat situs membawa Kirim WA dengan
  kalimat ringkas (maks 3 domain + "+n lainnya"). Notifikasi tes
  membawa contoh tombol Kirim WA dengan teks contoh yang jujur.
  Payload hanya membawa teks kalimat (`wa_text`), bukan URL
  eksternal: service worker memvalidasi teksnya (satu baris, maks
  300 karakter, tanpa URL berskema) lalu membangun URL `wa.me`
  sendiri; klik tombol membuka share WhatsApp di jendela baru,
  klik badan tetap perilaku lama.
- **Pembentuk kalimat bersama** `public/wa.js` dipakai halaman
  Sites dan pemeriksa berkala (`lib/monitor.js`) supaya nada +
  isinya konsisten; didaftarkan sebagai aset statis publik
  (Docker, middleware Vercel, precache service worker) tanpa
  dependency dan tanpa function Vercel baru (tetap ≤12 Hobby).
- Tes: kalimat per status (down HTTP/timeout/tidak terjangkau,
  normal, pulih, SSL kritis/kedaluwarsa, belum dicek, nonaktif),
  encoding URL wa.me, kalimat agregat, payload actions + wa_text
  (pipeline tanpa WA), SW tombol WA (klik, teks rusak/URL mentah
  dibuang, maxActions 1 menyisakan Kirim WA), dan cron meneruskan
  wa_text ke payload. Harness browser mock Sites desktop + mobile
  390: tombol ada di tiap kartu, href wa.me ter-encode benar,
  tanpa overflow; screenshot Sites diperbarui.

## v0.9.0-alpha.8 — 2026-12-31

View mode 3D kota project di Board, dengan tekstur menara prosedural.

- **Toggle Grid | Tabel | 3D** di toolbar Board, tersimpan di
  `localStorage` (`gb-view`); filter grup/status yang sama bekerja di
  ketiganya. View 3D menggambar kota isometrik SVG murni — tanpa
  library 3D, tanpa aset eksternal, tanpa dependency, dan tanpa
  function Vercel baru (tetap dalam batas 12 Hobby): tiap project
  jadi menara, grup jadi distrik berlabel, legenda status + skala
  tinggi, label menara anti-tabrakan otomatis.
- **Tekstur/material menara prosedural** mengikuti prinsip material
  apple_design (highlight tepi atas + diagonal kaca = cahaya
  menyentuh material, shading tiga sisi konsisten satu sumber
  cahaya, legenda translusen `backdrop-filter` blur, label + panel
  detail solid kontras biar tetap terbaca di atas kota yang ramai,
  `prefers-reduced-transparency` membuat legenda solid): fasad
  berjendela per lantai dengan sebagian menyala hangat —
  deterministik dari path project (tidak berubah antar-render),
  kepadatan nyala mengikuti aktivitas. Sukses = kaca hijau terang;
  gagal = fasad merah kusam + jendela gelap + retak + asap halus;
  running = biru + garis cahaya bergerak naik; pending = amber;
  canceled/skipped = slate kusam; belum ada pipeline = fondasi beton
  bergaris konstruksi + hatch + crane kecil (maks 2 per distrik).
  Atap: parapet + tepi highlight, antena + lampu merah berkedip
  untuk menara tertinggi, unit AC untuk menara tinggi, helipad untuk
  project besar (≥80 pipeline/30 hari). Tanah distrik bertekstur
  jalan grid + garis tengah + trotoar, pohon di petak kosong,
  bayangan tanah lembut per menara, langit gradien + awan + matahari
  mengikuti tema board. Jendela digabung jadi dua `<path>` per menara
  (menyala + gelap) biar render 16–30 menara tetap ringan.
- **Tinggi menara = aktivitas pipeline 30 hari asli** per project
  dari GitLab API (semua branch, `updated_after` 30 hari, skala akar)
  lewat `/api/board?activity=1` yang numpang endpoint board. Satu
  request per project memakai header `x-total`; fallback tanpa header
  itu menghitung halaman dengan cap yang dinyatakan: **3 halaman ×
  100** pipeline per project, project yang kena cap ditandai `≥` di
  UI. Cache aktivitas **1 jam** (server + CDN `s-maxage=3600`),
  keterangan "data aktivitas diperbarui HH.MM · cache 1 jam" tampil
  di bawah kota. Gagal ambil aktivitas = tinggi menara seragam +
  keterangan jujur di kota (warna status tetap asli); satu project
  gagal tidak menggagalkan kota (tingginya saja yang seragam).
- **Interaksi:** tap/klik menara membuka panel detail (status,
  branch, pipeline, job, aktivitas 30 hari, commit terakhir, tombol
  Buka pipeline/project asli) + cincin penanda terpilih; default
  terpilih project gagal pertama. Keyboard: Tab ke menara, Enter/
  Spasi memilih, panah kiri/kanan pindah menara, fokus dipertahankan
  saat auto-refresh. Mobile: kota geser horizontal di dalam kartu,
  panel di bawah, tanpa overflow halaman.
  `prefers-reduced-motion` mematikan garis cahaya running, asap, dan
  kedip beacon (status tetap terbaca dari warna + label).
- **Mock** diperluas jadi 15 project (termasuk 2 belum ada pipeline)
  + aktivitas contoh per project, screenshot kota 3D masuk README.
  Harness browser mock (desktop 1440 + mobile 390): klik menara,
  filter status/grup, keyboard, reduced-motion, dan fallback
  aktivitas gagal terverifikasi; `npm test` 21 test lulus (4 baru
  soal payload aktivitas + cap + cache 1 jam).

## v0.9.0-alpha.7 — 2026-12-31

Tombol aksi kontekstual di push notification.

- **Payload push membawa maks 2 tombol per kejadian**
  (`actions: [{action, title, url}]` dari `lib/monitor.js`,
  diteruskan handler cron + tes): situs down/pulih/SSL →
  **Lihat Sites** (`/sites`) + **Summary** (`/summary`);
  pipeline gagal → **Lihat Pipeline** (`/`) + **Summary**;
  ringkasan agregat (≥4 sejenis) → **Summary** + halaman
  konteksnya (Sites untuk situs/SSL, board untuk pipeline);
  notifikasi tes → **Summary** + **Lihat Sites** sebagai tombol
  contoh (isinya bilang begitu, sekalian buat verifikasi tombol
  jalan dari tombol Tes notifikasi).
- **Service worker** (`public/sw.js`, cache ikut versi):
  `showNotification` dengan tombol dari payload setelah validasi
  bentuk (id/judul wajar, unik, maks 2) dan URL hanya path
  internal board (`/`, `/sites`, `/summary`, `/report`) — tombol
  rusak/eksternal dibuang diam-diam. `notificationclick`
  menangani `event.action`: klik tombol membuka/fokus URL aksi
  itu (tab board yang terbuka di-navigate + fokus), klik badan
  tetap perilaku lama, aksi tak dikenal jatuh ke URL badan.
- **Kompatibilitas:** jumlah tombol dipotong sesuai
  `Notification.maxActions` perangkat; tanpa dukungan actions
  (maxActions 0/tidak ada) notifikasi tampil biasa tanpa tombol,
  dan bila `showNotification` menolak options.actions, diulang
  tanpa tombol daripada tidak tampil sama sekali. Di lockscreen
  Android tombol kadang baru muncul setelah notifikasi
  di-expand.
- **Harness `npm test`** bertambah: actions payload tiap jenis
  kejadian (tunggal, agregat, tes) dan service worker di-load
  di `vm` — klik per tombol membuka URL benar, klik badan tetap
  benar, payload actions rusak/eksternal/duplikat diabaikan
  aman, maxActions 0/1/tidak ada, dan retry tanpa tombol.
  Total 17 test lulus. Tidak ada function Vercel baru (tetap
  dalam batas 12 Hobby).

## v0.9.0-alpha.6 — 2026-12-31

Push notification PWA + perbaikan halaman Summary kosong dari navbar.

- **Bug Summary kosong (akar masalah):** navbar Board/Report/Sites
  adalah SPA — semua klik nav di-`preventDefault` lalu `showPage()`,
  tapi `summary` (baru di alpha.5) tidak dikenal `showPage`:
  ketiga halaman disembunyikan, lalu `$('page-summary')` yang tidak
  ada membuat JS error dan halaman tampil kosong. Sekarang link
  Summary melakukan navigasi beneran ke `/summary`, dan `showPage`
  menolak page yang bukan SPA. HTML tidak di-cache service worker
  (network-first), jadi perbaikan langsung terasa tanpa menunggu
  cache lama kedaluwarsa.
- **Summary tidak lagi terasa kosong saat loading:** kartu Sites dan
  Pipeline dirender progresif begitu datanya datang (dulu menunggu
  keduanya sekaligus — board yang lambat menahan semuanya), skeleton
  shimmer yang jelas, timeout per sumber (Sites 15 detik, Board 30
  detik), dan keadaan error menampilkan pesan + tombol **Coba lagi**
  alih-alih diam.
- **Push notification (Web Push standar, nol dependency):** VAPID
  JWT ES256 (RFC 8292) + enkripsi payload aes128gcm (RFC 8291)
  murni Node crypto di `lib/push.js`. Kunci dari env
  `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`/`VAPID_SUBJECT`; private
  key tidak pernah keluar ke frontend/log, public key hanya untuk
  sesi login (`GET /api/push`).
- **Kartu Notifikasi push di `/summary`:** status izin jelas
  (belum aktif/aktif/diblokir/tidak didukung), tombol
  Aktifkan/Matikan/Tes notifikasi per perangkat. Subscription
  disimpan di Blob private `gitlab-board/push.json` (terpisah dari
  state auth + registry Sites); subscription kedaluwarsa (404/410)
  dihapus otomatis; rotasi subscription browser ditangani service
  worker (`pushsubscriptionchange`).
- **Pemeriksa berkala `GET|POST /api/cron/check`** terproteksi
  `CRON_SECRET` (header `x-cron-secret`/`Authorization: Bearer`,
  constant-time, tanpa secret benar = 401), dipicu cron-job.org
  tiap 5–10 menit. Probe situs aktif (hormati disabled, SSRF guard
  sama, budget ketat, hasil digabung ke cache Sites) + pipeline
  terakhir tiap project, lalu push hanya untuk transisi: situs
  down terkonfirmasi 2x cek berurutan, situs pulih, pipeline gagal
  baru per id (run pertama baseline tanpa banjir), SSL <7 hari
  maks 1x/hari/situs. Flap tidak memicu notifikasi; ≥4 event
  sejenis digabung satu ringkasan. State diff di Blob private
  `gitlab-board/push-state.json`, kunci anti-tumpang-tindih antar
  run.
- **Service worker:** event `push` menampilkan notifikasi
  (judul/isi/tag dari payload terenkripsi), klik notifikasi
  membuka/fokus halaman terkait (`/sites`, `/`, `/summary`; URL
  hanya path lokal). Aturan cache alpha.5 tetap: API dan HTML
  terautentikasi tidak pernah di-cache.
- Alias lama `/api/wp` + `/api/wp/check` kini rewrite ke function
  Sites yang sama (bukan function sendiri) — Vercel Hobby maks 12
  functions/deployment termasuk middleware, dan alpha.6 menambah
  dua function baru. Alias tetap jalan seperti sebelumnya.
- **Harness `npm test`** (`node --test`, tanpa dependency): vektor
  enkripsi RFC 8291 §5 persis, roundtrip dekripsi independen,
  verifikasi JWT VAPID, stub push service 201/404/410, diff
  down-2x/pulih/flap/pipeline/SSL/disabled/agregasi, gerbang
  secret cron.

## v0.9.0-alpha.5 — 2026-12-31

PWA installable: board bisa dipasang ke home screen Android sebagai
aplikasi standalone yang membuka ringkasan status sekali lirik.

- **Halaman `/summary`** (mobile-first, jadi `start_url` PWA):
  banner status keseluruhan, Sites up/total + nama situs yang down
  (+ HTTP code) + SSL kritis <7 hari, pipeline
  sukses/gagal/running + project gagal terakhir, waktu diperbarui,
  tombol Refresh, auto-refresh 60 detik, navigasi Board/Report/Sites.
  Data dari API existing (`/api/sites`, `/api/board`) dengan sesi
  TOTP yang sama — tanpa sesi redirect `/login`, API tetap 401.
  Nav utama board kini Summary/Board/Report/Sites.
- **Manifest + ikon**: `manifest.webmanifest` (name/short_name
  GitLab Board, `display: standalone`, theme `#14181f`, background
  `#f5f6f8`, shortcut Board/Report/Sites) dan ikon 192/512/maskable
  + apple-touch-icon dari logo "G" existing. Link manifest,
  theme-color, dan apple touch icon di semua halaman.
- **Bar install fixed di top bar** (Board/Report/Sites/Summary):
  ajakan install yang jelas terlihat, tombol **Install app**
  memicu prompt native (`beforeinstallprompt`) bila tersedia;
  bila tidak, petunjuk manual Chrome Android (⋮ → Install app /
  Add to Home screen). Bisa ditutup dan diingat (localStorage),
  tidak muncul bila sudah standalone/terinstall, navbar digeser
  (bukan tertutup/overlap) di 320–430px, tap target ≥44px.
- **Service worker aman**: cache hanya aset statis publik (ikon,
  manifest, `pwa.js`, `qr.js`, halaman `/offline`); respons
  `/api/*`, login/setup, dan HTML terautentikasi tidak pernah
  di-cache. Navigasi network-first, offline jatuh ke halaman
  offline yang jujur. Nama cache mengikuti `APP_VERSION`, cache
  lama dibersihkan saat activate. Aset PWA publik dikecualikan
  dari gerbang auth di middleware/server (manifest/ikon diambil
  Chrome tanpa cookie; isinya statis tanpa data) — auth TOTP
  halaman dan API tidak berubah.

## v0.9.0-alpha.4 — 2026-12-31

Project yang pipeline-nya hanya jalan di branch non-utama tidak lagi
tampil kosong, dan daftar project tidak lagi terpotong 100.

- **Akar masalah vines:** project `pentacode/vines` sebenarnya ada di
  board (membership token, tidak archived, urutan aktivitas ke-2 dari
  15 project), tapi default branch-nya `master` sedangkan semua
  pipeline-nya jalan di `staging` (terakhir #191 sukses, nol pipeline
  di master). Board hanya menanyakan pipeline `ref=<default_branch>`,
  jadi kartunya tampil tanpa pipeline/status.
- **Fallback pipeline branch mana pun:** bila branch utama belum punya
  pipeline, board mengambil pipeline terakhir dari branch mana pun,
  menampilkannya apa adanya (status/jobs dari GitLab) dengan label
  `branch <ref>` di kartu dan tabel. Project yang branch utamanya
  sudah punya pipeline tidak berubah perilakunya. Teks kosong menjadi
  "Belum ada pipeline." karena sekarang semua branch sudah dicek.
- **Pagination daftar project penuh:** `listProjects()` dulu hanya
  mengambil halaman pertama `per_page=100` — project membership/grup
  ke-101 dan seterusnya tidak pernah tampil. Sekarang memakai
  `glAll` cap 10 halaman (1000 project) untuk jalur grup maupun
  membership, dedupe per id (urutan aktivitas bisa bergeser
  antarhalaman), archived tetap disembunyikan. Cache 45 detik dan
  pool konkurensi 4 tetap, GitLab kantor tidak dibombardir.

## v0.9.0-alpha.3 — 2026-12-30

- Zip Pantawlink tertanam diperbarui ke **v0.1.2** (baris
  `Contributors:` dikoreksi ke username WordPress.org `isman17`,
  tanpa perubahan fungsional). Route `/api/pantawlink-zip` kini
  menyajikan `pantawlink-0.1.2.zip`.

## v0.9.0-alpha.2 — 2026-12-30

- Zip Pantawlink tertanam diperbarui ke **v0.1.1** (audit guidelines
  WordPress.org + Plugin Check 2.2.0 bersih di WP 7.2; readme Inggris,
  Tested up to 7.2). Route `/api/pantawlink-zip` kini menyajikan
  `pantawlink-0.1.1.zip`.

## v0.9.0-alpha.1 — 2026-12-30

Fase 2 Sites: agent Pantawlink + disabled site + grup manual +
breakdown up per tech stack dan per grup.

- **Plugin WordPress Pantawlink v0.1.0** (repo publik terpisah
  [IsmanID/pantawlink](https://github.com/IsmanID/pantawlink), target
  direktori WordPress.org supaya install tanpa upload file dan
  auto-update lewat wp.org): agent pasif tanpa phone-home, endpoint
  REST read-only `/wp-json/pantawlink/v1/status` bertanda tangan
  HMAC-SHA256 (timestamp + path, anti-replay 5 menit, 401 polos tanpa
  tanda tangan valid). Melaporkan versi WP/PHP, update
  core/plugin/theme, daftar plugin lengkap, jumlah admin, backup
  terakhir (plugin backup umum), dan cron overdue.
- **Pairing agent per situs WP** di kartu Sites: tombol "Pasang
  Pantawlink" membuat kode koneksi per situs — kode asli hanya tampil
  sekali, registry hanya menyimpan hash SHA-256-nya (hash itu
  sekaligus kunci HMAC dua sisi; plugin menyimpan hash yang sama).
  Dialog pairing berisi instruksi install dari direktori WP / zip
  pilot, tombol unduh zip plugin (route terautentikasi
  `/api/pantawlink-zip`), status agent (belum terpasang / menunggu /
  terhubung / stale / terakhir terlihat / versi agent), rotate, dan
  revoke token.
- **Board menarik data agent saat cek situs** (HMAC yang sama, cache
  di registry): kartu menampilkan badge update core/plugin/theme,
  versi PHP + peringatan EOL, versi agent, plugin aktif dari agent,
  backup terakhir, dan cron overdue. Agent gagal dihubungi tidak
  membuat situs DOWN — up/down tetap murni dari probe eksternal,
  agent ditandai stale.
- **Disabled site:** toggle Nonaktifkan/Aktifkan per situs + bulk via
  centang. Situs nonaktif tidak diprobe, keluar dari KPI dan
  breakdown, tampil redup dengan label Nonaktif, ada filter
  Nonaktif. Persisten di registry.
- **Grup manual per situs:** label grup bisa diedit per situs (tombol
  Grup) dan bulk set grup untuk situs terpilih; bisa juga diisi saat
  tambah situs. Tersimpan di registry.
- **Breakdown up dua-duanya** di KPI Sites: total up/total dicek,
  pecahan per tech stack utama dan per grup manual (mis. WordPress
  12/13, Klien A 3/3) — klik pecahan untuk filter, klik lagi untuk
  lepas. Situs nonaktif tidak dihitung.
- Skema registry baru backward-compatible (`disabled`, `group`,
  `agent`); data registry + state auth existing tidak disentuh selain
  field baru itu. Hash kode koneksi tidak pernah ikut ke payload
  frontend.

## v0.8.0-alpha.1 — 2026-12-30

Fix status down semua + halaman WordPress jadi Sites.

- **Akar masalah down semua:** cache probe di blob menunjukkan 17/17
  situs error `Invalid IP address: undefined` tanpa HTTP code —
  probe-nya yang gagal, bukan situsnya. Node ≥20 memanggil callback
  `lookup` dengan `{all:true}` (happy-eyeballs) dan mengharapkan
  array `[{address,family}]`; callback pinning lama membalas format
  tunggal sehingga Node membaca alamat `undefined`. Callback
  diperbaiki untuk kedua format, pinning IP hasil validasi DNS
  (anti DNS-rebinding) tetap dipertahankan, SSRF guard tidak
  dilonggarkan. Sertifikat TLS sekarang ditangkap saat header
  diterima (sebelum socket tertutup) supaya sisa hari SSL tidak
  hilang. Cache hasil probe versi lama ditandai basi
  (`probe_version`) — halaman otomatis probe ulang saat dibuka dan
  hasil lama tidak ditampilkan sebagai Down.
- **Rename WordPress → Sites:** navbar Board | Report | Sites, route
  `/sites` (route lama `/wordpress` redirect 307 ke `/sites`),
  registry existing tetap dipakai apa adanya. Isinya
  monitoring semua situs: up/down dari keterjangkauan homepage
  (deteksi WP/tech stack tidak pernah membuat situs sehat jadi
  down), HTTP code, latency, sisa hari SSL, terakhir dicek, titik
  riwayat 20 cek terakhir. KPI total/up/down/SSL <30 hari, filter
  Semua/Up/Down/WordPress + chip per tech stack terdeteksi,
  pencarian mencakup stack/plugin/server.
- **Tech stack per situs** dari sinyal eksternal yang terbukti:
  header Server/X-Powered-By, meta generator, cookie khas, path
  aset khas (WordPress, WooCommerce, Next.js, Nuxt, Laravel
  +Livewire, Shopify, Drupal, Joomla, Ghost, Hugo/Jekyll/Gatsby/
  Astro, Angular, Express, PHP, Vercel/Netlify/Cloudflare/
  LiteSpeed); sinyal lemah ditandai dugaan (`?`).
- **Plugin WordPress terdeteksi dari luar:** namespace REST
  `/wp-json/` (wc/*, yoast, elementor, contact-form-7, jetpack,
  wordfence, rankmath, dst) + aset `/wp-content/plugins/<slug>/`,
  versi WP bila terekspos. Jujur sebagian — daftar lengkap
  menunggu agent Fase 2.
- Form tambah site + bulk import jadi **collapsible, default
  tertutup**, dibuka lewat tombol "Tambah / Import situs"
  (aria-expanded, animasi grid-rows, hormati prefers-reduced-motion,
  tap target 44px); setelah tambah/import berhasil form tetap
  terbuka. Tombol "Hapus non-WP" diganti centang per kartu +
  "Hapus terpilih" (non-WP sekarang normal di Sites). API baru
  `/api/sites` + `/api/sites/check`, alias `/api/wp` tetap jalan.

## v0.7.0-alpha.3 — 2026-12-30

Popup konfirmasi tidak lagi bawaan browser.

- Dua `confirm()` native (hapus satu situs WordPress dan hapus
  massal situs non-WordPress) diganti dialog konfirmasi custom
  satu komponen dipakai ulang: overlay redup, kartu tengah,
  judul + pesan menyebut objek yang dihapus, tombol Batal dan
  tombol Hapus merah. Animasi masuk/keluar transform+opacity
  halus, Esc/klik backdrop = batal, fokus awal ke Batal untuk
  aksi destruktif, fokus kembali ke tombol pemicu setelah
  dialog tutup, tap target 44px, hormati prefers-reduced-motion.
- Perilaku pemanggil tidak berubah: batal = tidak ada aksi,
  konfirmasi = aksi jalan persis seperti sebelumnya. Berlaku di
  Board, Report, dan WordPress (satu sumber, sync-pages).
- Fungsi internal `confirm()` di halaman setup (konfirmasi kode
  authenticator, bukan popup) diganti nama jadi `confirmSetup()`
  supaya tidak tertukar. Tidak ada lagi popup native di public/.

## v0.7.0-alpha.2 — 2026-12-30

Fix navbar tumpang tindih setelah menu WordPress ditambah.

- Penyebab: total lebar minimum navbar ±386px di mobile (logo +
  Board/Report/WordPress + indikator + tombol Keluar) sehingga di
  layar ≤386px tombol Keluar kepotong, dan di lebar 681–±770px
  blok brand menyusut (flex) sampai teks versi tertimpa menu Board.
- Navbar sekarang bertingkat: teks "Diperbarui" sembunyi ≤920px,
  versi ≤760px, brand ≤680px, tombol Keluar jadi ikon saja ≤480px,
  logo + padding menu dipadatkan ≤360px. Brand/nav/kanan tidak lagi
  menyusut (flex:none), jadi tidak ada elemen yang saling menimpa di
  lebar mana pun; label menu tetap utuh (Board | Report | WordPress).
- Tap target menu + tombol Keluar naik ke ≥40px di semua lebar.
  Berlaku di Board, Report, dan WordPress (satu sumber, sync-pages).

## v0.7.0-alpha.1 — 2026-12-30

Monitoring WordPress Fase 1: probe eksternal, tanpa agent/plugin di
situs target (agent menyusul di Fase 2 untuk data plugin/update).

- Halaman baru `/wordpress` (navbar Board | Report | WordPress):
  ringkasan total situs / WP terdeteksi / down / SSL <30 hari, kartu
  per situs (badge Up/Down, WordPress + versi bila terekspos,
  WooCommerce, sisa hari SSL berwarna, latency, HTTP code, URL final
  setelah redirect, terakhir dicek, link situs + wp-admin, cek ulang
  per situs, hapus), filter Semua/Up/Down/Bukan WP, pencarian, empty
  state, skeleton, dan banner offline/error seperti halaman lain.
- Registry situs persisten: Blob private terpisah
  `gitlab-board/wp.json` di Vercel (state auth
  `gitlab-board/state.json` tidak disentuh), KV `gb:wp_sites` bila
  ada, atau file `data/wp.json` di Docker. API terautentikasi
  `GET/POST/DELETE /api/wp` dan `POST /api/wp/check` (semua/per id);
  tanpa sesi 401, route setara di `server.js` Docker, middleware
  melindungi halaman + API baru.
- Bulk import: tempel banyak domain sekaligus (satu per baris,
  toleransi `https://` dan path, duplikat dilewati) — probe langsung
  menandai mana WordPress mana bukan, situs non-WP berlabel
  "bukan WP" dengan tombol hapus massal non-WP. Jalan pintas untuk
  ±61 domain monitoring tanpa ngelist satu-satu.
- Probe eksternal per situs (`lib/wp.js`, tanpa dependency): budget
  8 detik, pool konkurensi 6, cap body 512 KB, redirect diikuti
  manual maks 5 hop. Deteksi WordPress via `/wp-json/` (fallback
  `?rest_route=/` untuk permalink polos) dan/atau meta generator,
  versi dari generator, WooCommerce dari namespace `wc/*`, sisa
  hari SSL dari sertifikat TLS (peringatan <30 hari, bahaya <7
  hari; sertifikat tidak valid tetap terbaca + ditandai). Hasil +
  waktu cek disimpan sebagai cache: halaman membuka cache, cek
  ulang otomatis bila cache >10 menit, tombol refresh manual per
  situs + semua.
- SSRF guard: hanya http/https ke host publik — localhost, IP
  privat/link-local/reserved, dan hostname intranet ditolak; DNS
  di-resolve dan divalidasi dulu lalu koneksi di-pin ke IP hasil
  validasi (anti DNS rebinding), redirect divalidasi ulang tiap hop.

## v0.6.0-alpha.2 — 2026-12-30

Paste kode authenticator di layar login + konfirmasi setup.

- `public/login.html` + `public/setup.html`: paste di mana pun di
  halaman menangkap teks clipboard, mengambil digitnya saja
  (toleransi spasi/strip di tengah, mis. "123 456"), mengisi titik
  digit, dan submit otomatis bila lengkap 6 digit — kode hasil copy
  dari aplikasi authenticator di HP langsung masuk tanpa ketik pad.
- Input OTP transparan di atas titik digit dengan
  `autocomplete="one-time-code"` + `inputmode="numeric"`: keyboard
  HP/OS menawarkan saran kode dan long-press paste bekerja di area
  titik. Pad angka dan keyboard fisik tetap berfungsi penuh.
- Logika auth/rate limit/sesi tidak berubah: paste kode salah tetap
  shake dan tercatat rate limit seperti ketik manual.

## v0.6.0-alpha.1 — 2026-12-29

Penyimpanan state auth di Vercel Blob PRIVATE (alternatif KV, tanpa
langkah dashboard membuat KV store).

- `lib/blob.js`: klien Vercel Blob REST via fetch bawaan, tanpa
  dependency, mengikuti protokol SDK resmi. State satu blob private
  `gitlab-board/state.json` {totp_secret, setup_closed, pending, rate};
  tulis `x-vercel-blob-access: private` + cacheControlMaxAge 0, baca
  `?cache=0` bypass CDN. Kredensial OIDC (`BLOB_STORE_ID` + token
  request/env) atau `BLOB_READ_WRITE_TOKEN`. Secret tidak pernah
  disimpan di blob public.
- Resolusi secret: env `TOTP_SECRET` → KV → Blob → file Docker.
  Pairing berhasil menulis secret + `setup_closed` ke Blob: setup
  auto-close permanen meskipun `ALLOW_SETUP` masih `1`, tanpa copy
  env/redeploy. Pending secret setup di state Blob (expiry 10 menit).
  Middleware Edge membaca state Blob (cache secret 30 detik, null
  tidak di-cache).
- Rate limit via state Blob best-effort (read-modify-write, tidak
  atomik seperti KV) + in-memory.
- Reset: hapus blob `gitlab-board/state.json`, nyalakan
  `ALLOW_SETUP=1`, pairing ulang.

## v0.5.0-alpha.1 — 2026-12-29

Setup authenticator auto-close: sekali pairing, selesai selamanya.

- `lib/kv.js`: klien Upstash Redis REST (Vercel KV) via fetch bawaan,
  tanpa dependency. Env `KV_REST_API_URL`/`KV_REST_API_TOKEN` atau
  `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN`.
- Resolusi secret TOTP berurutan: env `TOTP_SECRET` → KV
  `gb:totp_secret` → file `data/totp.json` (Docker). Setup hanya
  terbuka bila belum ada secret di mana pun dan (`ALLOW_SETUP=1` atau
  Docker lokal) dan `gb:setup_closed` belum terpasang.
- Pairing berhasil menulis secret ke KV + `gb:setup_closed=1`:
  setup tertutup permanen meskipun `ALLOW_SETUP` masih `1`
  (efektif 0), tanpa copy secret ke env dan tanpa redeploy susulan.
  Secret pending setup juga disimpan di KV (expiry 10 menit) supaya
  confirm hanya menerima secret buatan server. Middleware Edge
  membaca secret dari KV dengan cache 30 detik.
- Rate limit percobaan kode persisten via KV (counter per IP,
  jendela 5 menit, kunci setelah 5 gagal), fallback in-memory.
- Fallback lama tetap jalan: Vercel tanpa KV memakai instruksi env
  `TOTP_SECRET`; Docker menyimpan ke volume seperti sebelumnya.
- Reset: hapus key `gb:totp_secret` + `gb:setup_closed` di KV,
  nyalakan `ALLOW_SETUP=1`, pairing ulang.

## v0.4.0-alpha.1 — 2026-12-29

Target deploy kedua: Vercel, plus autentikasi TOTP.

- Refactor satu codebase dua target: logika inti ke `lib/core.js`,
  handler API bersama ke `lib/handlers.js`, frontend tertanam
  diekstrak ke `public/index.html` + `public/report.html`.
  `server.js` (Docker) sekarang ramping: statis + API + gerbang auth.
- Vercel Functions `api/board.js`, `api/report.js`, `api/login.js`,
  `api/logout.js`, `api/setup.js` + `middleware.js` (Edge) +
  `vercel.json` (region sin1, maxDuration 60, rewrite /report,
  /login, /setup). Response API membawa
  `Cache-Control: s-maxage=45, stale-while-revalidate=120`.
- Login TOTP (RFC 6238, SHA-1, 30 detik, window ±1) dengan pad angka
  di `public/login.html`: titik digit, shake saat salah, keyboard
  fisik, bar sisa jendela kode. Sesi cookie httpOnly HMAC 7 hari,
  tombol Keluar di navbar, API 401 tanpa sesi valid.
- Setup awal di `public/setup.html`: generate secret, QR otpauth
  di-generate lokal di browser (`public/qr.js`, encoder QR byte-mode
  ECC-M tertanam, tanpa CDN/API pihak ketiga), kunci manual,
  konfirmasi kode pertama. Di Vercel secret final disimpan user ke
  env `TOTP_SECRET` lalu redeploy (filesystem ephemeral); di Docker
  tersimpan ke volume `data/totp.json`. Setup hanya aktif saat
  `ALLOW_SETUP=1` atau Docker lokal tanpa secret; selain itu
  fail-closed 503, tidak pernah terbuka tanpa auth.
- Rate limit percobaan kode: delay progresif + kunci 5 menit setelah
  5 gagal per IP (in-memory per instance di serverless).
- Dockerfile menyalin `lib/` + `public/`; compose menambah volume
  data untuk secret setup. Port host tetap 14080.

## v0.3.0-alpha.2 — 2026-12-29

Perbaikan dari temuan live v0.3.0-alpha.1:

- Bar "Siapa paling aktif commit" tidak ter-render: class track bar
  (`.bar`) tabrakan dengan class navbar `.bar` sehingga track jadi
  flex 1280px dan fill-nya lebar 0. Track diganti nama jadi `.cbar`.
- Skeleton kartu nyangkut di bawah grid setelah data datang: container
  skeleton dipakai ulang render grid tanpa membersihkan kartu
  skeleton-nya. Sekarang selalu dibersihkan; ditambah watchdog 12 detik
  (skeleton diganti error state + tombol coba lagi), timeout fetch
  15 detik, dan antrean refresh supaya pindah halaman saat fetch
  berjalan tidak meninggalkan halaman kosong.
- Segmented Hari/Minggu/Bulan tampak putih/tidak terpilih: thumb
  dihitung saat halaman report masih hidden (lebar 0) dan tidak pernah
  diposisikan ulang. Sekarang semua thumb diposisikan ulang tiap pindah
  halaman + setelah font dimuat, dan state aktif punya background
  sendiri sebagai fallback.
- Font lebih smooth: stack sistem rapi (system-ui di depan),
  -moz-osx-font-smoothing, bobot dinormalisasi ke langkah standar
  (500/600/700) biar tidak ada synthetic bold, letter-spacing halus.

## v0.3.0-alpha.1 — 2026-12-29

- UI dirombak lebih kece: navbar dengan navigasi Board | Report
  (thumb geser), strip KPI count-up (total/sukses/gagal/running/MR),
  kartu beraksen status + hover lift, tab grup dengan garis indikator
  geser, tipografi & shadow lebih presisi. Tanpa gradien/glass.
- Animasi penuh tapi smooth: kartu masuk stagger, transisi filter/tab,
  angka count-up, grafik batang tumbuh stagger, pulse running.
  Hanya transform/opacity; polling 60 detik update data di tempat
  (diff per kartu, flash halus saat berubah) tanpa flicker/scroll lompat.
  prefers-reduced-motion dihormati.
- Pilihan tampilan Grid (default) / Tabel, tersimpan di localStorage.
  Tabel: Project, Status, Pipeline, Jobs (+link artifact), Commit
  terakhir, MR, Aktivitas. Filter grup + status berlaku di keduanya.
- Report aktivitas pindah ke halaman /report (bisa dibuka langsung,
  back button bekerja), navigasi dari navbar.
- Loading state: skeleton kartu & grafik saat muat pertama, progress
  bar + indikator refresh saat polling.
- Offline/error state: banner "menampilkan data terakhir pukul HH:MM"
  + tombol Coba lagi, data terakhir tetap tampil; muat pertama gagal
  total menampilkan error state penuh; online kembali = refresh otomatis.

## v0.2.0-alpha.1 — 2026-12-29

- Tab grup kayak larscom: "Semua" + tab per grup (dari namespace
  project), lengkap dengan jumlah project per tab.
- Filter multi-status pipeline (sukses/gagal/running/pending/
  canceled/skipped) berupa chips yang bisa dipilih lebih dari satu,
  bekerja bersamaan dengan tab grup (AND), ada tombol reset dan
  hitungan "menampilkan x dari y project" + empty state.
- CTA artifact per job: job yang punya artifacts_file menampilkan
  nama file, ukuran, link Browse dan Download artifact.
- UI/UX dirombak: top bar sticky dengan ringkasan (total project,
  pipeline gagal, running), toolbar tab+filter, kartu project lebih
  rapi (badge status, daftar job per stage + durasi, avatar inisial
  committer), nyaman di mobile, hormati prefers-reduced-motion.
- Report aktivitas jadi grafik per Hari (14 hari) / Minggu
  (12 minggu) / Bulan (12 bulan): batang commit dan pipeline
  sukses vs gagal (SVG sendiri, bucket zona WIB), menggantikan
  filter 7/30 hari. Top committers, success rate, dan project basi
  tetap ada. Endpoint: /api/report?by=day|week|month.

## v0.1.0-alpha.1 — 2026-12-29

Rilis pertama.

- Papan per project: status pipeline terakhir di branch utama,
  chips tiap job (sukses/gagal/running/pending), siapa terakhir
  commit + kapan + pesan commit, jumlah MR terbuka, aktivitas terakhir.
- Report aktivitas 7/30 hari: kontributor teraktif, success rate
  pipeline, project basi (>14 hari tanpa aktivitas).
- Cache server-side 45 detik + batas konkurensi 4 panggilan API,
  auto-refresh UI 60 detik.
- Deploy via Portainer stack dari repository Git (Dockerfile +
  docker-compose.yml), port host 14080 bind 127.0.0.1.
- Mode `MOCK=1` buat lihat tampilan tanpa token.
