// ==UserScript==
// @name         JJaptoon Anti-Watermark
// @namespace    agora.local
// @version      3.6.0
// @description  Remove the Jjaptoon reader watermark. v3.6: the clean-image CDN host now blocks cross-origin fetch from newer site origins (CORS), so the main path is a direct <img> re-host to the clean host (image tags are CORS-exempt), with element tracking so reader swaps back to watermarked sources are undone; the fetch-rebuild path remains for origins where CORS is allowed.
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

  if (window.__jjNoWm) return; // cegah dobel inject
  window.__jjNoWm = true;

  const DEBUG = false;
  const MAX_FAIL = 6;
  const TILE_TIMEOUT = 30000;
  const MAX_RESWAP = 3; // berapa kali reader boleh "menang" sebelum kita menyerah per-img
  // Host gambar bersih (CDN). img tag boleh cross-origin tanpa CORS; fetch tidak
  // (worker-nya membatasi origin yang diizinkan).
  const RAW_HOSTS = ['image-e9a3dae.jjaptoon.net'];

  const log = (...a) => { if (DEBUG) console.log('[jjaptoon-nowm]', ...a); };
  const warned = new Set();
  const warnOnce = (k, ...a) => { if (!warned.has(k)) { warned.add(k); console.warn('[jjaptoon-nowm]', ...a); } };

  const state = { ok: 0, fail: 0, disabled: false };
  const failed = new Set();       // URL _reader yang raw-nya terbukti gagal
  const imgTrack = new WeakMap(); // img -> { raw, orig, reswaps, done }
  const blobs = new WeakMap();
  let realFetch = null;

  let RAW_HOST = null;            // untuk img (tanpa verifikasi — img bebas CORS)
  let FETCH_OK = null;            // true/false: apakah fetch cross-origin ke host raw boleh (CORS)

  const PREFIX = /\/_reader\/\d+(?:\/r2)?(?:\/tile\/\d+)?(?:\/info)?(?=\/prod-obj\/)/;
  const TILE_RE = /\/_reader\/\d+(?:\/r2)?\/tile\/\d+(?=\/prod-obj\/)/;
  const INFO_RE = /\/_reader\/\d+(?:\/r2)?\/info(?=\/prod-obj\/)/;
  const infoFromTile = (u) => u.replace(/\/tile\/\d+(?=\/prod-obj\/)/, '/info');

  function rawPath(u) { // buang prefix /_reader/... -> path /prod-obj/...
    const m = PREFIX.exec(u);
    if (!m) return null;
    return u.slice(0, m.index) + u.slice(m.index + m[0].length);
  }

  function resolveHost() {
    if (RAW_HOST) return;
    try {
      const sc = document.getElementById('__NUXT_DATA__') || document.querySelector('script[type="application/json"]');
      const m = sc && sc.textContent.match(/https:\/\/(image-[a-z0-9-]+\.jjaptoon\.net)/i);
      if (m) { RAW_HOST = m[1]; return; }
    } catch (e) { /* pakai kandidat */ }
    RAW_HOST = RAW_HOSTS[0];
  }

  function rawUrlFor(u) { // URL bersih (host CDN) untuk URL reader apa pun
    resolveHost();
    const p = rawPath(u);
    if (!p || !RAW_HOST) return null;
    const pathOnly = p.replace(/^https?:\/\/[^/]+/, ''); // buang origin bila ada
    return 'https://' + RAW_HOST + pathOnly;
  }

  function verifyFetchCors() {
    if (FETCH_OK !== null || !realFetch) return;
    const sample = document.querySelector('img[src*="/_reader/"][src*="/prod-obj/"]');
    if (!sample) return;
    const target = rawUrlFor(sample.getAttribute('src') || sample.currentSrc || '');
    if (!target) return;
    FETCH_OK = false; // asumsikan tidak boleh sampai terbukti
    realFetch.call(window, target, { method: 'GET', credentials: 'omit' })
      .then((r) => { FETCH_OK = r.ok && !/json|html|xml|text\//i.test((r.headers.get && r.headers.get('content-type')) || 'image/*'); })
      .catch(() => { FETCH_OK = false; });
    log('CORS check host raw:', target, '->', FETCH_OK ? 'ok' : 'blocked');
  }

  // ---- <img> re-host (jalur utama, bebas CORS) --------------------------------
  function applyCssCrop(img, n, H, TH, C) {
    if (!C || C <= 1 || !H || !TH) return;
    // raw = gambar utuh; potong bagian ke-n via CSS (cover = skala ke box, crop vertikal).
    img.style.objectFit = 'cover';
    img.style.objectPosition = '0 ' + (((n * TH) / H) * 100).toFixed(4) + '%';
  }

  function rewriteImg(img, src) {
    if (state.disabled || failed.has(src)) return;
    let rec = imgTrack.get(img);
    if (!rec) {
      rec = { orig: src, reswaps: 0, done: false, busy: false };
      imgTrack.set(img, rec);
    } else if (rec.done) return;
    // elemen sama dapat URL _reader lain (halaman baru di reader) -> mulai ulang tracking
    if (src !== rec.orig && src.indexOf('/_reader/') !== -1 && !rec.busy) {
      rec.orig = src; rec.reswaps = 0; rec.done = false; rec.raw = null;
      img.removeAttribute('style'); // bersihkan crop yang lama
    }
    if (rec.done || !src || src.indexOf('/_reader/') === -1) return;
    const raw = rawUrlFor(src);
    if (!raw) return;
    rec.raw = raw;
    const doSwap = () => {
      img.setAttribute('src', raw);
      log('img re-host', src, '->', raw);
    };
    rec.busy = true;
    doSwap();
    // crop CSS hanya bila info bilang multi-tile
    getInfo(infoFromTile(src)).then((info) => {
      if (rec.done || img.getAttribute('src') !== raw) return;
      applyCssCrop(img, +TILE_RE.exec(src)[1], info.height, info.tileHeight, info.count);
    }).catch(() => {});
    rec.busy = false;
  }

  // Observer: bila reader mengganti src img yang sudah kita re-host (blob/URL lama),
  // kembalikan ke raw (maks. MAX_RESWAP kali per img, setelah itu pasrah).
  function enforceImg(img) {
    const rec = imgTrack.get(img);
    if (!rec || rec.done || !rec.raw) return;
    const cur = img.getAttribute('src') || '';
    if (cur === rec.raw) return;
    if (cur === rec.orig && !cur.startsWith('blob:')) return; // kondisi awal / reverted
    if (++rec.reswaps > MAX_RESWAP) {
      rec.done = true;
      warnOnce('reswap:' + cur.slice(0, 60), 'reader mengunci tampilan lama; img ini tetap watermarked');
      return;
    }
    log('reader menukar src, dipaksa ulang ke raw', cur, '->', rec.raw);
    img.setAttribute('src', rec.raw);
  }

  // raw gagal dimuat -> kembalikan ke URL asli (ber-watermark) agar tetap tampil.
  function revertImg(img) {
    const rec = imgTrack.get(img);
    if (!rec) return;
    rec.done = true;
    failed.add(rec.orig);
    if (img.style.objectFit) img.style.objectFit = '';
    if (img.style.objectPosition) img.style.objectPosition = '';
    img.setAttribute('src', rec.orig);
    noteFail();
    log('revert img ke URL asli', rec.orig);
  }

  document.addEventListener('error', (e) => {
    const t = e.target;
    if (!t || t.tagName !== 'IMG') return;
    const rec = imgTrack.get(t);
    if (!rec || rec.done) return;
    const cur = t.getAttribute('src') || '';
    // hanya revert bila yang gagal adalah src alternatif (raw), bukan URL asli
    if (cur && cur !== rec.orig) revertImg(t);
  }, true);
  document.addEventListener('load', (e) => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && imgTrack.has(t) && t.getAttribute('src') === imgTrack.get(t).raw) state.ok++;
  }, true);

  function noteFail() {
    state.fail++;
    if (!state.disabled && state.fail >= MAX_FAIL && state.ok === 0) {
      state.disabled = true;
      console.warn('[jjaptoon-nowm] cara bersih selalu gagal -> skrip dimatikan, situs dimuat normal.');
    }
  }

  // ---- info (tetap same-origin, selalu boleh) ---------------------------------
  const infoCache = new Map();
  function getInfo(infoUrl) {
    const key = infoUrl;
    let p = infoCache.get(key);
    if (p) return p;
    p = (realFetch || fetch).call(window, infoUrl).then((r) => {
      if (!r.ok) throw new Error('info HTTP ' + r.status);
      return r.json();
    });
    p.catch(() => infoCache.delete(key));
    infoCache.set(key, p);
    while (infoCache.size > 500) infoCache.delete(infoCache.keys().next().value);
    return p;
  }

  // ---- fetch wrapper (hanya efektif bila CORS host raw terbuka) ----------------
  async function buildTileResponse(url) {
    const info = await getInfo(infoFromTile(url));
    const raw = rawUrlFor(url);
    if (!raw) throw new Error('host raw belum diketahui');
    const r = await realFetch.call(window, raw, { credentials: 'omit' });
    if (!r.ok) throw new Error('raw HTTP ' + r.status);
    if (info.count <= 1) return r; // tile/0 = halaman utuh -> langsung raw
    // multi-tile: potong di canvas (membutuhkan CORS raw, jadi jalur ini hanya hidup di origin yang diizinkan)
    const bmp = await createImageBitmap(await r.blob());
    const W = info.width, H = info.height, TH = info.tileHeight, n = +TILE_RE.exec(url)[1];
    if (!(W > 0 && H > 0 && TH > 0 && n >= 0 && n < info.count)) throw new Error('info tidak valid');
    const scale = bmp.width / W;
    const y0 = n * TH, th = Math.min(TH, H - y0);
    const c = document.createElement('canvas');
    c.width = W; c.height = th;
    c.getContext('2d').drawImage(bmp, 0, y0 * scale, bmp.width, Math.min(th * scale, bmp.height - y0 * scale), 0, 0, W, th);
    const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob gagal (canvas ter-taint/CORS)'))), 'image/webp', 0.92));
    return new Response(blob, { status: 200, headers: { 'content-type': blob.type || 'image/webp' } });
  }

  function withTimeout(p, ms) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout ' + ms + 'ms')), ms);
      p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
    });
  }

  function wrapFetch() {
    const origFetch = window.fetch;
    if (typeof origFetch !== 'function' || origFetch.__jjWrapped) return;
    realFetch = origFetch;

    const wrapped = function (input, init) {
      const self = this;
      const args = arguments;
      const url = typeof input === 'string' ? input : (input && (input.href || input.url));
      if (typeof url !== 'string' || url.indexOf('/_reader/') === -1 || url.indexOf('/prod-obj/') === -1) {
        return origFetch.apply(self, args);
      }
      const isGet = !(input && input.method && input.method !== 'GET') && !(init && init.method && init.method !== 'GET');

      if (INFO_RE.test(url)) return origFetch.apply(self, args); // metadata JSON, biarkan
      if (!isGet) return origFetch.apply(self, args);

      // jalur fetch-rebuild hanya dijalankan bila CORS raw terbukti terbuka
      if (TILE_RE.test(url) && !failed.has(url) && FETCH_OK === true && !state.disabled) {
        return withTimeout(buildTileResponse(url), TILE_TIMEOUT).then((r) => {
          state.ok++;
          log('tile fetch dibangun dari raw', url);
          return r;
        }, (err) => {
          warnOnce('tile:' + (err && err.message), 'tile asli dipakai (watermark tetap ada):', err && err.message);
          failed.add(url);
          noteFail();
          return origFetch.apply(self, args);
        });
      }
      // bila CORS belum terbukti / blocked: fetch asli berjalan (tile ber-watermark),
      // tapi tampilan tetap dibersihkan lewat re-host <img> di atas.
      return origFetch.apply(self, args);
    };
    wrapped.__jjWrapped = true;
    window.fetch = wrapped;
    log('fetch wrapped');
  }

  // ---- sweep + observer ---------------------------------------------------------
  function sweep() {
    if (state.disabled) return;
    document.querySelectorAll('img[src*="/_reader/"][src*="/prod-obj/"]').forEach((img) => {
      const src = img.getAttribute('src');
      const rec = imgTrack.get(img);
      if (rec && rec.raw && img.getAttribute('src') === rec.raw) {
        state.ok = Math.max(state.ok, 1);
        return;
      }
      rewriteImg(img, src);
    });
    verifyFetchCors();
  }

  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') {
        const t = m.target;
        if (t && t.tagName === 'IMG') {
          if (m.attributeName === 'src' && imgTrack.has(t) && !imgTrack.get(t).busy) enforceImg(t);
          else if (t.getAttribute && (t.getAttribute('src') || '').indexOf('/_reader/') === 0) rewriteImg(t, t.getAttribute('src'));
        }
      } else if (m.type === 'childList') {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'IMG' && (n.getAttribute('src') || '').indexOf('/_reader/') === 0) rewriteImg(n, n.getAttribute('src'));
          else if (n.querySelectorAll) n.querySelectorAll('img[src*="/_reader/"]').forEach((i) => rewriteImg(i, i.getAttribute('src')));
        }
      }
    }
  });

  function boot() {
    resolveHost();
    wrapFetch();
    obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset'] });
    sweep();
    document.addEventListener('DOMContentLoaded', sweep, { once: true });
    setInterval(sweep, 2500);
    console.log('[jjaptoon-nowm] aktif v3.6 (host raw: ' + RAW_HOST + ', DEBUG=' + DEBUG + ')');
  }

  if (document.documentElement) boot();
  else {
    const w = new MutationObserver(() => {
      if (document.documentElement) { w.disconnect(); boot(); }
    });
    w.observe(document, { childList: true });
  }
})();
