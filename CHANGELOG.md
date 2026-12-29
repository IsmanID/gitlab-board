# Changelog

Semua rilis gitlab-board dicatat di sini. Versi mengikuti semver;
selama belum stabil memakai suffix alpha/beta. Setiap rilis diberi
tag git `v<versi>` dan versinya tampil di header dashboard.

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
