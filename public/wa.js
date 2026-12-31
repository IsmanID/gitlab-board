// wa.js — kalimat alert WhatsApp singkat, dipakai bersama halaman
// Sites (tombol "Kirim WA" tiap kartu) dan pemeriksa berkala
// (lib/monitor.js, tombol aksi push notification) supaya nada +
// isinya konsisten. UMD mungil tanpa dependency: di browser jadi
// window.GbWa, di Node di-require monitor.
//
// Kalimatnya SATU kalimat pendek bahasa Indonesia, hanya memuat
// domain + status + jam cek WIB — tidak ada token/data sensitif.
// Tombolnya membuka share WhatsApp (wa.me/?text=…): user tetap
// memilih penerima/grup dan menekan kirim sendiri di WhatsApp,
// jadi ini forward manual, bukan kirim otomatis.
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.GbWa = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_WA_TEXT = 300;

  // Teks bersih satu baris: buang karakter kontrol, rapikan spasi,
  // potong wajar. Domain/nama dari registry tidak boleh bisa
  // menyuntikkan baris atau kalimat tambahan ke pesan WA.
  function clean(value, max) {
    return String(value == null ? '' : value)
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max || 80);
  }

  // Domain dari url situs; fallback nama situs. Skema/path/query
  // tidak pernah ikut (query bisa memuat token).
  function hostOf(site) {
    var raw = clean(site && (site.url || site.host || site.name), 200);
    try {
      return clean(new URL(raw).hostname, 80) || raw;
    } catch (_) {
      return clean(raw.replace(/^https?:\/\//i, '').split(/[/?#]/)[0], 80) ||
        'situs';
    }
  }

  // Jam cek dalam WIB (HH.MM), apa pun zona perangkat/server.
  function wibClock(at) {
    var ms = at instanceof Date ? at.getTime()
      : typeof at === 'number' ? at
      : at ? new Date(at).getTime() : Date.now();
    if (!isFinite(ms)) ms = Date.now();
    var d = new Date(ms + 7 * 3600e3);
    var hh = String(d.getUTCHours()).padStart(2, '0');
    var mm = String(d.getUTCMinutes()).padStart(2, '0');
    return hh + '.' + mm + ' WIB';
  }

  function sslText(host, days) {
    if (typeof days !== 'number' || !isFinite(days)) {
      return '⚠️ SSL ' + host + ' segera kedaluwarsa, ' +
        'tolong diperpanjang ya.';
    }
    if (days < 0) {
      return '⚠️ SSL ' + host + ' sudah kedaluwarsa ' + (-days) +
        ' hari lalu, tolong diperpanjang ya.';
    }
    return '⚠️ SSL ' + host + ' tinggal ' + days +
      ' hari, tolong diperpanjang ya.';
  }

  // site: {name, url, disabled, last:{up, http_status, error,
  //        ssl_days_left, checked_at} | null}
  // opts.kind memaksa jenis kalimat (kejadian push: 'down' |
  // 'recovered' | 'ssl'); tanpa kind, jenis dipilih dari status
  // terakhir kartu Sites dengan urutan: nonaktif > belum dicek >
  // down > SSL kritis (<7 hari, mendahului "normal") > normal.
  // opts.at: waktu cek (Date/ms/ISO); default last.checked_at.
  function waText(site, opts) {
    opts = opts || {};
    var host = hostOf(site || {});
    var last = (site && site.last) || null;
    var at = wibClock(opts.at != null ? opts.at
      : last && last.checked_at);
    var http = last && last.http_status
      ? ' (HTTP ' + clean(last.http_status, 10) + ')' : '';
    var kind = opts.kind || null;

    if (!kind) {
      if (site && site.disabled) kind = 'disabled';
      else if (!last) kind = 'unchecked';
      else if (!last.up) kind = 'down';
      else if (typeof last.ssl_days_left === 'number' &&
        last.ssl_days_left < 7) kind = 'ssl';
      else kind = 'up';
    }

    switch (kind) {
      case 'disabled':
        return 'Info: ' + host + ' nonaktif di monitoring, tidak dicek.';
      case 'unchecked':
        return 'Info: ' + host + ' belum ada hasil cek terakhir.';
      case 'ssl':
        return sslText(host, last ? last.ssl_days_left : null);
      case 'recovered':
        return '✅ ' + host + ' pulih' + http + ', dicek ' + at + '.';
      case 'up':
        return '✅ ' + host + ' normal' + http + ', dicek ' + at + '.';
      case 'down':
      default: {
        var sebab = http ||
          (/timeout|timed out|abort/i.test(String((last && last.error) || ''))
            ? ' (timeout)' : ' (tidak terjangkau)');
        return '⚠️ ' + host + ' down' + sebab + ', dicek ' + at +
          '. Tolong dicek ya.';
      }
    }
  }

  // Ringkasan agregat (≥4 kejadian sejenis dalam satu run push):
  // sebut maks 3 domain, sisanya "+n lainnya" — tetap satu kalimat.
  function waAggregateText(kind, sites) {
    var list = Array.isArray(sites) ? sites : [];
    var hosts = list.slice(0, 3).map(hostOf).join(', ');
    var sisa = list.length > 3 ? ', +' + (list.length - 3) + ' lainnya' : '';
    var n = list.length;
    if (kind === 'ssl') {
      return '⚠️ SSL <7 hari di ' + n + ' situs: ' + hosts + sisa +
        ', tolong diperpanjang ya.';
    }
    if (kind === 'recovered') {
      return '✅ ' + n + ' situs pulih: ' + hosts + sisa + '.';
    }
    return '⚠️ ' + n + ' situs down: ' + hosts + sisa +
      '. Tolong dicek ya.';
  }

  // URL share WhatsApp dari teks saja (tanpa nomor tujuan: user
  // memilih penerima/grup di WhatsApp). Teks di-encode penuh.
  function waUrl(text) {
    return 'https://wa.me/?text=' +
      encodeURIComponent(clean(text, MAX_WA_TEXT));
  }

  return {
    MAX_WA_TEXT: MAX_WA_TEXT,
    hostOf: hostOf,
    wibClock: wibClock,
    waText: waText,
    waAggregateText: waAggregateText,
    waUrl: waUrl,
  };
});
