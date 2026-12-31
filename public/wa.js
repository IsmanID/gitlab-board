// wa.js — kalimat alert WhatsApp singkat, dipakai bersama halaman
// Sites (tombol "Kirim WA" tiap kartu) dan pemeriksa berkala
// (lib/monitor.js, tombol aksi push notification) supaya nada +
// isinya konsisten. UMD mungil tanpa dependency: di browser jadi
// window.GbWa, di Node di-require monitor.
//
// Kalimatnya SATU kalimat pendek bahasa Indonesia, hanya memuat
// domain + status + jam cek WIB — tidak ada token/data sensitif.
// Tombolnya membuka share WhatsApp: di HP langsung deeplink ke
// aplikasi (Android: intent berskema whatsapp dengan fallback
// wa.me bawaan browser; iOS/mobile lain: whatsapp://send?text=…
// + fallback wa.me bila aplikasi tidak kebuka), di desktop
// wa.me/?text=… (WhatsApp Web/desktop) — tanpa halaman perantara
// api.whatsapp.com. User tetap memilih penerima/grup dan menekan
// kirim sendiri di WhatsApp, jadi ini forward manual, bukan
// kirim otomatis.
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
  // Ini jalur desktop + fallback bila deeplink aplikasi gagal.
  function waUrl(text) {
    return 'https://wa.me/?text=' +
      encodeURIComponent(clean(text, MAX_WA_TEXT));
  }

  // Deeplink langsung ke aplikasi WhatsApp (skema kustom): tanpa
  // halaman perantara api.whatsapp.com/wa.me, aplikasi langsung
  // membuka pemilih penerima/grup dengan teks terisi.
  function waDeepUrl(text) {
    return 'whatsapp://send?text=' +
      encodeURIComponent(clean(text, MAX_WA_TEXT));
  }

  // Intent Android berskema whatsapp (tanpa package, jadi WhatsApp
  // biasa maupun Business yang menangani skema ini bisa kebuka).
  // Keunggulan atas whatsapp:// polos di Chrome Android: bila tidak
  // ada aplikasi penangan skema, browser sendiri yang membuka
  // S.browser_fallback_url (wa.me) — bukan halaman error
  // ERR_UNKNOWN_URL_SCHEME yang membuang halaman board + timer
  // fallback JS-nya.
  function waIntentUrl(text) {
    return 'intent://send?text=' +
      encodeURIComponent(clean(text, MAX_WA_TEXT)) +
      '#Intent;scheme=whatsapp;S.browser_fallback_url=' +
      encodeURIComponent(waUrl(text)) + ';end';
  }

  // Deteksi platform dari navigator (atau env suntikan buat tes:
  // {userAgent, userAgentData:{mobile,platform}, maxTouchPoints}).
  // Hasil: 'android' | 'ios' | 'mobile' | 'desktop'. Sengaja hanya
  // membedakan yang mengubah jalur buka WA; sinyalnya UA +
  // UA Client Hints + sentuh (iPadOS menyamar sebagai Macintosh).
  // Ragu/tidak dikenal = 'desktop' (wa.me selalu jalan di mana pun).
  function platformOf(env) {
    var nav = env || (typeof navigator !== 'undefined' ? navigator : null);
    if (!nav) return 'desktop';
    var ua = String(nav.userAgent || '');
    var hints = nav.userAgentData || null;
    var hintPlatform = hints ? String(hints.platform || '') : '';
    if (/Android/i.test(ua) || /Android/i.test(hintPlatform)) {
      return 'android';
    }
    if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
    // iPadOS 13+ ber-UA Macintosh; layar sentuh membedakannya
    // dari Mac beneran (maxTouchPoints Mac = 0).
    if (/Macintosh/i.test(ua) && Number(nav.maxTouchPoints) > 1) {
      return 'ios';
    }
    if ((hints && hints.mobile === true) ||
        /Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
      return 'mobile';
    }
    return 'desktop';
  }

  function isFirefox(env) {
    var nav = env || (typeof navigator !== 'undefined' ? navigator : null);
    return !!nav && /Firefox\//i.test(String(nav.userAgent || ''));
  }

  // URL yang dipasang sebagai href tombol per platform: Android
  // intent (fallback wa.me di dalamnya), iOS/mobile lain deeplink
  // whatsapp://, desktop wa.me. Firefox Android tidak menangani
  // intent:// seandal Chrome, jadi ia memakai whatsapp:// polos
  // (fallback-nya timer di openWa).
  function waShareUrl(text, env) {
    var platform = platformOf(env);
    if (platform === 'android' && !isFirefox(env)) {
      return waIntentUrl(text);
    }
    if (platform !== 'desktop') return waDeepUrl(text);
    return waUrl(text);
  }

  // Buka share WhatsApp dari klik tombol.
  // - Desktop: langsung wa.me.
  // - Android (non-Firefox): intent; fallback wa.me ditangani
  //   browser sendiri, jadi TIDAK ada timer JS (timer hanya bisa
  //   membuka wa.me kedua kalinya setelah aplikasi kebuka).
  // - iOS/mobile lain/Firefox Android: whatsapp:// lalu timer
  //   singkat; bila halaman jadi hidden/pagehide (aplikasi
  //   kebuka) fallback dibatalkan permanen — walau user balik ke
  //   browser sebelum timer habis, wa.me tidak ikut kebuka.
  //   Bila halaman tetap terlihat sampai timer habis, aplikasi
  //   dianggap tidak ada/gagal dan wa.me dibuka. Timer yang
  //   terlambat jauh (tab ter-throttle di background lalu user
  //   balik) juga tidak membuka fallback: itu tanda aplikasi
  //   sempat kebuka walau sinyal hidden terlewat.
  // opts suntikan buat tes: {env, platform, navigate, document,
  // window, setTimeout, clearTimeout, now, fallbackMs}.
  var FALLBACK_MS = 1500;
  function openWa(text, opts) {
    opts = opts || {};
    var platform = opts.platform || platformOf(opts.env);
    var web = waUrl(text);
    var win = opts.window ||
      (typeof window !== 'undefined' ? window : null);
    var doc = opts.document ||
      (typeof document !== 'undefined' ? document : null);
    var navigate = opts.navigate || function (url) {
      if (win && win.location) win.location.href = url;
    };
    var noop = function () {};

    if (platform === 'desktop') {
      navigate(web);
      return { platform: platform, mode: 'web', url: web,
        fallbackUrl: web, cancel: noop };
    }
    if (platform === 'android' && !isFirefox(opts.env)) {
      var intent = waIntentUrl(text);
      navigate(intent);
      return { platform: platform, mode: 'intent', url: intent,
        fallbackUrl: web, cancel: noop };
    }

    var deep = waDeepUrl(text);
    var setT = opts.setTimeout || setTimeout;
    var clearT = opts.clearTimeout || clearTimeout;
    var now = opts.now || Date.now;
    var fallbackMs = opts.fallbackMs || FALLBACK_MS;
    var startedAt = now();
    var appOpened = false;
    var timer = null;

    function cleanup() {
      if (doc && doc.removeEventListener) {
        doc.removeEventListener('visibilitychange', onVisibility);
      }
      if (win && win.removeEventListener) {
        win.removeEventListener('pagehide', onPageHide);
      }
    }
    function markOpened() {
      appOpened = true;
      if (timer !== null) clearT(timer);
      timer = null;
      cleanup();
    }
    function onVisibility() {
      if (doc && (doc.hidden || doc.visibilityState === 'hidden')) {
        markOpened();
      }
    }
    function onPageHide() { markOpened(); }

    // Listener dipasang SEBELUM navigasi: pindah ke aplikasi bisa
    // terjadi lebih cepat daripada baris berikutnya sempat jalan.
    if (doc && doc.addEventListener) {
      doc.addEventListener('visibilitychange', onVisibility);
    }
    if (win && win.addEventListener) {
      win.addEventListener('pagehide', onPageHide);
    }
    timer = setT(function () {
      timer = null;
      cleanup();
      if (appOpened) return;
      if (doc && (doc.hidden || doc.visibilityState === 'hidden')) return;
      if (now() - startedAt > fallbackMs + 2500) return;
      navigate(web);
    }, fallbackMs);

    try {
      navigate(deep);
    } catch (_) {
      // Skema ditolak sinkron: langsung fallback, jangan tunggu.
      if (timer !== null) clearT(timer);
      timer = null;
      cleanup();
      navigate(web);
    }
    return { platform: platform, mode: 'app', url: deep,
      fallbackUrl: web,
      cancel: function () {
        if (timer !== null) clearT(timer);
        timer = null;
        cleanup();
      } };
  }

  return {
    MAX_WA_TEXT: MAX_WA_TEXT,
    FALLBACK_MS: FALLBACK_MS,
    hostOf: hostOf,
    wibClock: wibClock,
    waText: waText,
    waAggregateText: waAggregateText,
    waUrl: waUrl,
    waDeepUrl: waDeepUrl,
    waIntentUrl: waIntentUrl,
    platformOf: platformOf,
    waShareUrl: waShareUrl,
    openWa: openWa,
  };
});
