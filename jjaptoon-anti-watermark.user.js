// ==UserScript==
// @name         JJaptoon Anti-Watermark
// @namespace    agora.local
// @version      3.4.1
// @description  v3.4: mekanisme baru (12-12) = reader memuat /_reader/{w}/tile/{n}/ pada DOMAIN SITUS, sedangkan URL raw S3 hanya hidup di host CDN image-*.jjaptoon.net (raw di domain situs = 404). Skrip sekarang re-host request raw ke host CDN yang terdeteksi dari data SSR, lalu tile dibangun ulang dari raw (crop canvas) — fallback ke tile ber-watermark bila gagal.
// @author       kamu
// @homepageURL  https://github.com/tamvanpr/jjaptoon-anti-watermark
// @updateURL    https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark.user.js
// @downloadURL  https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark.user.js
// @match        https://prod.jjaptoon009.com/*
// @match        https://prod.jjaptoon010.com/*
// @match        https://prod.jjaptoon011.com/*
// @match        https://prod.jjaptoon012.com/*
// @include      /^https?:\/\/([a-z0-9-]+\.)*jjaptoon\d*\.[a-z]+\/.*$/
// @run-at       document-start
// @grant        none
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  if (window.__jjNoWm) return; // cegah dobel inject
  window.__jjNoWm = true;

  const DEBUG = false;        // true = log semua rewrite/fallback ke console
  const MAX_FAIL = 4;         // gagal berulang tanpa satu pun sukses -> skrip mematikan diri
  const TILE_TIMEOUT = 30000;

  const log = (...a) => { if (DEBUG) console.log('[jjaptoon-nowm]', ...a); };
  const warned = new Set();
  const warnOnce = (k, ...a) => { if (!warned.has(k)) { warned.add(k); console.warn('[jjaptoon-nowm]', ...a); } };

  const state = { ok: 0, fail: 0, disabled: false };
  const failed = new Set();   // URL asli yang raw-nya terbukti gagal -> jangan di-rewrite lagi
  const orig = new WeakMap(); // img -> nilai asli sebelum di-rewrite (untuk revert)
  const blobs = new WeakMap();// img -> objectURL yang dibuat skrip (untuk revoke)
  let realFetch = null;

  // ---- pola URL --------------------------------------------------------------
  // {origin}/_reader/{w}[/r2][/tile/{n}|/info]/prod-obj/...?X-Amz-...
  const PREFIX = /\/_reader\/\d+(?:\/r2)?(?:\/tile\/\d+)?(?:\/info)?(?=\/prod-obj\/)/;
  const TILE_RE = /\/_reader\/\d+(?:\/r2)?\/tile\/(\d+)(?=\/prod-obj\/)/;
  const INFO_RE = /\/_reader\/\d+(?:\/r2)?\/info(?=\/prod-obj\/)/;

  const norm = (u) => { try { return new URL(u, location.href).href; } catch (e) { return u; } };

  // ---- deteksi host raw (CDN) -------------------------------------------------
  // Perubahan 12-12: img reader kini relative (domain situs), tapi signature S3
  // hanya valid di host CDN image-*.jjaptoon.net. Raw di domain situs = 404.
  let RAW_ORIGIN = null;

  function detectRawOrigin() {
    if (RAW_ORIGIN) return true;
    try {
      const sc = document.getElementById('__NUXT_DATA__') ||
                 document.querySelector('script[type="application/json"]');
      if (!sc) return false;
      const m = sc.textContent.match(/https:\/\/image-[a-z0-9-]+\.jjaptoon\.net/i);
      if (m) { RAW_ORIGIN = m[0]; console.log('[jjaptoon-nowm] raw origin terdeteksi:', RAW_ORIGIN); }
    } catch (e) { /* coba lagi nanti */ }
    return !!RAW_ORIGIN;
  }

  // Ganti origin URL (bila berada di domain situs) ke host raw CDN.
  function rehost(u) {
    const abs = norm(u);
    if (RAW_ORIGIN && abs.startsWith(location.origin)) {
      return abs.replace(location.origin, RAW_ORIGIN);
    }
    return abs; // sudah di host lain / belum terdeteksi -> biarkan apa adanya
  }

  // Rewrite untuk derivatif utuh /_reader/{w}/prod-obj/... (tanpa /tile, /info).
  function cleanUrl(u) {
    if (state.disabled || typeof u !== 'string') return u;
    if (u.indexOf('/_reader/') === -1 || u.indexOf('/prod-obj/') === -1) return u;
    if (failed.has(u)) return u;
    const m = PREFIX.exec(u);
    if (!m) return u;
    if (/\/info$/.test(m[0]) || m[0].indexOf('/tile/') !== -1) return u; // info=JSON, tile=diproses terpisah
    const out = rehost(u.slice(0, m.index) + u.slice(m.index + m[0].length));
    log('rewrite', u, '->', out);
    return out;
  }

  function parseSrcset(ss) {
    return (ss || '').split(',').map((p) => p.trim().split(/\s+/)[0]).filter(Boolean);
  }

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

  // ---- circuit breaker -------------------------------------------------------
  function noteFail() {
    state.fail++;
    if (!state.disabled && state.fail >= MAX_FAIL && state.ok === 0) {
      state.disabled = true;
      console.warn('[jjaptoon-nowm] cara bersih selalu gagal -> skrip dimatikan, situs dimuat normal.');
    }
  }

  // ---- bangun tile dari raw (crop canvas) ------------------------------------
  const infoCache = new Map(); // infoUrl -> Promise<{width,height,tileHeight,count}>
  const bmpCache = new Map();  // rawUrl  -> Promise<ImageBitmap>

  function remember(map, key, promise, max) {
    promise.catch(() => map.delete(key));
    map.set(key, promise);
    while (map.size > max) map.delete(map.keys().next().value);
  }

  function getInfo(infoUrl) {
    const key = norm(infoUrl); // info tetap di domain situs (bekerja) — JANGAN re-host
    let p = infoCache.get(key);
    if (p) return p;
    p = realFetch.call(window, infoUrl).then((r) => {
      if (!r.ok) throw new Error('info HTTP ' + r.status);
      return r.json();
    });
    remember(infoCache, key, p, 200);
    return p;
  }

  function getBitmap(rawUrl) {
    // raw HANYA hidup di host CDN: re-host ke sana. Signature S3 host-bound.
    const key = norm(rehost(rawUrl));
    let p = bmpCache.get(key);
    if (p) return p;
    p = realFetch.call(window, key, { credentials: 'omit' }).then((r) => {
      if (!r.ok) throw new Error('raw HTTP ' + r.status + ' (host raw: ' + (RAW_ORIGIN || 'tak terdeteksi') + ')');
      return r.blob();
    }).then((b) => {
      if (/json|html|xml|text\//i.test(b.type)) throw new Error('raw bukan gambar (' + b.type + ')');
      return createImageBitmap(b);
    });
    remember(bmpCache, key, p, 6);
    return p;
  }

  const infoFromTile = (u) => u.replace(/\/tile\/\d+(?=\/prod-obj\/)/, '/info');
  const rawFromTile = (u) => { const m = PREFIX.exec(u); return u.slice(0, m.index) + u.slice(m.index + m[0].length); };

  async function buildTileResponse(url) {
    const n = +TILE_RE.exec(url)[1];
    const [info, bmp] = await Promise.all([getInfo(infoFromTile(url)), getBitmap(rawFromTile(url))]);
    const W = info.width, H = info.height, TH = info.tileHeight, C = info.count;
    if (!(W > 0 && H > 0 && TH > 0 && n >= 0 && n < C)) throw new Error('info tidak valid');
    if (Math.ceil(H / TH) !== C) throw new Error('jumlah tile tidak cocok dgn info');
    const scale = bmp.width / W;
    if (Math.abs(bmp.height / scale - H) > 3) throw new Error('rasio raw tidak cocok dgn info');

    const y0 = n * TH;
    const th = Math.min(TH, H - y0);
    const sy = y0 * scale;
    const sh = Math.min(th * scale, bmp.height - sy);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = th;
    canvas.getContext('2d').drawImage(bmp, 0, sy, bmp.width, sh, 0, 0, W, th);
    const blob = await new Promise((res, rej) => {
      canvas.toBlob((b) => (b ? res(b) : rej(new Error('toBlob gagal (canvas ter-taint?)'))), 'image/webp', 0.92);
    });
    bmp.close && bmp.close();
    return new Response(blob, { status: 200, headers: { 'content-type': blob.type || 'image/webp' } });
  }

  function withTimeout(p, ms) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout ' + ms + 'ms')), ms);
      p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
    });
  }

  // ---- <img> ------------------------------------------------------------------
  function fixImg(img) {
    try {
      if (state.disabled) return;
      const src = img.getAttribute('src') || '';
      const srcset = img.getAttribute('srcset') || '';

      // Tile di <img>: bangun ulang dari raw lalu set objectURL.
      if (src && TILE_RE.test(src) && src.indexOf('/prod-obj/') !== -1 && !failed.has(src)) {
        if (detectRawOrigin()) {
          withTimeout(buildTileResponse(src), TILE_TIMEOUT).then((r) => {
            if (img.getAttribute('src') !== src) return; // sudah ganti halaman
            r.blob().then((b) => {
              const prev = blobs.get(img);
              if (prev) URL.revokeObjectURL(prev);
              const u = URL.createObjectURL(b);
              blobs.set(img, u);
              orig.has(img) || orig.set(img, { src, srcset: null, sources: [] });
              img.setAttribute('src', u);
              state.ok++;
              log('img tile dibangun dari raw', src, '->', u);
            }).catch(() => {});
          }).catch((err) => {
            warnOnce('tile:' + (err && err.message), 'tile asli dipakai (watermark tetap ada):', err && err.message);
            failed.add(src);
            noteFail();
          });
        } else {
          // host raw belum terdeteksi: jangan sentuh; coba lagi di sweep berikutnya.
        }
      }

      const newSrc = cleanUrl(src);
      const newSet = cleanSrcset(srcset);

      const pic = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
      const srcs = [];
      if (pic) {
        pic.querySelectorAll('source[srcset]').forEach((s) => {
          const v = s.getAttribute('srcset');
          const nv = cleanSrcset(v);
          if (nv !== v) srcs.push([s, v, nv]);
        });
      }

      if (newSrc === src && newSet === srcset && !srcs.length) return;

      const prev = orig.get(img);
      orig.set(img, {
        src: newSrc !== src ? src : (prev ? prev.src : null),
        srcset: newSet !== srcset ? srcset : (prev ? prev.srcset : null),
        sources: srcs.length ? srcs.map(([s, v]) => [s, v]) : (prev ? prev.sources : []),
      });

      if (newSrc !== src) img.setAttribute('src', newSrc);
      if (newSet !== srcset) img.setAttribute('srcset', newSet);
      srcs.forEach(([s, , nv]) => s.setAttribute('srcset', nv));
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
      if (rec.srcset !== null) parseSrcset(rec.srcset).forEach((u) => failed.add(u));
      rec.sources.forEach(([, v]) => parseSrcset(v).forEach((u) => failed.add(u)));
      if (rec.src !== null) img.setAttribute('src', rec.src);
      if (rec.srcset !== null) img.setAttribute('srcset', rec.srcset);
      rec.sources.forEach(([s, v]) => s.setAttribute('srcset', v));
      log('revert ke URL asli', rec.src || rec.srcset);
    }
  }

  // error/load tidak bubble -> fase capture
  document.addEventListener('error', (e) => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && (orig.has(t) || blobs.has(t))) { revert(t); noteFail(); }
  }, true);
  document.addEventListener('load', (e) => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && (orig.has(t) || blobs.has(t))) state.ok++;
  }, true);

  // ---- fetch -------------------------------------------------------------------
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

      // 1) /info: biarkan apa adanya (JSON di domain situs masih hidup).
      if (INFO_RE.test(url)) return origFetch.apply(self, args);

      // 2) /tile/{n}: bangun ulang dari raw (di host CDN); gagal -> tile asli.
      if (isGet && TILE_RE.test(url) && !state.disabled && !failed.has(url) && detectRawOrigin()) {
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

      // 3) derivatif utuh /_reader/{w}/prod-obj/...: re-host ke raw (host CDN).
      const clean = cleanUrl(url);
      if (clean === url) return origFetch.apply(self, args);

      let next = clean;
      if (typeof input !== 'string' && input && input.url) { // objek Request
        if (!isGet) return origFetch.apply(self, args);
        try {
          next = new Request(clean, { headers: input.headers, credentials: input.credentials, signal: input.signal });
        } catch (e) { return origFetch.apply(self, args); }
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

  // ---- observer -------------------------------------------------------------------
  function sweep() {
    if (state.disabled) return;
    document.querySelectorAll('img[src], img[srcset]').forEach(fixImg);
  }

  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') {
        const t = m.target;
        if (!t || !t.tagName) continue;
        if (t.tagName === 'IMG') fixImg(t);
        else if (t.tagName === 'SOURCE' && t.parentElement) {
          const i = t.parentElement.querySelector('img');
          if (i) fixImg(i);
        }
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
    detectRawOrigin();
    wrapFetch();
    obs.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'srcset'],
    });
    sweep();
    document.addEventListener('DOMContentLoaded', () => { detectRawOrigin(); sweep(); }, { once: true });
    setInterval(sweep, 3000);
    console.log('[jjaptoon-nowm] aktif v3.4 (DEBUG=' + DEBUG + ')');
  }

  if (document.documentElement) boot();
  else {
    const w = new MutationObserver(() => {
      if (document.documentElement) { w.disconnect(); boot(); }
    });
    w.observe(document, { childList: true });
  }
})();
