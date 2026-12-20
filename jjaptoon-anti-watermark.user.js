// ==UserScript==
// @name         JJaptoon Anti-Watermark
// @namespace    agora.local
// @version      3.9.3
// @description  Remove the Jjaptoon reader watermark. v3.8: clean bytes come from /api/file/visitsign-signed originals (the raw host + reader signature now serves the same watermarked WebP as /_reader). v3.9: opt-in best-effort pixel patch for titles whose SOURCE files carry a third-party text block baked in (e.g. bottom-right "아지툰소설 novelagit.xyz"). v3.9.1: the patch toggle button is removed (it collided with the downloader panel) — the patch is now controlled solely by the downloader panel's checkbox; this shim polls that per-title flag and re-applies it. v3.9.2: the patch box is now badge-aware — it targets the exact 짭툰.com badge footprint per raw width (690→172×169, 720→175×170, 760→190×190, bottom-right anchor) instead of a blind 45%×10% corner. v3.9.3: lighter patch — 1x mild blur instead of 2x pyramid, feather 16px instead of 48px, sampling from a wider area — result jauh lebih halus, jauh lebih sedikit blur mencolok. Install BOTH this script and jjaptoon-anti-watermark-core.user.js (core v3.8.2+ recommended).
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

  const VERSION = '3.9.2';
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

  // ---------- patch hulu: watermark pihak ketiga yang TERBAKAR di file sumber ----------
  // Beberapa judul di-scrape dari situs hulu yang membakar blok teksnya sendiri
  // (mis. "아지툰소설 novelagit.xyz" di kanan-bawah) ke dalam JPEG aslinya — tak ada
  // jalur URL manapun yang bisa menghapusnya (visitsign hanya menandatangani file
  // yang ada di manifest bab). Patch ini (OPT-IN per judul) mengisi sudut
  // kanan-bawah dengan salinan blur dari strip bersih tepat di atasnya, sehingga
  // teks tertutup. Best effort: halus pada adegan gelap, bisa terlihat sebagai
  // blur pada adegan ramai.
  // Template badge 짭툰.com (watermark situs) — ukuran per lebar raw yang
  // diberikan user; posisi selalu pojok kanan-bawah. Patch menutupi kotak
  // badge + pad kecil agar teks hulu yang menempel ikut tertutup.
  const BADGE_TPL = [
    { w: 690, bw: 172, bh: 169 },
    { w: 720, bw: 175, bh: 170 },
    { w: 760, bw: 190, bh: 190 },
  ];
  const BADGE_PAD_TOP = 32;      // px di atas badge (menutup teks hulu)
  const BADGE_PAD_LEFT = 40;     // px di kiri badge (menutup teks hulu)
  const BADGE_PAD_RIGHT = 6;     // overhang ke kanan agar feather menutupi penuh
  const BADGE_PAD_BOTTOM = 6;    // overhang ke bawah agar feather menutupi penuh
  const BADGE_ANCHOR_R = 0.012;  // margin badge dari tepi kanan (proporsional W)
  const BADGE_ANCHOR_B = 0.006; // margin badge dari tepi bawah (proporsional H)
  const PATCH_FEATHER = 48;     // px feather di tepi internal (atas & kiri)

  // Kotak patch dari template badge: entri terdekat per lebar raw, badge
  // diskala ke lebar aktual, dipas ke pojok kanan-bawah, + pad atas/kiri.
  function badgeBox(W, H) {
    let t = BADGE_TPL[0];
    for (const e of BADGE_TPL) if (Math.abs(e.w - W) < Math.abs(t.w - W)) t = e;
    const s = W / t.w;
    const bw = Math.max(48, Math.round(t.bw * s));
    const bh = Math.max(16, Math.round(t.bh * s));
    const boxW = bw + BADGE_PAD_LEFT + BADGE_PAD_RIGHT;
    const boxH = bh + BADGE_PAD_TOP + BADGE_PAD_BOTTOM;
    const ar = Math.round(W * BADGE_ANCHOR_R);
    const ab = Math.round(H * BADGE_ANCHOR_B);
    // kotak dipas ke pojok kanan-bawah (margin badge ar/ab), overhang pad
    // kanan/bawah agar feather menutupi badge penuh
    return {
      px: Math.max(0, W - ar - bw - BADGE_PAD_LEFT),
      py: Math.max(0, H - ab - bh - BADGE_PAD_TOP),
      bw: boxW,
      bh: boxH
    };
  }
  const PATCH_JPEG_QUALITY = 0.92;

  function patchFlagKey() {
    const m = location.pathname.match(/^\/reader\/(\d+)/);
    return m ? 'jjnowm-upwpatch-' + m[1] : null;
  }
  function patchOn() {
    const k = patchFlagKey();
    if (!k) return false;
    try { return localStorage.getItem(k) === '1'; } catch (e) { return false; }
  }

  // (flag ditulis oleh checkbox panel downloader; shim hanya membacanya)

  function decodeImageBytes(bytes, mime) {
    const blob = new Blob([bytes], { type: mime || 'image/jpeg' });
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(blob).catch(() => {
        const url = URL.createObjectURL(blob);
        return new Promise((res, rej) => {
          const img = new Image();
          img.onload = () => res(img);
          img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('decode gagal')); };
          img.src = url;
          setTimeout(() => URL.revokeObjectURL(url), 30000);
        });
      });
    }
    const url = URL.createObjectURL(blob);
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('decode gagal')); };
      img.src = url;
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    });
  }

  function patchCorner(src) {
    const W = src.width, H = src.height;
    const out = document.createElement('canvas');
    out.width = W; out.height = H;
    out.getContext('2d').drawImage(src, 0, 0);

    const bb = badgeBox(W, H);
    const pw = bb.bw, ph = bb.bh;
    if (pw < 40 || ph < 12) { if (src.close) src.close(); return out; }
    const px = bb.px, py = bb.py;

    // Ambil strip dari area lebih luas di sekitar badge (bukan hanya langsung di atas),
    // agar tekstur lebih variatif dan hasil kurang "patterned".
    // strip: dari (px, py - ph - extra) ke (px + pw, py - ph), extra = 20px tambahan bawah strip.
    const EXTRA = 20;
    const stripTop = Math.max(0, py - ph - EXTRA);
    const stripH = ph + EXTRA;
    const stripW = pw;

    // tile = strip diambil, dibalik vertikal (tekstur nyambung di seam)
    const tile = document.createElement('canvas');
    tile.width = stripW; tile.height = stripH;
    const tc = tile.getContext('2d');
    tc.save();
    tc.translate(0, stripH);
    tc.scale(1, -1);
    // gambil strip dari halaman asli: kiri = px, top = stripTop, lebar = stripW
    tc.drawImage(src, px, stripTop, stripW, stripH, 0, 0, stripW, stripH);
    tc.restore();
    // blur 1 pass mild (downscale 1/4 -> upscale) — lebih ringan dari pyramid 2x
    const small = document.createElement('canvas');
    small.width = Math.max(2, stripW >> 2);
    small.height = Math.max(2, stripH >> 2);
    small.getContext('2d').imageSmoothingEnabled = true;
    small.getContext('2d').imageSmoothingQuality = 'medium';
    small.getContext('2d').drawImage(tile, 0, 0, small.width, small.height);
    tc.imageSmoothingEnabled = true;
    tc.imageSmoothingQuality = 'high';
    tc.drawImage(small, 0, 0, stripW, stripH, 0, 0, stripW, stripH);
    // catatan: kita hanya butuh area ph x pw, jadi crop ke bawah ph saja
    const tileCrop = document.createElement('canvas');
    tileCrop.width = pw; tileCrop.height = ph;
    const tcc = tileCrop.getContext('2d');
    tcc.drawImage(tile, 0, 0, pw, ph, 0, 0, pw, ph);

    // feather lebih rapat: 16px di semua 4 tepi (biasanya cukup utk menyambungkan
    // ke area di sekitar badge tanpa terlalu mencolok di adegan terang).
    const F = 16;
    if (F > 1) {
      const mask = document.createElement('canvas');
      mask.width = pw; mask.height = ph;
      const mc = mask.getContext('2d');
      mc.fillStyle = '#000';
      // kotak hitam di center, feather ke tepi
      mc.fillRect(F, F, pw - F * 2, ph - F * 2);
      // gradient feather ke 4 tepi
      // atas
      let g = mc.createLinearGradient(0, 0, 0, F);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,1)');
      mc.fillStyle = g;
      mc.fillRect(0, 0, pw, F);
      // bawah
      g = mc.createLinearGradient(0, ph - F, 0, ph);
      g.addColorStop(0, 'rgba(0,0,0,1)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      mc.fillStyle = g;
      mc.fillRect(0, ph - F, pw, F);
      // kiri
      g = mc.createLinearGradient(0, 0, F, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,1)');
      mc.fillStyle = g;
      mc.fillRect(0, 0, F, ph);
      // kanan
      g = mc.createLinearGradient(pw - F, 0, pw, 0);
      g.addColorStop(0, 'rgba(0,0,0,1)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      mc.fillStyle = g;
      mc.fillRect(pw - F, 0, F, ph);
      tcc.globalCompositeOperation = 'destination-in';
      tcc.drawImage(mask, 0, 0);
      tcc.globalCompositeOperation = 'source-over';
    }
    out.getContext('2d').drawImage(tileCrop, px, py);
    if (src.close) src.close();
    return out;
  }

  // byte bersih (dari core) -> byte siap tampil; bila flag hulu ON, patch dulu.
  // Kegagalan patch TIDAK memblokir: byte bersih (tanpa logo Jjaptoon) tetap dipakai.
  async function maybePatch(buf) {
    if (!patchOn()) return buf;
    try {
      const src = await decodeImageBytes(buf, mimeFor(buf));
      const canvas = patchCorner(src);
      const isPng = mimeFor(buf).indexOf('image/png') === 0;
      const blob = await new Promise((res) => canvas.toBlob(res, isPng ? 'image/png' : 'image/jpeg', PATCH_JPEG_QUALITY));
      if (!blob) throw new Error('toBlob gagal');
      log('patch hulu diterapkan');
      return blob.arrayBuffer();
    } catch (e) {
      log('patch hulu gagal, pakai byte bersih tanpa patch', e && e.message);
      return Promise.resolve(buf);
    }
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
                async (buf) => { perKeyFail.set(key, 0); return buildResponse(await maybePatch(buf)); },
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
  const imgSwaps = new WeakMap();   // img -> {n, blob, blobKey, pending, raw}
  let lastSwapped = null;           // {img, st} — gambar terakhir yang di-swap (untuk toggle patch)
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
      async (buf) => {
        const s2 = imgSwaps.get(img);
        if (s2 !== st) return;
        st.pending = false;
        st.raw = buf;                        // byte bersih pra-patch (untuk toggle ulang)
        lastSwapped = { img, st };
        const out = await maybePatch(buf);
        const url = URL.createObjectURL(new Blob([out], { type: mimeFor(out) }));
        if (st.blob) { try { URL.revokeObjectURL(st.blob); } catch (e) {} }
        st.blob = url;
        img.removeAttribute('srcset');      // variant /_reader tak lagi relevan; src blob = asli utuh
        img.removeAttribute('crossorigin'); // blob: same-origin, tak perlu CORS
        img.src = url;
        log('swap img (visitsign)' + (patchOn() ? ' + patch hulu' : ''), key.slice(0, 80));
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
  // ---------- patch hulu: mengikuti flag dari checkbox panel downloader ----------
  // Kontrol satu-satunya: checkbox "Perbaiki watermark hulu" di panel downloader
  // (localStorage per judul, sama persis dengan yang ditulis shim). Shim mem-poll
  // flag tiap 3 dtk: bila berubah ON, cache gambar situs dibersihkan (reader
  // re-fetch -> swap + patch), dan <img> yang sudah ter-swap di-patch ulang.
  let patchPolling = false;
  let patchState = patchOn();
  function startPatchPolling() {
    if (patchPolling) return;
    patchPolling = true;
    setInterval(() => {
      let now;
      try { now = patchOn(); } catch (e) { return; }
      if (now === patchState) return;
      patchState = now;
      log(now ? 'flag patch hulu ON (dari panel downloader) — cache gambar situs dibersihkan, reader re-fetch'
              : 'flag patch hulu OFF');
      if (now) { try { idbDelete('cartoon-img-cache'); } catch (e) {} }
      if (lastSwapped && lastSwapped.st.raw) {
        const img = lastSwapped.img, st = lastSwapped.st;
        const doIt = now ? maybePatch(st.raw) : Promise.resolve(st.raw);
        doIt.then((buf) => {
          if (imgSwaps.get(img) !== st || !buf) return;
          const old = st.blob;
          st.blob = URL.createObjectURL(new Blob([buf], { type: mimeFor(buf) }));
          img.removeAttribute('srcset');
          img.removeAttribute('crossorigin');
          img.src = st.blob;
          if (old) { try { URL.revokeObjectURL(old); } catch (e) {} }
          log(now ? 'patch hulu diterapkan ke gambar terakhir' : 'gambar terakhir dikembalikan ke byte bersih (tanpa patch)');
        }).catch(() => {});
      }
    }, 3000);
  }

  const start = () => { startImgWatch(); startPatchPolling(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();

  log('shim v' + VERSION + ' aktif (perlu core v3.8.0+ agar byte bersih terkirim; patch hulu opt-in via checkbox panel downloader)');
})();
