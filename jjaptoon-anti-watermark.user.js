// ==UserScript==
// @name         JJaptoon Anti-Watermark
// @namespace    agora.local
// @version      3.5.0
// @description  Remove the Jjaptoon reader watermark. v3.5: detect the clean-image host (CDN) with a fallback candidate list because the SSR data no longer always lists it; re-host reader tile requests to the raw image; fallback to normal watermarked display on failure.
// @author       kamu
// @homepageURL  https://github.com/tamvanpr/jjaptoon-anti-watermark
// @updateURL    https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark.user.js
// @downloadURL  https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark.user.js
// @match        https://prod.jjaptoon009.com/*
// @match        https://prod.jjaptoon010.com/*
// @match        https://prod.jjaptoon011.com/*
// @match        https://prod.jjaptoon012.com/*
// @match        https://prod.jjaptoon013.com/*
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
  const MAX_FAIL = 4;
  const TILE_TIMEOUT = 30000;
  // Kandidat host gambar bersih (CDN), dicoba berurutan sampai yang pertama menjawab 200.
  const RAW_CANDIDATES = ['https://image-e9a3dae.jjaptoon.net'];

  const log = (...a) => { if (DEBUG) console.log('[jjaptoon-nowm]', ...a); };
  const warned = new Set();
  const warnOnce = (k, ...a) => { if (!warned.has(k)) { warned.add(k); console.warn('[jjaptoon-nowm]', ...a); } };

  const state = { ok: 0, fail: 0, disabled: false };
  const failed = new Set();
  const orig = new WeakMap(); // img -> {src} nilai asli
  const blobs = new WeakMap();
  let realFetch = null;
  let RAW_ORIGIN = null;
  let verifying = null;

  const PREFIX = /\/_reader\/\d+(?:\/r2)?(?:\/tile\/\d+)?(?:\/info)?(?=\/prod-obj\/)/;
  const TILE_RE = /\/_reader\/\d+(?:\/r2)?\/tile\/\d+(?=\/prod-obj\/)/;
  const INFO_RE = /\/_reader\/\d+(?:\/r2)?\/info(?=\/prod-obj\/)/;
  const infoFromTile = (u) => u.replace(/\/tile\/\d+(?=\/prod-obj\/)/, '/info');
  const rawFromReader = (u) => { const m = PREFIX.exec(u); return u.slice(0, m.index) + u.slice(m.index + m[0].length); };
  const norm = (u) => { try { return new URL(u, location.href).href; } catch (e) { return u; } };

  // ---- deteksi host raw ------------------------------------------------------
  // 1) dari data SSR bila masih ada (build lama), 2) fallback ke kandidat
  //    terverifikasi (uji GET kecil ke raw path yang tersedia di halaman).
  function detectFromDom() {
    try {
      const sc = document.getElementById('__NUXT_DATA__') || document.querySelector('script[type="application/json"]');
      if (sc) {
        const m = sc.textContent.match(/https:\/\/image-[a-z0-9-]+\.jjaptoon\.net/i);
        if (m) { RAW_ORIGIN = m[0]; console.log('[jjaptoon-nowm] raw origin (SSR):', RAW_ORIGIN); }
      }
    } catch (e) { /* coba kandidat */ }
  }

  function startVerification() {
    if (RAW_ORIGIN || verifying) return;
    // cari satu URL tile di DOM sebagai sampel
    const img = document.querySelector('img[src*="/_reader/"][src*="/prod-obj/"]');
    if (!img) return;
    const sample = rawFromReader(img.currentSrc || img.getAttribute('src') || '');
    if (!sample || sample.indexOf('/prod-obj/') === -1) return;
    verifying = Promise.resolve().then(async () => {
      for (const host of RAW_CANDIDATES) {
        try {
          const r = await fetch(host + sample, { method: 'GET', credentials: 'omit' });
          if (r.ok) { RAW_ORIGIN = host; console.log('[jjaptoon-nowm] raw origin (terverifikasi):', RAW_ORIGIN); return; }
          log('kandidat ditolak', host, r.status);
        } catch (e) { log('kandidat gagal', host, e && e.message); }
      }
      console.warn('[jjaptoon-nowm] semua kandidat raw host gagal -> skrip pasif (tampilan tetap watermarked, situs normal).');
    });
  }

  function rawReady() {
    if (!RAW_ORIGIN && !verifying) startVerification();
    return RAW_ORIGIN;
  }

  function rehost(u) {
    const abs = norm(u);
    if (RAW_ORIGIN && abs.startsWith(location.origin)) return abs.replace(location.origin, RAW_ORIGIN);
    return abs;
  }

  function cleanUrl(u) {
    if (state.disabled || typeof u !== 'string') return u;
    if (u.indexOf('/_reader/') === -1 || u.indexOf('/prod-obj/') === -1) return u;
    if (failed.has(u)) return u;
    const m = PREFIX.exec(u);
    if (!m || /\/info$/.test(m[0]) || m[0].indexOf('/tile/') !== -1) return u;
    return rehost(rawFromReader(u));
  }

  function parseSrcset(ss) { return (ss || '').split(',').map((p) => p.trim().split(/\s+/)[0]).filter(Boolean); }

  function cleanSrcset(ss) {
    if (!ss || ss.indexOf('/_reader/') === -1) return ss;
    let changed = false;
    const out = ss.split(',').map((part) => {
      const p = part.trim();
      const m = p.match(/^(\S+)(\s+\S+)?$/);
      const url = m ? m[1] : p;
      const c = cleanUrl(url);
      if (c !== url) changed = true;
      return m ? c + (m[2] || '') : c;
    }).join(', ');
    return changed ? out : ss;
  }

  function noteFail() {
    state.fail++;
    if (!state.disabled && state.fail >= MAX_FAIL && state.ok === 0) {
      state.disabled = true;
      console.warn('[jjaptoon-nowm] cara bersih selalu gagal -> skrip dimatikan, situs dimuat normal.');
    }
  }

  // ---- tile rebuild (hanya bila info bilang count>1; tile/0 umumnya = gambar penuh)
  const infoCache = new Map();
  const bmpCache = new Map();
  function remember(map, key, p, max) { p.catch(() => map.delete(key)); map.set(key, p); while (map.size > max) map.delete(map.keys().next().value); }

  function getInfo(infoUrl) {
    const key = norm(infoUrl); // info tetap di domain situs
    let p = infoCache.get(key);
    if (p) return p;
    p = realFetch.call(window, infoUrl).then((r) => { if (!r.ok) throw new Error('info HTTP ' + r.status); return r.json(); });
    remember(infoCache, key, p, 400);
    return p;
  }

  function getBitmap(rawUrl) {
    const key = rehost(rawUrl);
    let p = bmpCache.get(key);
    if (p) return p;
    p = realFetch.call(window, key, { credentials: 'omit' }).then((r) => {
      if (!r.ok) throw new Error('raw HTTP ' + r.status);
      return r.blob();
    }).then((b) => {
      if (/json|html|xml|text\//i.test(b.type)) throw new Error('raw bukan gambar (' + b.type + ')');
      return createImageBitmap(b);
    });
    remember(bmpCache, key, p, 8);
    return p;
  }

  async function cropTile(url, info) {
    const n = +TILE_RE.exec(url)[1];
    const W = info.width, H = info.height, TH = info.tileHeight, C = info.count;
    if (!(W > 0 && H > 0 && TH > 0 && n >= 0 && n < C)) throw new Error('info tidak valid');
    const bmp = await getBitmap(rawFromReader(url));
    const scale = bmp.width / W;
    if (Math.abs(bmp.height / scale - H) > 3) throw new Error('rasio raw tidak cocok dgn info');
    const y0 = n * TH, th = Math.min(TH, H - y0);
    const sy = y0 * scale, sh = Math.min(th * scale, bmp.height - sy);
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = th;
    canvas.getContext('2d').drawImage(bmp, 0, sy, bmp.width, sh, 0, 0, W, th);
    return new Response(await new Promise((res, rej) => {
      canvas.toBlob((b) => (b ? res(b) : rej(new Error('toBlob gagal (canvas ter-taint?)'))), 'image/webp', 0.92);
    }), { status: 200, headers: { 'content-type': 'image/webp' } });
  }

  async function buildTileResponse(url) {
    const info = await getInfo(infoFromTile(url));
    if (info.count <= 1) { // tile/0 = seluruh halaman -> kembalikan raw utuh (tanpa canvas)
      const r = await realFetch.call(window, rehost(rawFromReader(url)), { credentials: 'omit' });
      if (!r.ok) throw new Error('raw HTTP ' + r.status);
      return r;
    }
    return cropTile(url, info);
  }

  function withTimeout(p, ms) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout ' + ms + 'ms')), ms);
      p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
    });
  }

  // ---- <img> -----------------------------------------------------------------
  // <img> yang src-nya tile -> ganti ke raw utuh (tanpa watermark).
  // Bila info bilang halaman dipotong jadi beberapa tile (count>1), crop via CSS.
  function rewriteTileImg(img, src) {
    if (!rawReady() || orig.has(img)) return;
    orig.set(img, { src, prevSet: null });
    Promise.resolve().then(async () => {
      let info = { count: 1 };
      try { info = await getInfo(infoFromTile(src)); } catch (e) { /* default count=1 */ }
      const raw = rehost(rawFromReader(src));
      if (info.count > 1) {
        const n = +TILE_RE.exec(src)[1];
        img.style.objectFit = 'none';
        img.style.objectPosition = '0 ' + (((n * info.tileHeight) / info.height) * 100).toFixed(4) + '%';
      }
      img.setAttribute('src', raw);
      state.ok++;
      log('img tile diganti raw', src, '->', raw);
    }).catch((err) => {
      warnOnce('imgtile:' + (err && err.message), 'img tetap watermarked:', err && err.message);
      failed.add(src);
      noteFail();
    });
  }

  function fixImg(img) {
    try {
      if (state.disabled) return;
      const src = img.getAttribute('src') || '';
      const srcset = img.getAttribute('srcset') || '';
      if (TILE_RE.test(src) && src.indexOf('/prod-obj/') !== -1 && !failed.has(src)) {
        rewriteTileImg(img, src);
        return;
      }
      const newSrc = cleanUrl(src);
      const newSet = cleanSrcset(srcset);
      if (newSrc === src && newSet === srcset) return;

      if (!rawReady()) { /* host raw belum terverifikasi; sweep berikutnya */ return; }

      const prev = orig.get(img);
      orig.set(img, { src: newSrc !== src ? src : (prev ? prev.src : null), prevSet: newSet !== srcset ? srcset : null });
      if (newSrc !== src) img.setAttribute('src', newSrc);
      if (newSet !== srcset) img.setAttribute('srcset', newSet);
    } catch (e) { log('fixImg error', e); }
  }

  function revert(img) {
    const rec = orig.get(img);
    const bu = blobs.get(img);
    if (!rec && !bu) return;
    if (bu) { URL.revokeObjectURL(bu); blobs.delete(img); }
    if (rec) {
      orig.delete(img);
      if (rec.src !== null) failed.add(rec.src);
      if (rec.prevSet !== null) parseSrcset(rec.prevSet).forEach((u) => failed.add(u));
      if (rec.src !== null) img.setAttribute('src', rec.src);
      if (rec.prevSet !== null) img.setAttribute('srcset', rec.prevSet);
      log('revert ke URL asli', rec.src);
    }
  }

  document.addEventListener('error', (e) => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && (orig.has(t) || blobs.has(t))) { revert(t); noteFail(); }
  }, true);
  document.addEventListener('load', (e) => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && (orig.has(t) || blobs.has(t))) state.ok++;
  }, true);

  // ---- fetch ------------------------------------------------------------------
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

      if (INFO_RE.test(url)) return origFetch.apply(self, args); // JSON metadata, biarkan

      if (isGet && TILE_RE.test(url) && !state.disabled && !failed.has(url) && rawReady()) {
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

      const clean = cleanUrl(url);
      if (clean === url || !rawReady()) return origFetch.apply(self, args);

      let next = clean;
      if (typeof input !== 'string' && input && input.url) {
        if (!isGet) return origFetch.apply(self, args);
        try { next = new Request(clean, { headers: input.headers, signal: input.signal }); }
        catch (e) { return origFetch.apply(self, args); }
      }
      const fallback = () => { failed.add(url); noteFail(); return origFetch.apply(self, args); };
      return origFetch.call(self, next, init).then((res) => {
        const ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
        if (res.ok && !/json|html|xml|text\//i.test(ct)) { state.ok++; return res; }
        log('raw ditolak', res.status, ct, url);
        return fallback();
      }, (err) => {
        if (err && err.name === 'AbortError') throw err;
        return fallback();
      });
    };
    wrapped.__jjWrapped = true;
    window.fetch = wrapped;
    log('fetch wrapped');
  }

  // ---- observer ------------------------------------------------------------------
  function sweep() {
    if (state.disabled) return;
    rawReady(); // jalankan verifikasi bila DOM sudah punya img reader
    document.querySelectorAll('img[src], img[srcset]').forEach(fixImg);
  }

  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') {
        const t = m.target;
        if (!t || !t.tagName) continue;
        if (t.tagName === 'IMG') fixImg(t);
      } else if (m.type === 'childList') {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'IMG') fixImg(n);
          else if (n.querySelectorAll) n.querySelectorAll('img').forEach(fixImg);
        }
      }
    }
  });

  function boot() {
    detectFromDom();
    startVerification();
    wrapFetch();
    obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset'] });
    sweep();
    document.addEventListener('DOMContentLoaded', sweep, { once: true });
    setInterval(sweep, 3000);
    console.log('[jjaptoon-nowm] aktif v3.5 (DEBUG=' + DEBUG + ')');
  }

  if (document.documentElement) boot();
  else {
    const w = new MutationObserver(() => {
      if (document.documentElement) { w.disconnect(); boot(); }
    });
    w.observe(document, { childList: true });
  }
})();
