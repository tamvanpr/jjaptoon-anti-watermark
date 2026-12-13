// ==UserScript==
// @name         JJaptoon Anti-Watermark
// @namespace    agora.local
// @version      3.7.2
// @description  Remove the Jjaptoon reader watermark. v3.7: reader now renders images through a same-origin watermarked fetch (blob pipeline) while the clean CDN host only allows CORS from older site origins. This shim (page context) swaps watermarked /_reader fetch responses for clean bytes delivered by the companion core script (extension XHR, no CORS limit). v3.7.1: also wipes the site's persisted IndexedDB image cache (watermarked blobs from pre-fix visits, which bypass the fetch entirely). v3.7.2: SSR <img> re-host now drops the crossorigin attribute (the raw host's CORS allowlist only covers old origins, so a CORS-mode <img> would fail on new domains) and swaps the inlined first page (data: webp) via the SSR preload signed URL. Install BOTH this script and jjaptoon-anti-watermark-core.user.js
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

  const VERSION = '3.7.2';
  const TAG = '[jjaptoon-nowm]';
  const CORE_TIMEOUT = 25000;   // dtk, tunggu balasan core
  const MAX_FAIL = 6;           // core gagal beruntun -> jeda sementara
  const PAUSE_MS = 60000;
  const PER_PATH_MAX = 3;       // path raw gagal 3x -> blacklist sesi ini
  const IMG_MAX_SWAP = 3;

  const RAW_CANDIDATES = ['https://image-e9a3dae.jjaptoon.net'];
  const RAW_HOST_RE = /image-[a-z0-9-]+\.jjaptoon\.net/i;
  const PROD_OBJ_RE = /^\/prod-obj\/cartoon\/upload\/.+?\.(?:jpg|jpeg|png|webp|bmp|gif|avif)$/i;
  const AMZ_RE = /[?&]X-Amz-Signature=/;
  // /_reader/{w}[/r2][/info|tile/{n}][r2?]/prod-obj/...
  const READER_RE = /^\/_reader\/\d+(?:\/r2)?(?:\/(info|tile\/\d+))?(?:\/r2)?(\/prod-obj\/.*)$/;

  let rawHostCandidates = RAW_CANDIDATES.slice();
  let rawHostScanned = false;
  let coreAlive = false;
  let coreVersion = '';
  let failStreak = 0;
  let failPausedUntil = 0;
  const perPathFail = new Map(); // rawPath -> jumlah gagal
  const counts = new Map();      // rawPath -> jumlah tile (dari /info)
  const pending = new Map();     // id -> {resolve, reject, t}
  let seq = 0;

  const log = (...a) => { try { console.log(TAG, ...a); } catch (e) {} };

  // ---------- deteksi host raw (byte bersih) ----------
  function addHost(h, front) {
    if (!h || rawHostCandidates.includes(h)) return;
    if (front) { rawHostCandidates = [h].concat(rawHostCandidates.filter((x) => x !== h)); }
    else rawHostCandidates.push(h);
  }

  function scanHostsFromPage(force) {
    if (rawHostScanned && !force) return;
    rawHostScanned = true;
    try {
      const html = document.documentElement ? document.documentElement.outerHTML : '';
      if (!html) { rawHostScanned = false; return; }
      const grab = (re) => { const m = html.match(re); if (m) addHost(m[1], false); };
      grab(/readerImageOrigin[\\'":\s]*(https:\/\/image-[a-z0-9-]+\.jjaptoon\.net)/);
      grab(/readerImageSourceOrigin[\\'":\s]*(https:\/\/[0-9a-f]{32}\.r2\.cloudflarestorage\.com)/i);
      grab(/PIC_URL[\\'":\s,]*(https:\/\/image-[a-z0-9-]+\.jjaptoon\.net)/);
      const m2 = html.match(RAW_HOST_RE);
      if (m2) addHost('https://' + m2[0], false);
    } catch (e) {}
  }

  function rawUrlFor(cls) {
    if (cls.type === 'rawDirect') return cls.url.toString();
    const host = rawHostCandidates[0] || RAW_CANDIDATES[0];
    return host + cls.rawPath + cls.url.search;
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
      // slice multi-tile tak bisa diganti byte penuh -> lewatkan
      if (tileN > 0) {
        const c = counts.get(rawPath);
        if (c && c > 1) return null;
      }
      return { type: tileN === 0 ? 'full' : 'tile', rawPath, url: u };
    }
    // fetch lintas-origin langsung ke host raw (fallback mentah situs)
    if (origin && u.origin !== origin && RAW_HOST_RE.test(u.hostname)) {
      if (PROD_OBJ_RE.test(p) && AMZ_RE.test(u.search)) {
        addHost(u.origin, true); // host asal signature = prioritas tertinggi
        return { type: 'rawDirect', rawPath: p, url: u };
      }
    }
    return null;
  }

  // ---------- balas dari core ----------
  window.addEventListener('message', (ev) => {
    const d = ev && ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.__jj === 3) { // pong
      if (!coreAlive) log('core v' + (d.v || '?') + ' terdeteksi — swap aktif');
      coreAlive = true;
      coreVersion = d.v || '';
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

  function coreFetch(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const t = setTimeout(() => {
        pending.delete(id);
        const e = new Error('core timeout');
        e.status = 0;
        reject(e);
      }, timeoutMs || CORE_TIMEOUT);
      pending.set(id, { resolve, reject, t });
      try { window.postMessage({ __jj: 1, id, url }, '*'); }
      catch (e) { clearTimeout(t); pending.delete(id); reject(e); }
    });
  }

  // ---------- bangun Response bersih ----------
  function buildResponse(buf) {
    const b = new Uint8Array(buf);
    let ct = 'application/octet-stream';
    if (b[0] === 0xFF && b[1] === 0xD8) ct = 'image/jpeg';
    else if (b[0] === 0x89 && b[1] === 0x50) ct = 'image/png';
    else if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) ct = 'image/webp';
    else if (b[0] === 0x47 && b[1] === 0x49) ct = 'image/gif';
    return new Response(buf, {
      status: 200,
      statusText: 'OK',
      headers: { 'Content-Type': ct, 'Cache-Control': 'no-store' }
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
        if (isGet && coreAlive && Date.now() > failPausedUntil) {
          scanHostsFromPage();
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
            if (perPathFail.get(cls.rawPath) >= PER_PATH_MAX) {
              return origFetch(input, init); // blacklist path ini sesi ini
            }
            const attempt = (cls2) => {
              const raw = rawUrlFor(cls2);
              log('swap', cls2.type, raw.slice(0, 90));
              return coreFetch(raw, CORE_TIMEOUT).then(
                (buf) => buildResponse(buf),
                (err) => {
                  const st = err && err.status;
                  if ((st === 403 || st === 401 || st === 0) && rawHostCandidates.length > 1) {
                    const failed = rawHostCandidates.shift();
                    rawHostCandidates.push(failed);
                    return coreFetch(rawUrlFor(cls2), CORE_TIMEOUT).then(
                      (buf2) => buildResponse(buf2),
                      () => null // ke fallback
                    );
                  }
                  return null; // ke fallback
                }
              );
            };
            const p = attempt(cls).then((resp) => {
              if (resp) { perPathFail.set(cls.rawPath, 0); return resp; }
              const n = (perPathFail.get(cls.rawPath) || 0) + 1;
              perPathFail.set(cls.rawPath, n);
              log('swap gagal, pakai respons asli (watermarked)', cls.rawPath.slice(0, 60));
              return origFetch(input, init); // fallback: situs tetap jalan
            });
            return p;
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

  // ---------- img re-host (build SSR: <img> bertanda tangan + halaman pertama inline) ----------
  // Build SSR terkini merender <img src="/_reader/{w}/tile/0/…"> (S3-signed)
  // dengan crossorigin="anonymous". Host raw punya CORS-allowlist yang hanya
  // mencakup origin lama (009): di domain baru (010+) <img> raw mode-CORS
  // DIBLOK -> error -> fallback watermarked. Fix: buang atribut crossorigin
  // (mode no-cors: menampilkan gambar tak butuh CORS).
  // Halaman pertama di-inline sebagai data: webp (komposit watermarked);
  // JPEG bersihnya diambil dari URL signed di <link rel=preload> SSR.
  const imgSwaps = new WeakMap();
  const preloadRaw = new Map(); // basename (001.jpg) -> raw URL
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
            try { preloadRaw.set(decodeURIComponent(m[1]).toLowerCase(), rawUrlFor(cls)); }
            catch (e) { preloadRaw.set(m[1].toLowerCase(), rawUrlFor(cls)); }
          }
        });
      });
    } catch (e) {}
  }
  function inlineRawFor(key) {
    if (!key) return null;
    let name = '';
    try { name = decodeURIComponent(key.split('/').pop()).toLowerCase(); }
    catch (e) { name = key.split('/').pop().toLowerCase(); }
    return preloadRaw.get(name) || null;
  }
  function rehostSrc(src) {
    if (!src || src.indexOf('/_reader/') === -1) return null;
    const cls = classifyFetch(src, location.origin);
    if (!cls || cls.type === 'info' || cls.type === 'tile') return null;
    return rawUrlFor(cls);
  }
  function applyImgClean(img) {
    let src = img.getAttribute('src') || '';
    const st = imgSwaps.get(img) || { n: 0, orig: '' };
    if (src.indexOf('data:') === 0) {
      // halaman pertama (inline watermarked): ganti dengan JPEG bersih
      const raw = inlineRawFor(img.getAttribute('data-reader-key'));
      if (raw) {
        if (st.n >= IMG_MAX_SWAP) return;
        st.n++;
        st.orig = src;
        imgSwaps.set(img, st);
        const onErr = () => {
          const s2 = imgSwaps.get(img);
          if (s2 === st && st.orig) {
            img.setAttribute('crossorigin', 'anonymous');
            img.src = st.orig;
          }
        };
        img.addEventListener('error', onErr);
        img.removeAttribute('crossorigin');
        img.src = raw;
        log('swap inline ->', raw.slice(0, 80));
      }
      return;
    }
    const cleaned = rehostSrc(src);
    if (cleaned && cleaned !== src) {
      if (st.n >= IMG_MAX_SWAP) return;
      st.n++;
      st.orig = img.currentSrc || src;
      imgSwaps.set(img, st);
      const onError = () => {
        const s2 = imgSwaps.get(img);
        if (s2 === st && st.orig) {
          log('img raw gagal, kembali watermarked', st.orig.slice(0, 60));
          img.setAttribute('crossorigin', 'anonymous'); // versi asli mode-CORS
          img.src = st.orig;
        }
      };
      img.addEventListener('error', onError, { once: false });
      img.removeAttribute('crossorigin'); // host raw: mode no-cors
      img.src = cleaned;
    }
    // srcset (varian 720w/1080w)
    let ss = img.getAttribute('srcset') || '';
    if (ss.indexOf('/_reader/') !== -1) {
      const parts = ss.split(',').map((x) => {
        const bits = x.trim().split(/\s+/);
        const u = rehostSrc(bits[0]);
        if (u) bits[0] = u;
        return bits.join(' ');
      });
      img.setAttribute('srcset', parts.join(', '));
    }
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
    scanHostsFromPage(true); // HTML kini lengkap — pindai ulang config
    watchImgs();
    imgObs.observe(document.documentElement, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset']
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startImgWatch, { once: true });
  else startImgWatch();

  log('shim v' + VERSION + ' aktif (perlu skrip core agar byte bersih terkirim)');
})();
