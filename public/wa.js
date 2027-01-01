// wa.js — kalimat alert WhatsApp singkat, dipakai bersama halaman
// Sites (tombol "Kirim WA" tiap kartu), pemeriksa berkala
// (lib/monitor.js, tombol aksi push notification), halaman
// diagnostik /wa-test (alpha.14), dan halaman forward
// /wa-forward (alpha.15, manual alpha.16) supaya nada + isinya konsisten.
// Alpha.17: template kalimat bisa diedit user dari halaman Sites
// (disimpan server di Blob private gitlab-board/wa-templates.json
// lewat /api/sites); kosong/reset = kalimat bawaan alpha.16 persis.
// UMD mungil tanpa dependency: di browser jadi window.GbWa, di
// Node di-require monitor.
//
// Kalimatnya SATU kalimat pendek bahasa Indonesia, hanya memuat
// domain + status + jam cek WIB — tidak ada token/data sensitif.
// Tombolnya membuka share WhatsApp langsung ke aplikasi di HP:
// Android Chrome/PWA lewat intent URI lengkap sebagai href
// anchor apa adanya dari tap user, Firefox Android + iOS/mobile
// lain lewat deeplink whatsapp://send?text=…. Fallback wa.me:
// jalur intent Android HANYA browser_fallback_url bawaan Chrome
// (tanpa timer JS — alpha.13, timer 1,5 detik alpha.12 diduga
// balapan menavigasi ke wa.me sebelum intent membuka aplikasi),
// jalur whatsapp:// timer/visibilitychange; di desktop
// wa.me/?text=… (WhatsApp Web/desktop) — tanpa halaman
// perantara api.whatsapp.com. User tetap memilih penerima/grup
// dan menekan kirim sendiri di WhatsApp, jadi ini forward
// manual, bukan kirim otomatis.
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

  // Teks WA yang wajar buat diforward: satu baris pendek
  // (kalimat alert kita jauh di bawah 300 karakter), tanpa
  // karakter kontrol dan tanpa URL berskema — tombol ini
  // memforward kalimat status, bukan tautan sembarang.
  // Aturan sama persis validWaText di public/sw.js (SW tidak
  // bisa require file ini, jadi sengaja diduplikasi di sana).
  // Tidak lolos = null.
  function validWaText(raw) {
    if (typeof raw !== 'string') return null;
    var text = raw.trim();
    if (!text || text.length > MAX_WA_TEXT) return null;
    if (/[\x00-\x1f\x7f]/.test(text)) return null;
    if (/\b[a-z][a-z0-9+.-]*:\/\//i.test(text)) return null;
    if (/^(javascript|data|vbscript|whatsapp|intent):/i.test(text)) {
      return null;
    }
    return text;
  }

  // URL halaman forward internal buat tombol Kirim WA di
  // notifikasi push (alpha.15): service worker membuka halaman
  // ini, BUKAN skema kustom/intent langsung — SW tidak punya
  // document/user gesture halaman dan Chrome membatasi
  // clients.openWindow ke skema kustom/intent dari SW (bukti
  // user 2027-01-01: semua varian /wa-test A–F masuk aplikasi
  // dari halaman, tombol notifikasi tetap tidak). Halaman
  // /wa-forward yang menampilkan kalimat + tombol besar
  // manual (alpha.16: load halaman tidak menavigasi sendiri;
  // user yang tap tombolnya). Teks tidak valid jatuh
  // ke /summary.
  function waForwardUrl(text) {
    var valid = validWaText(text);
    return valid
      ? '/wa-forward?text=' + encodeURIComponent(valid)
      : '/summary';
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


  // ---------- template pesan (alpha.17) ----------
  // Jenis template: 6 kalimat per situs + 3 ringkasan agregat.
  // Nilai tersimpan hanya yang custom; kosong / sama persis dengan
  // template bawaan = tidak disimpan, dan pembentuk bawaan di bawah
  // yang jalan (termasuk varian timeout / SSL kedaluwarsa alpha.16).
  var WA_TEMPLATE_KEYS = ['down', 'up', 'recovered', 'ssl',
    'unchecked', 'disabled', 'agg_down', 'agg_recovered', 'agg_ssl'];
  var WA_PLACEHOLDERS = ['domain', 'http', 'waktu', 'ssl_hari',
    'jumlah', 'daftar'];
  // Bentuk template dari kalimat bawaan alpha.16. {http} = "HTTP 500"
  // (down tanpa HTTP: "timeout" / "tidak terjangkau"; normal/pulih
  // tanpa HTTP: kosong dan tanda kurung kosongnya dibersihkan),
  // {waktu} = "14.05 WIB", {ssl_hari} = sisa hari SSL (angka saja),
  // {jumlah} = banyak situs (agregat; per situs 1), {daftar} = maks
  // 3 domain + ", +n lainnya" (per situs: domain itu sendiri).
  var WA_DEFAULT_TEMPLATES = {
    down: '⚠️ {domain} down ({http}), dicek {waktu}. Tolong dicek ya.',
    up: '✅ {domain} normal ({http}), dicek {waktu}.',
    recovered: '✅ {domain} pulih ({http}), dicek {waktu}.',
    ssl: '⚠️ SSL {domain} tinggal {ssl_hari} hari, ' +
      'tolong diperpanjang ya.',
    unchecked: 'Info: {domain} belum ada hasil cek terakhir.',
    disabled: 'Info: {domain} nonaktif di monitoring, tidak dicek.',
    agg_down: '⚠️ {jumlah} situs down: {daftar}. Tolong dicek ya.',
    agg_recovered: '✅ {jumlah} situs pulih: {daftar}.',
    agg_ssl: '⚠️ SSL <7 hari di {jumlah} situs: {daftar}, ' +
      'tolong diperpanjang ya.',
  };

  // Placeholder {nama} di template; yang tidak dikenal dibiarkan apa
  // adanya saat render dan dilaporkan di sini supaya editor bisa
  // menandainya di pratinjau (bukan diam-diam hilang).
  function unknownPlaceholders(template) {
    var out = [];
    var re = /\{([^{}]*)\}/g;
    var m;
    while ((m = re.exec(String(template || ''))) !== null) {
      if (WA_PLACEHOLDERS.indexOf(m[1]) === -1 &&
          out.indexOf(m[1]) === -1) out.push(m[1]);
    }
    return out;
  }

  // Validasi satu template dari editor/API: satu baris, maks 300
  // karakter, tanpa skema URL dan tanpa token/secret. Kosong sah
  // (= pakai bawaan). Balikin {ok, value, error, unknown}; value
  // sudah di-trim. Aturan yang sama dipakai editor (pratinjau +
  // pesan error) dan server (simpan), jadi tidak ada celah beda.
  function validateWaTemplate(raw) {
    if (raw == null) raw = '';
    if (typeof raw !== 'string') {
      return { ok: false, value: '', unknown: [],
        error: 'Template harus teks.' };
    }
    var value = raw.trim();
    var unknown = unknownPlaceholders(value);
    if (!value) return { ok: true, value: '', error: null, unknown: [] };
    if (/[\x00-\x1f\x7f]/.test(value)) {
      return { ok: false, value: value, unknown: unknown,
        error: 'Template harus satu baris (tanpa Enter).' };
    }
    if (value.length > MAX_WA_TEXT) {
      return { ok: false, value: value, unknown: unknown,
        error: 'Template maks ' + MAX_WA_TEXT + ' karakter ' +
          '(sekarang ' + value.length + ').' };
    }
    if (/\b[a-z][a-z0-9+.-]*:\/\//i.test(value) ||
        /(^|\s)(javascript|data|vbscript|whatsapp|intent):/i.test(value)) {
      return { ok: false, value: value, unknown: unknown,
        error: 'Template tidak boleh memuat URL berskema.' };
    }
    // Token/secret tidak pernah boleh ikut kalimat forward: pola
    // kunci=nilai rahasia + rentetan token panjang tanpa spasi.
    if (/\b(token|secret|password|passwd|api[_-]?key|authorization)\b\s*[:=]/i
          .test(value) ||
        /\b[A-Za-z0-9_-]{32,}\b/.test(value)) {
      return { ok: false, value: value, unknown: unknown,
        error: 'Template tidak boleh memuat token/secret.' };
    }
    return { ok: true, value: value, error: null, unknown: unknown };
  }

  // Rapikan peta template dari penyimpanan/API: hanya kunci dikenal,
  // hanya yang valid, dan yang kosong / sama persis bawaan dibuang
  // (artinya pakai bawaan). Entri rusak dibuang, bukan menggagalkan
  // semuanya — kalimat bawaan selalu jadi fallback yang aman.
  function sanitizeWaTemplates(input) {
    var out = {};
    if (!input || typeof input !== 'object') return out;
    WA_TEMPLATE_KEYS.forEach(function (key) {
      var v = validateWaTemplate(input[key]);
      if (v.ok && v.value && v.value !== WA_DEFAULT_TEMPLATES[key]) {
        out[key] = v.value;
      }
    });
    return out;
  }

  // Render template custom dengan nilai placeholder. Placeholder tak
  // dikenal dibiarkan persis seperti tertulis. Hasil dibersihkan
  // seperlunya (kurung kosong bekas {http} kosong, spasi ganda,
  // spasi sebelum tanda baca) dan dipotong 300 supaya selalu lolos
  // validWaText di service worker / halaman forward.
  function renderWaTemplate(template, values) {
    var text = String(template || '').replace(/\{([^{}]*)\}/g,
      function (whole, name) {
        return WA_PLACEHOLDERS.indexOf(name) !== -1
          ? clean(values && values[name], 200) : whole;
      });
    text = text.replace(/\s+\(\)/g, '')
      .replace(/\s+([,.!?;:])/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    return text.slice(0, MAX_WA_TEXT).trim();
  }

  // Data contoh buat pratinjau editor: satu konteks per jenis,
  // supaya pratinjau tiap baris menunjukkan kalimat utuh yang akan
  // terkirim (domain contoh, bukan data situs asli).
  function waTemplateSample(key, template) {
    var samples = {
      down: { domain: 'contoh.id', http: 'HTTP 500',
        waktu: '14.05 WIB', ssl_hari: '90', jumlah: '1',
        daftar: 'contoh.id' },
      up: { domain: 'contoh.id', http: 'HTTP 200',
        waktu: '14.05 WIB', ssl_hari: '90', jumlah: '1',
        daftar: 'contoh.id' },
      recovered: { domain: 'contoh.id', http: 'HTTP 200',
        waktu: '14.05 WIB', ssl_hari: '90', jumlah: '1',
        daftar: 'contoh.id' },
      ssl: { domain: 'contoh.id', http: 'HTTP 200',
        waktu: '14.05 WIB', ssl_hari: '3', jumlah: '1',
        daftar: 'contoh.id' },
      unchecked: { domain: 'contoh.id', http: '',
        waktu: '14.05 WIB', ssl_hari: '', jumlah: '1',
        daftar: 'contoh.id' },
      disabled: { domain: 'contoh.id', http: '',
        waktu: '14.05 WIB', ssl_hari: '', jumlah: '1',
        daftar: 'contoh.id' },
      agg_down: { domain: 'a.id', http: 'HTTP 500',
        waktu: '14.05 WIB', ssl_hari: '', jumlah: '5',
        daftar: 'a.id, b.id, c.id, +2 lainnya' },
      agg_recovered: { domain: 'a.id', http: 'HTTP 200',
        waktu: '14.05 WIB', ssl_hari: '', jumlah: '5',
        daftar: 'a.id, b.id, c.id, +2 lainnya' },
      agg_ssl: { domain: 'a.id', http: 'HTTP 200',
        waktu: '14.05 WIB', ssl_hari: '3', jumlah: '5',
        daftar: 'a.id, b.id, c.id, +2 lainnya' },
    };
    var values = samples[key] || samples.down;
    var tpl = typeof template === 'string' && template.trim()
      ? template : WA_DEFAULT_TEMPLATES[key];
    return renderWaTemplate(tpl, values);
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
  // opts.templates: peta template custom alpha.17 (sudah disanitasi
  // server/editor); jenis tanpa template custom memakai kalimat
  // bawaan alpha.16 persis, termasuk varian timeout/SSL-nya.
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

    var custom = opts.templates && typeof opts.templates === 'object'
      ? opts.templates[kind] : null;
    if (typeof custom === 'string' && custom.trim() &&
        custom.trim() !== WA_DEFAULT_TEMPLATES[kind]) {
      var httpValue = last && last.http_status
        ? 'HTTP ' + clean(last.http_status, 10)
        : kind === 'down'
          ? (/timeout|timed out|abort/i
              .test(String((last && last.error) || ''))
              ? 'timeout' : 'tidak terjangkau')
          : '';
      return renderWaTemplate(custom, {
        domain: host,
        http: httpValue,
        waktu: at,
        ssl_hari: last && typeof last.ssl_days_left === 'number'
          ? String(last.ssl_days_left) : '',
        jumlah: '1',
        daftar: host,
      });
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
  // templates (alpha.17): peta custom; kunci agg_down /
  // agg_recovered / agg_ssl. Tanpa custom = bawaan alpha.16 persis.
  function waAggregateText(kind, sites, templates) {
    var list = Array.isArray(sites) ? sites : [];
    var hosts = list.slice(0, 3).map(hostOf).join(', ');
    var sisa = list.length > 3 ? ', +' + (list.length - 3) + ' lainnya' : '';
    var n = list.length;
    var aggKey = kind === 'ssl' ? 'agg_ssl'
      : kind === 'recovered' ? 'agg_recovered' : 'agg_down';
    var custom = templates && typeof templates === 'object'
      ? templates[aggKey] : null;
    if (typeof custom === 'string' && custom.trim() &&
        custom.trim() !== WA_DEFAULT_TEMPLATES[aggKey]) {
      var first = list[0] || {};
      var firstLast = first.last || null;
      return renderWaTemplate(custom, {
        domain: list.length ? hostOf(first) : '',
        http: firstLast && firstLast.http_status
          ? 'HTTP ' + clean(firstLast.http_status, 10) : '',
        waktu: wibClock(firstLast && firstLast.checked_at),
        ssl_hari: firstLast &&
            typeof firstLast.ssl_days_left === 'number'
          ? String(firstLast.ssl_days_left) : '',
        jumlah: String(n),
        daftar: hosts + sisa,
      });
    }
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
  // membuka pemilih penerima/grup dengan teks terisi. Dipakai
  // Firefox Android + iOS/mobile lain.
  function waDeepUrl(text) {
    return 'whatsapp://send?text=' +
      encodeURIComponent(clean(text, MAX_WA_TEXT));
  }

  // Intent URI lengkap buat Android Chrome/PWA: action VIEW +
  // category BROWSABLE + package WhatsApp biasa eksplisit, dan
  // S.browser_fallback_url=wa.me ter-encode supaya Chrome
  // sendiri yang membuka wa.me bila aplikasinya tidak ada.
  // Encoding dicek alpha.13: encodeURIComponent meng-encode
  // ';' (%3B), '#' (%23), '=', '&', '?' di teks maupun di
  // fallback, jadi tidak ada karakter teks yang bisa memutus
  // fragment #Intent;…;end — fragment selalu persis enam
  // bagian (scheme/action/category/package/fallback/end).
  // KONSEKUENSI package terkunci com.whatsapp: WhatsApp
  // Business (com.whatsapp.w4b) TIDAK ikut kebuka lewat jalur
  // ini — HP yang hanya punya Business jatuh ke fallback wa.me.
  // Itu harga yang diterima demi intent yang benar-benar cocok
  // dengan intent-filter WhatsApp biasa (lihat catatan di
  // bawah); Firefox Android/iOS tetap whatsapp:// tanpa kunci
  // package, di sana Business masih bisa jadi penangan skema.
  // opts.package: undefined = com.whatsapp (jalur utama alpha.12/13,
  // tidak berubah), null = TANPA package (chooser penangan skema
  // whatsapp — varian diagnostik C alpha.14), string package valid
  // lain (mis. com.whatsapp.w4b Business — varian D). Package di
  // luar pola nama package Android jatuh ke default, tidak pernah
  // disuntikkan mentah ke fragment Intent.
  function waIntentUrl(text, opts) {
    var pkg = opts && 'package' in opts ? opts.package : 'com.whatsapp';
    if (pkg !== null &&
        !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/i.test(String(pkg))) {
      pkg = 'com.whatsapp';
    }
    return 'intent://send?text=' +
      encodeURIComponent(clean(text, MAX_WA_TEXT)) +
      '#Intent;scheme=whatsapp' +
      ';action=android.intent.action.VIEW' +
      ';category=android.intent.category.BROWSABLE' +
      (pkg === null ? '' : ';package=' + pkg) +
      ';S.browser_fallback_url=' + encodeURIComponent(waUrl(text)) +
      ';end';
  }

  // Varian uji halaman diagnostik /wa-test (alpha.14): user
  // melaporkan intent lengkap alpha.13 tanpa timer TETAP masuk
  // halaman perantara api.whatsapp.com, bukan aplikasi. Itu
  // gejala browser_fallback_url yang terpicu (intent tidak
  // ter-resolve di perangkat itu), bukan bukti formatnya salah —
  // format intent + browser_fallback_url sesuai dokumentasi
  // Chrome for Developers "Android Intents with Chrome", dan
  // whatsapp://send?text= adalah skema deeplink WhatsApp yang
  // dikenal. Sebab persisnya di HP user belum diketahui
  // (package Business/clone, PWA standalone menangani intent
  // beda, penangan skema whatsapp bukan WhatsApp biasa, dsb),
  // jadi enam varian ini diuji satu-satu di perangkat asli
  // sebelum perilaku tombol Kirim WA utama diubah. Teks contoh
  // sama persis di semua varian. A tidak punya URL: Web Share
  // API navigator.share({text}) membuka share sheet Android,
  // user memilih WhatsApp di sana — jalur yang tidak bergantung
  // resolusi intent/skema sama sekali.
  function waTestVariants(text) {
    return [
      { id: 'A', kind: 'share', url: null },
      { id: 'B', kind: 'intent', url: waIntentUrl(text) },
      { id: 'C', kind: 'intent', url: waIntentUrl(text, { package: null }) },
      { id: 'D', kind: 'intent',
        url: waIntentUrl(text, { package: 'com.whatsapp.w4b' }) },
      { id: 'E', kind: 'deeplink', url: waDeepUrl(text) },
      { id: 'F', kind: 'web', url: waUrl(text) },
    ];
  }

  // CATATAN alpha.10 -> alpha.11 -> alpha.12 (dua-duanya
  // terbukti gagal di HP Android user):
  // - alpha.10: intent berskema whatsapp TANPA
  //   action/category/package, dan kliknya diintersep
  //   preventDefault() lalu dinavigasikan ulang lewat JS.
  //   "Gak kebuka ke appnya" — intent setengah tidak selalu
  //   cocok dengan intent-filter WhatsApp, dan navigasi dari
  //   script bisa kehilangan user activation.
  // - alpha.11: href anchor langsung whatsapp://send?text=…
  //   tanpa intersep. Tap Kirim WA malah membuka tab browser
  //   blank ber-URL whatsapp://send?text=… (screenshot user),
  //   aplikasi tidak kebuka dan fallback timer ikut mati
  //   (halaman asal kehilangan fokus ke tab blank itu).
  //   Chrome/PWA Android ternyata tidak menyerahkan skema
  //   kustom whatsapp:// dari anchor ke aplikasi seperti yang
  //   diharapkan.
  // - alpha.12: intent URI LENGKAP (waIntentUrl di atas)
  //   sebagai href anchor langsung dari tap user, tetap TANPA
  //   preventDefault/navigasi script. Bedanya dari alpha.10:
  //   intent-nya lengkap (VIEW + BROWSABLE + package +
  //   browser_fallback_url) dan yang menavigasikan browser
  //   sendiri dari gesture asli. Bedanya dari alpha.11: bukan
  //   skema whatsapp:// polos yang jadi tab blank, melainkan
  //   intent eksplisit yang memang jalur resmi Chrome Android
  //   buat membuka aplikasi dari web. TAPI user melaporkan
  //   yang terbuka malah halaman perantara api.whatsapp.com,
  //   bukan aplikasi langsung.
  // - alpha.13: intent lengkap alpha.12 TETAP, tapi timer
  //   fallback JS 1,5 detik DIHAPUS dari jalur intent. Dugaan
  //   kuat penyebab alpha.12: timer itu redundan (intent sudah
  //   punya browser_fallback_url bawaan Chrome) dan balapan —
  //   timer menavigasi ke wa.me sebelum intent selesai membuka
  //   aplikasi, jadi yang terlihat halaman perantara wa.me/
  //   api.whatsapp.com. Sekarang Chrome menangani intent +
  //   fallback-nya sendiri tanpa balapan navigasi JS. Timer
  //   hanya tersisa di jalur whatsapp:// (Firefox Android/iOS)
  //   yang memang tidak punya fallback bawaan.
  // - alpha.14: user melaporkan alpha.13 pun TETAP masuk
  //   halaman api.whatsapp.com, bukan aplikasi. Berarti dugaan
  //   timer alpha.13 bukan (satu-satunya) sebab: tanpa timer,
  //   yang bisa membuka halaman perantara tinggal
  //   browser_fallback_url Chrome sendiri, yang terpicu bila
  //   intent tidak ter-resolve / aplikasi tidak ter-launch di
  //   perangkat itu (dokumentasi Chrome: fallback dibuka saat
  //   intent tidak ter-resolve atau aplikasi eksternal tidak
  //   ter-launch). Kenapa tidak ter-resolve belum diketahui —
  //   kandidatnya package WhatsApp di HP itu bukan
  //   com.whatsapp (Business com.whatsapp.w4b / clone),
  //   penanganan intent dari PWA standalone, atau penangan
  //   skema whatsapp lain. Tombol utama TIDAK diubah dulu;
  //   halaman diagnostik /wa-test (waTestVariants di atas)
  //   menguji enam varian di HP user, hasilnya yang menentukan
  //   jalur berikutnya (Web Share API kandidat terkuat secara
  //   teori: share sheet OS, tanpa resolusi intent/skema).
  // - alpha.15: hasil tes user 2027-01-01 — "tes uji di
  //   seluruh tombol berhasil. muncul intent dan bisa ke app
  //   langsung. tapi kenapa di notif nggak ya?" Semua varian
  //   /wa-test A–F masuk aplikasi dari halaman, termasuk
  //   intent B persis jalur alpha.13. Jadi format intent +
  //   package di HP itu beres; yang beda konteksnya: tombol
  //   halaman dinavigasikan browser dari tap user di document,
  //   sedangkan tombol notifikasi dijalankan service worker
  //   yang tidak punya document/user gesture halaman, dan
  //   Chrome membatasi clients.openWindow ke skema
  //   kustom/intent dari SW. Perbaikannya bukan format baru:
  //   tombol WA notifikasi membuka halaman internal
  //   /wa-forward?text=… (waForwardUrl di atas), halaman itu
  //   awalnya mencoba intent B sekali saat load dan
  //   menyediakan tombol besar manual (href intent persis
  //   varian B) + Web Share API. Tombol Sites tetap intent
  //   alpha.13 yang terbukti.
  // - alpha.16: user minta halaman forward berhenti di situ
  //   saja di mobile — jangan auto masuk WhatsApp, dia yang
  //   manual tap tombol besarnya. Auto-intent saat load
  //   dicabut di semua platform; tombol besar + share tetap,
  //   notifikasi + tombol Sites tidak berubah.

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

  // Firefox Android tidak menangani intent:// seandal Chrome
  // (skema intent itu jalur Chrome), jadi Android ber-UA
  // Firefox tetap deeplink whatsapp:// + timer fallback.
  // Android lain (Chrome, PWA Chrome, browser Chromium lain)
  // memakai intent lengkap.
  function isFirefoxAndroid(env) {
    var nav = env || (typeof navigator !== 'undefined' ? navigator : null);
    if (!nav) return false;
    var ua = String(nav.userAgent || '');
    return /Android/i.test(ua) && /Firefox\//i.test(ua);
  }

  // Jalur intent = Android non-Firefox (Chrome/PWA/Chromium).
  // Satu-satunya penentu yang dipakai href tombol, handler
  // klik, armWaFallback, dan openWa, supaya tidak ada jalur
  // yang diam-diam memasang timer di atas intent (alpha.13).
  function waUsesIntent(env) {
    return platformOf(env) === 'android' && !isFirefoxAndroid(env);
  }

  // Info perangkat buat halaman diagnostik /wa-test: yang
  // terbaca halaman saja (UA, platform tebakan, standalone PWA
  // atau browser, navigator.share tersedia atau tidak, secure
  // context). env suntikan buat tes: navigator-like +
  // {standalone, secureContext}; di browser halaman mengisi
  // standalone dari matchMedia('(display-mode: standalone)')
  // / navigator.standalone. Tidak ada yang dikirim ke server.
  function waDeviceInfo(env) {
    var nav = env || (typeof navigator !== 'undefined' ? navigator : null);
    if (!nav) {
      return { userAgent: '', platform: 'desktop', standalone: false,
        share: false, canShare: false, secureContext: false };
    }
    return {
      userAgent: String(nav.userAgent || ''),
      platform: platformOf(nav),
      standalone: nav.standalone === true,
      share: typeof nav.share === 'function',
      canShare: typeof nav.canShare === 'function',
      secureContext: nav.secureContext === true,
    };
  }

  // URL yang dipasang sebagai href tombol per platform, selalu
  // dinavigasikan browser sendiri dari tap user tanpa intersep
  // JS: Android Chrome/PWA intent lengkap, Firefox Android +
  // iOS/mobile lain deeplink whatsapp://, desktop wa.me.
  function waShareUrl(text, env) {
    if (waUsesIntent(env)) return waIntentUrl(text);
    if (platformOf(env) !== 'desktop') return waDeepUrl(text);
    return waUrl(text);
  }

  // Fallback wa.me buat deeplink whatsapp:// mobile SAJA
  // (Firefox Android/iOS). Jalur utama tombol di halaman BUKAN
  // openWa: href anchor (intent lengkap di Android Chrome/PWA,
  // whatsapp:// di Firefox Android/iOS) dinavigasikan browser
  // sendiri dari tap user (gesture asli, user activation utuh
  // — ini yang gagal di alpha.10, lihat catatan di atas), dan
  // handler klik memanggil armWaFallback() TANPA
  // preventDefault hanya di jalur whatsapp://. Di jalur intent
  // armWaFallback adalah NO-OP tanpa timer/listener (alpha.13):
  // browser_fallback_url bawaan Chrome sudah menangani
  // aplikasi tidak ada, timer JS cuma balapan menavigasi ke
  // wa.me sebelum aplikasi kebuka (gejala alpha.12). Arm
  // memasang timer singkat + listener visibilitychange/pagehide:
  // - halaman jadi hidden/pagehide (aplikasi kebuka) -> fallback
  //   dibatalkan permanen, walau user balik ke browser sebelum
  //   timer habis wa.me tidak ikut kebuka;
  // - halaman tetap terlihat sampai timer habis -> aplikasi
  //   dianggap tidak ada/gagal, wa.me dibuka;
  // - timer terlambat jauh (tab ter-throttle di background lalu
  //   user balik) -> tidak membuka fallback: itu tanda aplikasi
  //   sempat kebuka walau sinyal hidden terlewat.
  // Hanya satu arm aktif: arm baru membatalkan arm lama, jadi
  // tap beruntun tidak menumpuk timer/fallback dobel.
  // opts suntikan buat tes: {navigate, document, window,
  // setTimeout, clearTimeout, now, fallbackMs}.
  var FALLBACK_MS = 1500;
  var activeArm = null;
  function armWaFallback(text, opts) {
    opts = opts || {};
    if (activeArm) activeArm.cancel();
    var web = waUrl(text);
    var win = opts.window ||
      (typeof window !== 'undefined' ? window : null);
    var doc = opts.document ||
      (typeof document !== 'undefined' ? document : null);
    var navigate = opts.navigate || function (url) {
      if (win && win.location) win.location.href = url;
    };
    // Jalur intent: JANGAN pasang timer/listener apa pun.
    // Chrome yang menangani intent + browser_fallback_url
    // sendiri. failNow hanya buat penolakan sinkron jalur
    // programatik openWa (bukan timer, tidak balapan).
    var usesIntent = opts.platform
      ? opts.platform === 'android' && !isFirefoxAndroid(opts.env)
      : waUsesIntent(opts.env);
    if (usesIntent) {
      return {
        mode: 'intent', url: waIntentUrl(text), fallbackUrl: web,
        cancel: function () {},
        failNow: function () { navigate(web); },
      };
    }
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
      if (activeArm === handle) activeArm = null;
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

    var handle = {
      mode: 'armed', url: waShareUrl(text, opts.env),
      fallbackUrl: web,
      cancel: function () {
        if (timer !== null) clearT(timer);
        timer = null;
        cleanup();
      },
      // Navigasi deeplink ditolak sinkron (jalur openWa): langsung
      // fallback sekarang, jangan tunggu timer.
      failNow: function () {
        if (timer !== null) clearT(timer);
        timer = null;
        cleanup();
        navigate(web);
      },
    };

    // Listener dipasang sebelum anchor sempat dinavigasikan
    // browser: pindah ke aplikasi bisa lebih cepat daripada
    // baris berikutnya sempat jalan.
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
    activeArm = handle;
    return handle;
  }

  // Buka share WhatsApp secara programatik (bukan jalur tombol
  // halaman — tombol memakai href anchor, lihat di atas).
  // Desktop: langsung wa.me. Android Chrome/PWA: navigasi
  // intent lengkap TANPA timer fallback (arm no-op alpha.13,
  // Chrome + browser_fallback_url yang menangani). Firefox
  // Android/iOS: arm timer fallback lalu navigasi whatsapp://.
  // Penolakan sinkron langsung fallback wa.me tanpa timer.
  // opts suntikan buat tes: {env, platform, navigate, document,
  // window, setTimeout, clearTimeout, now, fallbackMs}.
  function openWa(text, opts) {
    opts = opts || {};
    var platform = opts.platform || platformOf(opts.env);
    var web = waUrl(text);
    var win = opts.window ||
      (typeof window !== 'undefined' ? window : null);
    var navigate = opts.navigate || function (url) {
      if (win && win.location) win.location.href = url;
    };
    var noop = function () {};

    if (platform === 'desktop') {
      navigate(web);
      return { platform: platform, mode: 'web', url: web,
        fallbackUrl: web, cancel: noop };
    }
    var deep = platform === 'android' && !isFirefoxAndroid(opts.env)
      ? waIntentUrl(text) : waDeepUrl(text);
    var arm = armWaFallback(text, opts);
    try {
      navigate(deep);
    } catch (_) {
      arm.failNow();
    }
    return { platform: platform, mode: 'app', url: deep,
      fallbackUrl: web, cancel: arm.cancel };
  }

  return {
    MAX_WA_TEXT: MAX_WA_TEXT,
    FALLBACK_MS: FALLBACK_MS,
    validWaText: validWaText,
    waForwardUrl: waForwardUrl,
    hostOf: hostOf,
    wibClock: wibClock,
    WA_TEMPLATE_KEYS: WA_TEMPLATE_KEYS,
    WA_PLACEHOLDERS: WA_PLACEHOLDERS,
    WA_DEFAULT_TEMPLATES: WA_DEFAULT_TEMPLATES,
    unknownPlaceholders: unknownPlaceholders,
    validateWaTemplate: validateWaTemplate,
    sanitizeWaTemplates: sanitizeWaTemplates,
    renderWaTemplate: renderWaTemplate,
    waTemplateSample: waTemplateSample,
    waText: waText,
    waAggregateText: waAggregateText,
    waUrl: waUrl,
    waDeepUrl: waDeepUrl,
    waIntentUrl: waIntentUrl,
    waTestVariants: waTestVariants,
    waDeviceInfo: waDeviceInfo,
    isFirefoxAndroid: isFirefoxAndroid,
    waUsesIntent: waUsesIntent,
    armWaFallback: armWaFallback,
    platformOf: platformOf,
    waShareUrl: waShareUrl,
    openWa: openWa,
  };
});
