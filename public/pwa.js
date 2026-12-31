// pwa.js — registrasi service worker + bar install fixed di top bar.
// Dimuat semua halaman. Bar install hanya tampil di halaman board
// (Board/Report/Sites/Summary), tidak di login/setup, tidak bila sudah
// terinstall (standalone), dan tidak lagi setelah ditutup user
// (diingat di localStorage). Tombol "Install app" memicu prompt native
// (beforeinstallprompt) bila browser menyediakannya; bila tidak, bar
// menampilkan petunjuk manual Chrome Android.
(function () {
  'use strict';

  if ('serviceWorker' in navigator) {
    addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    });
  }

  var BOARD_PATHS = ['/', '/report', '/sites', '/summary'];
  if (BOARD_PATHS.indexOf(location.pathname) === -1) return;

  var DISMISS_KEY = 'gb-install-dismissed';
  function isStandalone() {
    return (window.matchMedia &&
      window.matchMedia('(display-mode: standalone)').matches) ||
      navigator.standalone === true;
  }
  function dismissed() {
    try { return localStorage.getItem(DISMISS_KEY) === '1'; } catch (_) { return false; }
  }
  if (isStandalone() || dismissed()) return;

  var deferredPrompt = null;
  var bar = null;

  var css = [
    ':root{--gb-install-h:0px}',
    'body{padding-top:var(--gb-install-h)}',
    // Navbar sticky digeser ke bawah bar install, bukan tertutup olehnya.
    'header#hdr,header.top{top:var(--gb-install-h)}',
    '.gb-install{position:fixed;top:0;left:0;right:0;z-index:70;',
    'background:#14181f;color:#fff;box-shadow:0 2px 10px rgba(16,24,40,.25);',
    'animation:gb-install-in .3s cubic-bezier(.2,0,0,1)}',
    '@keyframes gb-install-in{from{transform:translateY(-100%)}}',
    '.gb-install-in{max-width:1280px;margin:0 auto;padding:8px 12px;',
    'display:flex;align-items:center;gap:10px;min-height:56px}',
    '.gb-install img{width:36px;height:36px;border-radius:9px;flex:none}',
    '.gb-install-txt{flex:1;min-width:0;font-size:13.5px;line-height:1.35}',
    '.gb-install-txt b{display:block;font-size:14px;letter-spacing:-.01em}',
    '.gb-install-txt span{color:#c3cad4}',
    '.gb-install-btn{flex:none;min-height:44px;padding:0 16px;border:0;',
    'border-radius:9px;background:#3346d3;color:#fff;font:inherit;',
    'font-size:14px;font-weight:600;cursor:pointer;',
    'transition:background .15s,transform .12s}',
    '.gb-install-btn:hover{background:#27379f}',
    '.gb-install-btn:active{transform:scale(.97)}',
    '.gb-install-btn[hidden]{display:none}',
    '.gb-install-x{flex:none;width:44px;height:44px;border:0;border-radius:9px;',
    'background:transparent;color:#c3cad4;font-size:18px;cursor:pointer;',
    'display:grid;place-items:center;transition:background .15s,color .15s}',
    '.gb-install-x:hover{background:rgba(255,255,255,.12);color:#fff}',
    '@media (max-width:430px){.gb-install-in{padding:8px 8px 8px 12px;gap:8px}',
    '.gb-install img{display:none}',
    '.gb-install-txt{font-size:12.5px}.gb-install-txt b{font-size:13.5px}',
    '.gb-install-btn{padding:0 12px;font-size:13.5px}}',
    '@media (prefers-reduced-motion:reduce){.gb-install{animation:none}',
    '.gb-install-btn,.gb-install-x{transition:none}}',
  ].join('');

  function setBarHeight() {
    var h = bar ? bar.offsetHeight : 0;
    document.documentElement.style.setProperty('--gb-install-h', h + 'px');
  }

  function removeBar(remember) {
    if (remember) {
      try { localStorage.setItem(DISMISS_KEY, '1'); } catch (_) {}
    }
    if (bar) bar.remove();
    bar = null;
    setBarHeight();
  }

  function buildBar() {
    if (bar || isStandalone() || dismissed()) return;
    var style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    bar = document.createElement('div');
    bar.className = 'gb-install';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Install aplikasi GitLab Board');
    bar.innerHTML =
      '<div class="gb-install-in">' +
      '<img src="/icons/icon-192.png" alt="" aria-hidden="true">' +
      '<div class="gb-install-txt"><b>Install GitLab Board</b>' +
      '<span class="gb-install-hint">Di Chrome Android: menu ⋮ → ' +
      '“Install app” / “Add to Home screen”.</span></div>' +
      '<button class="gb-install-btn" type="button" hidden>Install app</button>' +
      '<button class="gb-install-x" type="button" ' +
      'aria-label="Tutup ajakan install">✕</button>' +
      '</div>';
    document.body.appendChild(bar);
    setBarHeight();
    addEventListener('resize', setBarHeight);

    bar.querySelector('.gb-install-x').addEventListener('click', () => removeBar(true));
    bar.querySelector('.gb-install-btn').addEventListener('click', async () => {
      if (!deferredPrompt) return;
      var promptEvent = deferredPrompt;
      deferredPrompt = null;
      promptEvent.prompt();
      var choice = await promptEvent.userChoice.catch(() => null);
      if (choice && choice.outcome === 'accepted') removeBar(true);
      else updatePromptUi();
    });
    updatePromptUi();
  }

  // Prompt native tersedia -> tombol Install app + teks ajakan singkat.
  // Tidak tersedia -> tombol sembunyi, petunjuk manual yang tampil.
  function updatePromptUi() {
    if (!bar) return;
    var btn = bar.querySelector('.gb-install-btn');
    var hint = bar.querySelector('.gb-install-hint');
    if (deferredPrompt) {
      btn.hidden = false;
      hint.textContent = 'Pasang ke home screen, buka ringkasan status sekali tap.';
    } else {
      btn.hidden = true;
      hint.textContent = 'Di Chrome Android: menu ⋮ → “Install app” / ' +
        '“Add to Home screen”.';
    }
    setBarHeight();
  }

  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    buildBar();
    updatePromptUi();
  });
  addEventListener('appinstalled', () => removeBar(true));

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildBar);
  } else {
    buildBar();
  }
})();
