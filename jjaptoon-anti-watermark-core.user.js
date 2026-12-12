// ==UserScript==
// @name         JJaptoon Anti-Watermark Core
// @namespace    agora.local
// @version      3.7.0
// @description  Companion for "JJaptoon Anti-Watermark" (shim). Fetches clean image bytes from the Jjaptoon CDN through an extension XHR (no CORS limit), then hands the bytes back to the page script. Both scripts are required for the watermark removal to work.
// @author       kamu
// @homepageURL  https://github.com/tamvanpr/jjaptoon-anti-watermark
// @updateURL    https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark-core.user.js
// @downloadURL  https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark-core.user.js
// @match        https://prod.jjaptoon009.com/*
// @match        https://prod.jjaptoon010.com/*
// @match        https://prod.jjaptoon011.com/*
// @match        https://prod.jjaptoon012.com/*
// @match        https://prod.jjaptoon013.com/*
// @match        https://prod.jjaptoon014.com/*
// @include      /^https?:\/\/([a-z0-9-]+\.)*jjaptoon\d*\.[a-z]+\/.*$/
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @license      MIT
// ==/UserScript==
(function () {
  'use strict';

  const VERSION = '3.7.0';
  const TAG = '[jjaptoon-nowm]';
  const TIMEOUT_MS = 25000;

  // Hanya host raw yang diizinkan (whitelist ketat):
  // - CDN worker host (image-XXXX.jjaptoon.net) — byte bersih
  // - origin bucket R2 (XXXXXXXX.r2.cloudflarestorage.com) — fallback rotasi
  const URL_RE = /^https:\/\/(image-[a-z0-9-]+\.jjaptoon\.net|[0-9a-f]{32}\.r2\.cloudflarestorage\.com)\/prod-obj\/cartoon\/upload\/.+?\.(?:jpg|jpeg|png|webp|bmp|gif|avif)(?:\?.*)?$/i;

  const log = (...a) => { try { console.log(TAG, 'core:', ...a); } catch (e) {} };

  if (typeof GM_xmlhttpRequest !== 'function') {
    log('GM_xmlhttpRequest tidak tersedia — core mati, shim akan fallback watermarked');
    return;
  }

  window.addEventListener('message', (ev) => {
    const d = ev && ev.data;
    if (!d || typeof d !== 'object') return;
    // ping dari shim -> pong
    if (d.__jj === 0) {
      try { window.postMessage({ __jj: 3, ok: true, v: VERSION }, '*'); } catch (e) {}
      return;
    }
    if (d.__jj !== 1) return;
    const url = String(d.url || '');
    const id = d.id;
    if (typeof id !== 'number' || !URL_RE.test(url)) return; // bukan pesan kita / host tak dikenal

    const reply = (ok, status, buf) => {
      try {
        window.postMessage({ __jj: 2, id, ok, status: status || 0, buf: buf || null }, '*');
      } catch (e) {}
    };
    let settled = false;
    const done = (ok, status, buf) => {
      if (settled) return;
      settled = true;
      if (ok) log('GET', url.slice(0, 80), status, buf ? buf.byteLength + 'B' : '-');
      reply(ok, status, buf);
    };

    try {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: TIMEOUT_MS,
        responseType: 'arraybuffer',
        onerror: () => done(false, 0),
        ontimeout: () => done(false, 0),
        onprogress: () => {},
        onload: (r) => {
          const ok = r.status >= 200 && r.status < 300;
          let out = r.response;
          if (out instanceof ArrayBuffer) {
            done(ok, r.status, out);
          } else if (out && typeof out.arrayBuffer === 'function') {
            // beberapa build TM (mis. Firefox) mengembalikan Blob
            out.arrayBuffer()
              .then((ab) => done(ok, r.status, ab))
              .catch(() => done(false, r.status || 0));
          } else {
            done(ok, r.status, null);
          }
        }
      });
    } catch (e) {
      done(false, 0);
    }
  }, false);

  log('v' + VERSION + ' aktif — menunggu permintaan dari shim');
})();
