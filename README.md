# gitlab-board

Papan monitoring GitLab self-hosted, satu layar:

- Status pipeline terakhir + tiap job per project (live), tab per grup,
  filter multi-status, dan CTA browse/download artifact per job
- Siapa terakhir commit, kapan, dan pesan commit-nya
- Report aktivitas grafik per hari/minggu/bulan: commit dan pipeline
  sukses vs gagal, kontributor teraktif, success rate, project basi
  (>14 hari tanpa aktivitas)

Satu file Node.js tanpa dependency (`server.js`), data dari GitLab API
dengan cache server-side 45 detik biar instance GitLab nggak dibombardir.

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

`GITLAB_BASE_URL` diatur di `docker-compose.yml`.

Buka `http://localhost:14080`.

## Jalanin manual

```bash
GITLAB_BASE_URL=https://git.pentacode.id \
GITLAB_API_TOKEN=glpat-xxxx \
node server.js
# atau lihat tampilan tanpa token: MOCK=1 node server.js
```

Catatan: dashboard tanpa login bawaan. Port di-bind ke `127.0.0.1`;
jangan dibuka ke publik tanpa reverse proxy + auth.
