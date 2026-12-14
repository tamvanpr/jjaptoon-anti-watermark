// ==UserScript==
// @name         JJaptoon Anti-Watermark
// @namespace    agora.local
// @version      3.8.0
// @description  Remove the Jjaptoon reader watermark. v3.8: the raw CDN host served with the reader signature now returns the same watermarked WebP as /_reader (verified live 2026-12-14), so clean bytes are obtained from /api/file/visitsign-signed URLs (original JPEGs, no Jjaptoon logo) delivered by the companion core script (isolated context: visitsign signing + GM_xmlhttpRequest). This shim (page context) intercepts watermarked /_reader fetches and SSR <img> tags and substitutes the clean bytes. Note: some titles carry a third-party watermark baked into the source files themselves — no URL path can remove that. Install BOTH this script and jjaptoon-anti-watermark-core.user.js (core v3.8.0+ required).
// @author       kamu
// @homepageURL  https://github.com/tamvanpr/jjaptoon-anti-watermark
// @updateURL    https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark.user.js
// @downloadURL  https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark.user.js
// @match        https://prod.jjaptoon009.com/*
// @match        https://prod.jjaptoon010.com/*
// @match        https://prod.jjaptoon011.com/*
// @match        https://prod.jjaptoon012.com/*
// @match        https://prod.jjaptoon013.com/*
// @match        https://prod.jjaptoon014.com/*
// @include      /^https?:\/\/([a-z0-9-]+\.)*jjaptoon\d*\.[a-z]+\/.*$/
// @run-at       document-start
// @grant        none
// @license      MIT
// ==/UserScript==
(function () {
  'use strict';

  if (window.__jjNowmShim) return; // cegah dobel inject skrip yang sama
  window.__jjNowmShim = true;

  const VERSION = '3.8.0';
  const TAG = '[jjaptoon-nowm]';
  const CORE_TIMEOUT = 25000;   // ms, tunggu balasan core (sign + fetch)
  const MAX_FAIL = 6;           // core gagal beruntun -> jeda sementara
  const PAUSE_MS = 60000;
  const PER_PATH_MAX = 3;       // key yang sama gagal 3x -> blacklist sesi ini
  const IMG_MAX_SWAP = 3;

  const RAW_HOST_RE = /image-[a-z0-9-]+\.jjaptoon\.net/i;
  const PROD_OBJ_RE = /^\/prod-obj\/cartoon\/upload\/.+?\.(?:jpg|jpeg|png|webp|bmp|gif|avif)$/i;
  const AMZ_RE = /[?&]X-Amz-Signature=/;
  // /_reader/{w}[/r2][/info|tile/{n}][r2?]/prod-obj/...
  const READER_RE = /^\/_reader\/\d+(?:\/r2)?(?:\/(info|tile\/\d+))?(?:\/r2)?(\/prod-obj\/.*)$/;

  let coreAlive = false;
  let coreVersion = '';
  let coreKeyWarned = false;
  let failStreak = 0;
  let failPausedUntil = 0;
  const perKeyFail = new Map(); // key visitsign -> jumlah gagal
  const counts = new Map();     // rawPath -> jumlah tile (dari /info)
  const pending = new Map();    // id -> {resolve, reject, t}
  let seq = 0;

  const log = (...a) => { try { console.log(TAG, ...a); } catch (e) {} };

  // ---------- versi core: hanya core v3.8+ yang bisa signing visitsign ----------
  function coreSupportsKeys() {
    const m = /^(\d+)\.(\d+)/.exec(coreVersion || '');
    if (!m) return false;
    const major = Number(m[1]), minor = Number(m[2]);
    return major > 3 || (major === 3 && minor >= 8);
  }
  function coreReady() {
    return coreAlive && coreSupportsKeys() && Date.now() > failPausedUntil;
  }

  // ---------- key visitsign dari hasil klasifikasi ----------
  // rawPath: /prod-obj/cartoon/upload/… (ter-encode) -> "cartoon/upload/…" (ter-decode),
  // bentuk persis yang dipakai situs untuk /api/file/visitsign.
  function keyFor(cls) {
    let p = cls.rawPath;
    try { p = decodeURIComponent(p); } catch (e) { /* pakai bentuk encoded apa adanya */ }
    return p.replace(/^\/prod-obj\//, '');
  }

  // ---------- klasifikasi URL fetch ----------
  function classifyFetch(urlStr, origin) {
    let u;
    try { u = new URL(urlStr, location.href); } catch (e) { return null; }
    const p = u.pathname;
    if (p.startsWith('/_reader/')) {
      const m = p.match(READER_RE);
      if (!m) return null;
      const rawPath = m[2];
      if (!PROD_OBJ_RE.test(rawPath)) return null; // bukan asset S3
      if (!AMZ_RE.test(u.search)) return null;     // tak bertanda tangan
      const kind = m[1]; // 'info' | 'tile/N' | undefined
      if (kind === 'info') return { type: 'info', rawPath, url: u };
      const tileM = kind ? kind.match(/^tile\/(\d+)$/) : null;
      const tileN = tileM ? Number(tileM[1]) : 0;
      // slice multi-tile tak bisa diganti gambar utuh -> lewatkan
      if (tileN > 0) {
        const c = counts.get(rawPath);
        if (c && c > 1) return null;
      }
      return { type: tileN === 0 ? 'full' : 'tile', rawPath, url: u };
    }
    // fetch lintas-origin langsung ke host raw (fallback mentah situs)
    if (origin && u.origin !== origin && RAW_HOST_RE.test(u.hostname)) {
      if (PROD_OBJ_RE.test(p) && AMZ_RE.test(u.search)) {
        return { type: 'rawDirect', rawPath: p, url: u };
      }
    }
    return null;
  }

  // ---------- balas dari core ----------
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return; // hanya frame yang sama
    const d = ev && ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.__jj === 3) { // pong
      const hadKeys = coreSupportsKeys();
      if (!coreAlive) log('core v' + (d.v || '?') + ' terdeteksi — swap aktif');
      coreAlive = true;
      coreVersion = d.v || '';
      if (!hadKeys && coreSupportsKeys()) {
        // core (baru) baru datang: coba lagi <img> yang ter-render sebelum core siap
        try { watchImgs(); } catch (e) {}
      }
      return;
    }
    if (d.__jj !== 2) return;
    const h = pending.get(d.id);
    if (!h) return;
    pending.delete(d.id);
    clearTimeout(h.t);
    if (d.ok && d.buf instanceof ArrayBuffer) {
      failStreak = 0;
      h.resolve(d.buf);
    } else {
      failStreak++;
      if (failStreak >= MAX_FAIL) {
        failPausedUntil = Date.now() + PAUSE_MS;
        failStreak = 0;
        log('core gagal ' + MAX_FAIL + 'x beruntun — jeda ' + PAUSE_MS / 1000 + ' dtk (situs tetap jalan, watermarked)');
      }
      const e = new Error('core HTTP ' + (d.status || 0));
      e.status = d.status || 0;
      h.reject(e);
    }
  }, false);

  // Core v3.8+: kirim key, core yang signing visitsign + fetch byte bersih.
  function coreFetchKey(key, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const t = setTimeout(() => {
        pending.delete(id);
        const e = new Error('core timeout');
        e.status = 0;
        reject(e);
      }, timeoutMs || CORE_TIMEOUT);
      pending.set(id, { resolve, reject, t });
      try { window.postMessage({ __jj: 1, id, key }, '*'); }
      catch (e) { clearTimeout(t); pending.delete(id); reject(e); }
    });
  }

  // ---------- bangun Response bersih ----------
  function mimeFor(buf) {
    const b = new Uint8Array(buf);
    if (b[0] === 0xFF && b[1] === 0xD8) return 'image/jpeg';
    if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return 'image/webp';
    if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
    return 'application/octet-stream';
  }
  function buildResponse(buf) {
    return new Response(buf, {
      status: 200,
      statusText: 'OK',
      headers: { 'Content-Type': mimeFor(buf), 'Cache-Control': 'no-store' }
    });
  }

  // ---------- wrap fetch ----------
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  if (origFetch) {
    window.fetch = function (input, init) {
      try {
        const method = init && init.method ? String(init.method)
          : (input && input instanceof Request ? input.method : 'get');
        const isGet = method.toLowerCase() === 'get';
        const urlStr = typeof input === 'string' ? input
          : (input instanceof Request ? input.url : String(input));
        if (isGet) {
          const cls = classifyFetch(urlStr, location.origin);
          if (cls) {
            if (cls.type === 'info') {
              // JSON metadata: biarkan, tapi catat jumlah tile per path
              const p = origFetch(input, init);
              p.then((r) => {
                try {
                  r.clone().json().then((j) => {
                    const c = j && Number(j.count);
                    if (Number.isSafeInteger(c) && c > 0) {
                      if (c > 1) counts.set(cls.rawPath, c);
                      else counts.delete(cls.rawPath);
                    }
                  }).catch(() => {});
                } catch (e) {}
              }).catch(() => {});
              return p;
            }
            if (coreReady()) {
              const key = keyFor(cls);
              if ((perKeyFail.get(key) || 0) >= PER_PATH_MAX) {
                return origFetch(input, init); // blacklist key ini sesi ini
              }
              log('swap visitsign', cls.type, key.slice(0, 80));
              const p = coreFetchKey(key, CORE_TIMEOUT).then(
                (buf) => { perKeyFail.set(key, 0); return buildResponse(buf); },
                () => {
                  const n = (perKeyFail.get(key) || 0) + 1;
                  perKeyFail.set(key, n);
                  log('swap gagal, pakai respons asli (watermarked)', key.slice(0, 60));
                  return origFetch(input, init); // fallback: situs tetap jalan
                }
              );
              return p;
            }
            if (coreAlive && !coreSupportsKeys() && !coreKeyWarned) {
              coreKeyWarned = true;
              log('core v' + (coreVersion || '?') + ' terlalu lama — update core ke v3.8.0+ (swap nonaktif, situs tetap jalan)');
            }
          }
        }
      } catch (e) { log('wrap error', e && e.message); }
      return origFetch(input, init);
    };
    log('fetch di-wrap, menunggu core…');
  } else {
    log('window.fetch belum ada di document-start (tidak biasa)');
  }

  // ---------- hapus cache gambar IndexedDB situs (blob watermarked lama) ----------
  // Pipeline reader MENGECEK CACHE IDB SEBELUM fetch: jika ada entri lama (dari
  // kunjungan pra-fix), gambar ditampilkan tanpa lewat fetch sama sekali ->
  // swap tak sempat berjalan. Hapus DB-nya di document-start; situs membukanya
  // on-demand setelah skrip jalan. Setelah swap aktif, entri baru berisi byte
  // bersih, sehingga cache-nya aman lagi.
  const IDB_KNOWN = ['cartoon-img-cache'];
  function idbDelete(name) {
    return new Promise((res) => {
      try {
        const rq = indexedDB.deleteDatabase(name);
        rq.onsuccess = () => { log('IDB cache dihapus:', name); res(true); };
        rq.onblocked = () => { log('IDB delete tertahan (tab lain masih buka situs?):', name); res(false); }
        rq.onerror = () => res(false);
      } catch (e) { res(false); }
    });
  }
  if ('indexedDB' in window && indexedDB.deleteDatabase) {
    (async () => {
      for (const n of IDB_KNOWN) await idbDelete(n);
      if (typeof indexedDB.databases === 'function') {
        try {
          const dbs = await indexedDB.databases();
          for (const d of dbs) {
            if (!d || !d.name || IDB_KNOWN.indexOf(d.name) !== -1) continue;
            if (/cartoon|watermark|img-?cache/i.test(d.name)) await idbDelete(d.name);
          }
        } catch (e) {}
      }
    })();
  }

  // ---------- ping core ----------
  const ping = () => { try { window.postMessage({ __jj: 0, v: VERSION }, '*'); } catch (e) {} };
  ping();
  let pings = 0;
  const fastPing = setInterval(() => { ping(); if (++pings >= 10) clearInterval(fastPing); }, 1000);
  setInterval(ping, 10000);

  // ---------- overlay watermark DOM ----------
  function injectHideStyle() {
    const el = document.createElement('style');
    el.textContent = '.reader-watermark{display:none!important}';
    (document.head || document.documentElement).appendChild(el);
  }
  if (document.head || document.readyState !== 'loading') injectHideStyle();
  else document.addEventListener('DOMContentLoaded', injectHideStyle, { once: true });

  // ---------- <img> SSR: halaman pertama inline + <img> /_reader bertanda tangan ----------
  // v3.8: byte bersih TIDAK bisa lagi diambil dengan menukar host pada URL reader
  // (host raw + signature reader = WebP watermarked yang sama). Sekarang: minta
  // core signing visitsign per key, lalu tampilkan byte asli (JPEG) sebagai blob:.
  // Halaman pertama di-inline sebagai data: webp watermarked; key-nya dipetakan
  // dari <link rel=preload> SSR (URL /_reader/…/001.jpg yang sama).
  const imgSwaps = new WeakMap();   // img -> {n, blob, blobKey, pending}
  const preloadKeys = new Map();    // basename (001.jpg) -> key visitsign
  function buildPreloadMap() {
    try {
      const links = document.querySelectorAll('link[rel="preload"][href*="/_reader/"]');
      links.forEach((l) => {
        const cands = [l.getAttribute('href')];
        const iss = l.getAttribute('imagesrcset') || '';
        if (iss) iss.split(',').forEach((s) => cands.push(s.trim().split(/\s+/)[0]));
        cands.forEach((u) => {
          if (!u || u.indexOf('/_reader/') === -1) return;
          const cls = classifyFetch(u, location.origin);
          if (!cls || cls.type === 'info' || cls.type === 'tile') return;
          const m = u.split('?')[0].match(/\/([^\/]+)$/);
          if (m) {
            try { preloadKeys.set(decodeURIComponent(m[1]).toLowerCase(), keyFor(cls)); }
            catch (e) { preloadKeys.set(m[1].toLowerCase(), keyFor(cls)); }
          }
        });
      });
    } catch (e) {}
  }
  function inlineKeyFor(keyAttr) {
    if (!keyAttr) return null;
    let name = '';
    try { name = decodeURIComponent(keyAttr.split('/').pop()).toLowerCase(); }
    catch (e) { name = keyAttr.split('/').pop().toLowerCase(); }
    return preloadKeys.get(name) || null;
  }
  function keyForImgSrc(src) {
    if (!src || src.indexOf('/_reader/') === -1) return null;
    const cls = classifyFetch(src, location.origin);
    if (!cls || cls.type === 'info' || cls.type === 'tile') return null;
    return keyFor(cls);
  }
  function applyImgClean(img) {
    const cur = img.getAttribute('src') || '';
    if (cur.indexOf('blob:') === 0) return; // sudah diganti byte bersih (atau blob situs)
    let key = null;
    if (cur.indexOf('data:') === 0) {
      // halaman pertama (inline watermarked): key dari preload SSR
      key = inlineKeyFor(img.getAttribute('data-reader-key'));
    } else {
      key = keyForImgSrc(cur);
    }
    if (!key) return;
    let st = imgSwaps.get(img);
    if (st && st.blob) {
      if (st.blobKey === key) return; // untuk gambar ini sudah bersih
      // Node <img> dipakai ulang reader untuk halaman lain -> reset state
      try { URL.revokeObjectURL(st.blob); } catch (e) {}
      st = null;
    }
    if (!st) st = { n: 0, blob: '', blobKey: '', pending: false };
    if (st.pending) return;
    imgSwaps.set(img, st);
    if (st.n >= IMG_MAX_SWAP) return;
    if (!coreReady()) return; // core v3.8+ belum siap; observer/pong akan mencoba lagi
    st.n++;
    st.pending = true;
    st.blobKey = key;
    imgSwaps.set(img, st);
    coreFetchKey(key, CORE_TIMEOUT).then(
      (buf) => {
        const s2 = imgSwaps.get(img);
        if (s2 !== st) return;
        st.pending = false;
        const url = URL.createObjectURL(new Blob([buf], { type: mimeFor(buf) }));
        if (st.blob) { try { URL.revokeObjectURL(st.blob); } catch (e) {} }
        st.blob = url;
        img.removeAttribute('srcset');      // variant /_reader tak lagi relevan; src blob = asli utuh
        img.removeAttribute('crossorigin'); // blob: same-origin, tak perlu CORS
        img.src = url;
        log('swap img (visitsign)', key.slice(0, 80));
      },
      () => {
        const s2 = imgSwaps.get(img);
        if (s2 !== st) return;
        st.pending = false;
        st.blobKey = '';
        log('img swap gagal, pakai asli (watermarked)', key.slice(0, 60));
      }
    );
  }
  function watchImgs() {
    buildPreloadMap();
    document.querySelectorAll('img[data-reader-inline], .reader-image img, .reader img').forEach(applyImgClean);
  }
  let imgRaf = 0;
  const imgObs = new MutationObserver(() => {
    if (imgRaf) return;
    imgRaf = requestAnimationFrame(() => { imgRaf = 0; watchImgs(); });
  });
  const startImgWatch = () => {
    watchImgs();
    imgObs.observe(document.documentElement, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset', 'data-reader-key']
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startImgWatch, { once: true });
  else startImgWatch();

  log('shim v' + VERSION + ' aktif (perlu core v3.8.0+ agar byte bersih terkirim)');
})();
