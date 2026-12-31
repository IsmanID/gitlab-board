// lib/monitor.js — diff transisi pemeriksa berkala (push notification).
// Fungsi murni: (state terakhir, hasil cek sekarang) -> event transisi
// + state baru. Anti-spam flap adalah aturan intinya:
//
//   situs down     : hanya setelah 2 cek berurutan gagal (terkonfirmasi),
//                    sekali saja sampai situs pulih lagi
//   situs pulih    : hanya bila sebelumnya terkonfirmasi down
//                    (down 1x lalu up = flap, tidak ada notifikasi sama sekali)
//   pipeline gagal : per id pipeline, sekali saja (id yang sudah pernah
//                    dinotifikasi tidak diulang). Run pertama = baseline:
//                    pipeline yang sudah gagal sebelum fitur aktif
//                    dicatat tanpa notifikasi, biar tidak banjir lama.
//   SSL <7 hari    : maks 1x per hari (WIB) per situs
//
// Situs disabled tidak dicek dan state-nya dibuang (aktif lagi =
// mulai dari streak 0). Banyak event sejenis dalam satu run
// (>=4) digabung jadi satu notifikasi ringkasan.
//
// Tiap notifikasi membawa maks 2 tombol aksi kontekstual
// (actions: [{action, title, url}]); url hanya path internal board.
// Service worker memvalidasi ulang bentuk + url-nya sebelum
// menampilkan, jadi payload rusak tidak bisa mengarahkan keluar.

const AGGREGATE_AT = 4;
const MAX_NOTIFIED_PIPELINES = 50;

function wibDay(nowMs) {
  return new Date(nowMs + 7 * 3600e3).toISOString().slice(0, 10);
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return String(url || ''); }
}

function emptyState() {
  return { version: 1, sites: {}, pipelines: {}, updated_at: null, running_at: null };
}

function sanitizeState(prev) {
  if (!prev || typeof prev !== 'object' || !prev.updated_at) return null;
  return {
    version: 1,
    sites: prev.sites && typeof prev.sites === 'object' ? prev.sites : {},
    pipelines: prev.pipelines && typeof prev.pipelines === 'object'
      ? prev.pipelines : {},
    updated_at: prev.updated_at,
    running_at: prev.running_at || null,
  };
}

// input: {
//   sites: [{id, name, url, disabled, last:{up, http_status, error,
//            ssl_days_left} | null}],
//   projects: [{id, name, path, pipeline:{id,status,ref}|null}] | null
//             (null = GitLab gagal diambil; state pipeline tidak disentuh)
// }
function computeTransitions(prevRaw, input, nowMs = Date.now()) {
  const prev = sanitizeState(prevRaw);
  const baseline = !prev;
  const today = wibDay(nowMs);
  const events = [];
  const next = emptyState();
  next.updated_at = new Date(nowMs).toISOString();

  for (const site of input.sites || []) {
    if (site.disabled || !site.last) continue; // state lama ikut terbuang
    const before = (prev && prev.sites[site.id]) || {};
    const entry = {
      name: site.name,
      url: site.url,
      down_streak: Number(before.down_streak) || 0,
      confirmed_down: !!before.confirmed_down,
      ssl_notified_day: before.ssl_notified_day || null,
      last_up: !!site.last.up,
      last_checked_at: next.updated_at,
    };
    if (site.last.up) {
      if (entry.confirmed_down) {
        events.push({
          type: 'site_recovered', ref: site.id, name: site.name,
          detail: hostOf(site.url), url: '/sites',
        });
      }
      entry.down_streak = 0;
      entry.confirmed_down = false;
    } else {
      entry.down_streak += 1;
      if (entry.down_streak >= 2 && !entry.confirmed_down) {
        entry.confirmed_down = true;
        events.push({
          type: 'site_down', ref: site.id, name: site.name,
          detail: hostOf(site.url) +
            (site.last.http_status
              ? ` · HTTP ${site.last.http_status}`
              : site.last.error ? ` · ${site.last.error}` : ''),
          url: '/sites',
        });
      }
    }
    const ssl = site.last.ssl_days_left;
    if (typeof ssl === 'number' && ssl < 7) {
      if (entry.ssl_notified_day !== today) {
        entry.ssl_notified_day = today;
        events.push({
          type: 'ssl_expiring', ref: site.id, name: site.name,
          detail: ssl < 0
            ? `SSL sudah kedaluwarsa ${-ssl} hari lalu`
            : `SSL sisa ${ssl} hari`,
          url: '/sites',
        });
      }
    } else if (typeof ssl === 'number' && ssl >= 7) {
      entry.ssl_notified_day = null;
    }
    next.sites[site.id] = entry;
  }

  if (input.projects == null) {
    // GitLab gagal diambil: jangan hapus ingatan pipeline, jangan
    // menganggap tidak ada pipeline gagal.
    next.pipelines = prev ? prev.pipelines : {};
  } else {
    if (prev) next.pipelines = { ...prev.pipelines };
    for (const project of input.projects) {
      const pipe = project.pipeline;
      if (!pipe) continue;
      const before = next.pipelines[project.id] || {};
      const notified = Array.isArray(before.notified_ids)
        ? [...before.notified_ids] : [];
      if (pipe.status === 'failed' && !notified.includes(pipe.id)) {
        notified.push(pipe.id);
        if (!baseline) {
          events.push({
            type: 'pipeline_failed', ref: project.id,
            name: project.path || project.name,
            detail: `pipeline #${pipe.id}${pipe.ref ? ` (${pipe.ref})` : ''} gagal`,
            url: '/',
          });
        }
      }
      next.pipelines[project.id] = {
        name: project.path || project.name,
        notified_ids: notified.slice(-MAX_NOTIFIED_PIPELINES),
        last_pipeline_id: pipe.id,
        last_status: pipe.status,
      };
    }
  }

  return { baseline, events, notifications: toNotifications(events), nextState: next };
}

