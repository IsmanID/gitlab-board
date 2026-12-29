# Changelog

Semua rilis gitlab-board dicatat di sini. Versi mengikuti semver;
selama belum stabil memakai suffix alpha/beta. Setiap rilis diberi
tag git `v<versi>` dan versinya tampil di header dashboard.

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