// Tombol aksi kontekstual. Objek segar tiap panggilan supaya
// pemanggil tidak bisa memutasi definisi bersama.
const ACTION = {
  sites: () => ({ action: 'sites', title: 'Lihat Sites', url: '/sites' }),
  board: () => ({ action: 'board', title: 'Lihat Pipeline', url: '/' }),
  summary: () => ({ action: 'summary', title: 'Summary', url: '/summary' }),
};

const SINGLE = {
  site_down: {
    title: 'Situs down', urgency: 'high', ttl: 3600,
    body: e => `${e.name} (${e.detail}) tidak terjangkau 2x cek berurutan.`,
    actions: () => [ACTION.sites(), ACTION.summary()],
  },
  site_recovered: {
    title: 'Situs pulih', urgency: 'normal', ttl: 3600,
    body: e => `${e.name} (${e.detail}) sudah up lagi.`,
    actions: () => [ACTION.sites(), ACTION.summary()],
  },
  pipeline_failed: {
    title: 'Pipeline gagal', urgency: 'high', ttl: 3600,
    body: e => `${e.name}: ${e.detail}.`,
    actions: () => [ACTION.board(), ACTION.summary()],
  },
  ssl_expiring: {
    title: 'SSL segera kedaluwarsa', urgency: 'normal', ttl: 86400,
    body: e => `${e.name}: ${e.detail}.`,
    actions: () => [ACTION.sites(), ACTION.summary()],
  },
};

// Ringkasan agregat: Summary duluan, lalu halaman konteksnya —
// Sites untuk kejadian situs/SSL, board untuk pipeline gagal.
function aggregateActions(type) {
  return type === 'pipeline_failed'
    ? [ACTION.summary(), ACTION.board()]
    : [ACTION.summary(), ACTION.sites()];
}

// Notifikasi tes: dua tombol contoh yang jujur (isinya bilang
// tombolnya contoh), sekalian buat user memverifikasi tombol jalan.
function testNotification() {
  return {
    title: 'Tes notifikasi',
    body: 'Push GitLab Board jalan di perangkat ini. ' +
      'Tombol di bawah contoh tombol kontekstual.',
    url: '/summary', tag: 'gb-test',
    actions: [ACTION.summary(), ACTION.sites()],
  };
}

const MANY = {
  site_down: n => `${n} situs down`,
  site_recovered: n => `${n} situs pulih`,
  pipeline_failed: n => `${n} pipeline gagal`,
  ssl_expiring: n => `${n} situs SSL <7 hari`,
};

function toNotifications(events) {
  const byType = new Map();
  for (const e of events) {
    if (!byType.has(e.type)) byType.set(e.type, []);
    byType.get(e.type).push(e);
  }
  const out = [];
  for (const [type, list] of byType) {
    const spec = SINGLE[type];
    if (list.length >= AGGREGATE_AT) {
      const names = list.slice(0, 3).map(e => e.name).join(', ');
      out.push({
        title: MANY[type](list.length),
        body: `${names}${list.length > 3 ? `, +${list.length - 3} lainnya` : ''}.`,
        url: list[0].url,
        tag: `gb-${type}-many`,
        actions: aggregateActions(type),
        urgency: spec.urgency, ttl: spec.ttl,
      });
    } else {
      for (const e of list) {
        out.push({
          title: spec.title,
          body: spec.body(e),
          url: e.url,
          tag: `gb-${type}-${e.ref}`,
          actions: spec.actions(),
          urgency: spec.urgency, ttl: spec.ttl,
        });
      }
    }
  }
  return out;
}

module.exports = {
  computeTransitions, toNotifications, testNotification, wibDay, emptyState,
};
