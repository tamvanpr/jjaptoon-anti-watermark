// ==UserScript==
// @name         JJaptoon Anti-Watermark Core
// @namespace    agora.local
// @version      3.8.2
// @description  Companion for "JJaptoon Anti-Watermark" (shim). v3.8: signs object keys via /api/file/visitsign and fetches clean originals via GM_xmlhttpRequest. v3.8.2: pure-JS (BigInt) RSA-PKCS1-v1.5 fallback — some runtimes have partial WebCrypto (AES works, RSA import throws "Algorithm: Unrecognized name"); signing now bypasses WebCrypto when needed. Both scripts are required; keep this core at v3.8.2+.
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

  const VERSION = '3.8.2';
  const TAG = '[jjaptoon-nowm]';
  const TIMEOUT_MS = 25000;
  const SIGN_TTL_MS = 50 * 60 * 1000;  // signature visitsign berlaku 3600 dtk; pakai 50 mnt
  const SIGN_BATCH = 10;               // sama seperti situs/downloader
  const SIGN_CONC = 2;
  const FETCH_CONC = 6;
  const SIGN_CACHE_MAX = 800;

  // Key objek yang boleh ditandatangani/fetch — whitelist ketat (kontra pesan palsu):
  // hanya path S3 cartoon/upload/… dengan ekstensi gambar, tanpa traversal / absolut.
  const KEY_RE = /^cartoon\/upload\/.+?\.(?:jpg|jpeg|png|webp|bmp|gif|avif)$/i;
  // Host URL hasil signing yang boleh di-fetch (CDN worker / origin R2).
  const FETCH_URL_RE = /^https:\/\/(image-[a-z0-9-]+\.jjaptoon\.net|[0-9a-f]{32}\.r2\.cloudflarestorage\.com)\//i;
  // Legacy (jalur URL langsung v3.7.x) — tetap diterima agar shim lama tidak rusak total.
  const LEGACY_URL_RE = /^https:\/\/(image-[a-z0-9-]+\.jjaptoon\.net|[0-9a-f]{32}\.r2\.cloudflarestorage\.com)\/prod-obj\/cartoon\/upload\/.+?\.(?:jpg|jpeg|png|webp|bmp|gif|avif)(?:\?.*)?$/i;

  const log = (...a) => { try { console.log(TAG, 'core:', ...a); } catch (e) {} };

  if (typeof GM_xmlhttpRequest !== 'function') {
    log('GM_xmlhttpRequest tidak tersedia — core mati, shim akan fallback watermarked');
    return;
  }

  // ---------- util base64 / bytes (cermin downloader) ----------
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let s = '';
    for (let i = 0; i < u8.length; i += 0x10000) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x10000));
    }
    return btoa(s);
  }

  // ---------- RSA-PKCS1-v1.5 pure-JS (BigInt) — fallback bila WebCrypto tak kenal RSA ----------
  // Beberapa runtime (WebView/sandbox) punya WebCrypto parsial: AES-CBC dikenal,
  // RSA-PKCS1-v1_5 tidak ("Algorithm: Unrecognized name"). Fallback ini
  // melakukan enkripsi PKCS1v1.5 dengan BigInt, tanpa WebCrypto.
  function derToBig(bytes) {
    let v = 0n;
    for (let i = 0; i < bytes.length; i++) v = (v << 8n) | BigInt(bytes[i]);
    return v;
  }
  // BigInt standar tak punya .bitLength(); hitung panjang byte (k) manual.
  function bigByteLen(v) {
    let len = 0;
    for (let x = v; x > 0n; x >>= 8n) len++;
    return len;
  }
  function modPow(base, exp, mod) {
    let result = 1n;
    base = base % mod;
    while (exp > 0n) {
      if (exp & 1n) result = (result * base) % mod;
      exp >>= 1n;
      base = (base * base) % mod;
    }
    return result;
  }
  function parseSpkiRsa(der) {
    let i = 0;
    function readLen() {
      const b = der[i++];
      if (b < 0x80) return b;
      const numLen = b & 0x7f;
      let len = 0;
      for (let k = 0; k < numLen; k++) len = len * 256 + der[i++];
      return len;
    }
    i++; readLen();          // SEQUENCE luar
    i++; const l1 = readLen(); i += l1;   // SEQUENCE algoritma
    i++; readLen(); i++;     // BIT STRING + unused-bits
    i++; readLen();          // SEQUENCE RSAPublicKey
    i++; const lenM = readLen();
    const modBytes = der.slice(i, i + lenM); i += lenM;
    i++; const lenE = readLen();
    const expBytes = der.slice(i, i + lenE);
    // n bisa disimpan dgn byte 0x00 depan (257 byte utk 2048-bit); panjang asli
    // diambil dari nilai n agar panjang ciphertext (k) benar.
    const n = derToBig(modBytes);
    const e = derToBig(expBytes);
    return { n, e, nByteLen: bigByteLen(n) };
  }
  function safeRandom(n) {
    const out = new Uint8Array(n);
    try {
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(out);
      else for (let j = 0; j < n; j++) out[j] = Math.floor(Math.random() * 256);
    } catch (e) { for (let j = 0; j < n; j++) out[j] = Math.floor(Math.random() * 256); }
    return out;
  }
  function rsaSignJs(pubkeyB64, msgStr) {
    const { n, e, nByteLen } = parseSpkiRsa(b64ToBytes(pubkeyB64));
    const msgBytes = new TextEncoder().encode(msgStr);
    const k = nByteLen, mLen = msgBytes.length;
    if (mLen > k - 11) throw new Error('pesan terlalu panjang utk RSA JS');
    const psLen = k - mLen - 3;
    const rnd = safeRandom(psLen);
    for (let i = 0; i < psLen; i++) { let b = rnd[i]; while (b === 0) b = safeRandom(1)[0]; rnd[i] = b; }
    const em = new Uint8Array(k);
    em[0] = 0; em[1] = 2;
    rnd.forEach((b, idx) => { em[idx + 2] = b; });
    em[k - mLen - 1] = 0;
    msgBytes.forEach((b, idx) => { em[k - mLen + idx] = b; });
    let mBig = 0n;
    for (let i = 0; i < k; i++) mBig = (mBig << 8n) | BigInt(em[i]);
    let c = modPow(mBig, e, n);
    const out = new Uint8Array(k);
    for (let i = k - 1; i >= 0; i--) { out[i] = Number(c & 0xffn); c >>= 8n; }
    return out;
  }

  // ---------- XHR extension (tanpa batas CORS) ----------
  function xhr(method, url, body, headers) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        headers: headers || {},
        data: body !== undefined ? body : undefined,
        responseType: 'arraybuffer',
        timeout: TIMEOUT_MS,
        onload: (r) => {
          const raw = r.response;
          const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw)
            : (raw && raw.byteLength !== undefined ? new Uint8Array(raw) : null);
          if (r.status >= 200 && r.status < 300) {
            resolve({ status: r.status, bytes, text: bytes ? new TextDecoder().decode(bytes) : '' });
          } else {
            reject(Object.assign(new Error('HTTP ' + r.status), {
              status: r.status,
              text: bytes ? new TextDecoder().decode(bytes).slice(0, 300) : ''
            }));
          }
        },
        onerror: () => reject(Object.assign(new Error('network error'), { status: 0 })),
        ontimeout: () => reject(Object.assign(new Error('timeout'), { status: 408 })),
        onprogress: () => {}
      });
    });
  }

  // ---------- config kriptografi dari HTML halaman ----------
  function getCfg() {
    const html = (document.documentElement && document.documentElement.outerHTML) || '';
    const grab = (re) => { const x = html.match(re); return x ? x[1] : null; };
    return {
      aesKey: grab(/aesKey:"([A-Za-z0-9+/=]+)"/),
      aesIv: grab(/aesIv:"([A-Za-z0-9+/=]+)"/),
      pubkey: grab(/pubkey:"(MIIBIjAN[^"]+)"/)
    };
  }

  let cryptoApi = null;      // {encryptJson, decryptB64, signB64} — di-cache setelah sukses
  let cryptoPending = null;  // Promise in-flight (dibersihkan bila gagal agar bisa retry)
  function ensureCrypto() {
    if (cryptoApi) return Promise.resolve(cryptoApi);
    if (cryptoPending) return cryptoPending;
    cryptoPending = (async () => {
      try {
        const cfg = getCfg();
        if (!cfg.aesKey || !cfg.aesIv || !cfg.pubkey) throw new Error('config kriptografi belum ada di halaman (document-start)');
        if (typeof crypto === 'undefined' || !crypto.subtle) throw new Error('WebCrypto (crypto.subtle) tidak tersedia di browser ini');
        const s = crypto.subtle;
        const aes = await s.importKey('raw', b64ToBytes(cfg.aesKey), { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
        const iv = b64ToBytes(cfg.aesIv);
        // sign: coba WebCrypto RSA; bila runtime tak mendukung RSA (WebCrypto parsial),
        // fallback ke RSA pure-JS (BigInt) — hasil identik, tak butuh WebCrypto.
        let signB64 = null, lastErr = null;
        try {
          const rsa = await s.importKey('spki', b64ToBytes(cfg.pubkey), { name: 'RSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['encrypt']);
          signB64 = bytesToB64(await s.encrypt({ name: 'RSA-PKCS1-v1_5' }, rsa, new TextEncoder().encode('cartoon')));
        } catch (err) {
          lastErr = err;
          signB64 = bytesToB64(rsaSignJs(cfg.pubkey, 'cartoon'));
        }
        if (lastErr) log('WebCrypto RSA tak tersedia (' + (lastErr.message || lastErr) + ') — pakai fallback JS');
        cryptoApi = {
          encryptJson: async (jsonStr) => {
            const ct = await s.encrypt({ name: 'AES-CBC', iv }, aes, new TextEncoder().encode(jsonStr));
            return bytesToB64(ct);
          },
          decryptB64: async (b64) => {
            const pt = await s.decrypt({ name: 'AES-CBC', iv }, aes, b64ToBytes(b64));
            return new TextDecoder().decode(pt);
          },
          signB64
        };
        cryptoPending = null;
        return cryptoApi;
      } catch (e) {
        cryptoPending = null; // izinkan percobaan berikut (config mungkin baru muncul)
        throw e;
      }
    })();
    return cryptoPending;
  }

  // ---------- signing visitsign: antre batch + cache + single-flight ----------
  const signCache = new Map();    // key -> {url, exp}
  const signWaiters = new Map();  // key -> {resolve, reject}
  const signQueue = [];           // key menunggu batch
  let signActive = 0;

  function cachePut(key, url) {
    signCache.set(key, { url, exp: Date.now() + SIGN_TTL_MS });
    while (signCache.size > SIGN_CACHE_MAX) {
      const oldest = signCache.keys().next().value;
      if (oldest === undefined) break;
      signCache.delete(oldest);
    }
  }

  async function doSignBatch(keys) {
    const api = await ensureCrypto();
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((res) => setTimeout(res, 800));
      try {
        const body = JSON.stringify({ val: await api.encryptJson(JSON.stringify(keys)) });
        const r = await xhr('POST', location.origin + '/api/file/visitsign', body, {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/plain, */*',
          'os': 'pc',
          'sign': api.signB64
        });
        const j = JSON.parse(r.text);
        if (j.code !== 200 || !j.data) throw Object.assign(new Error('visitsign code ' + j.code), { status: 502 });
        let dec = j.data;
        if (typeof dec === 'string') dec = JSON.parse(await api.decryptB64(dec));
        const arr = (dec && dec.data) || dec;
        if (!Array.isArray(arr) || arr.length !== keys.length) throw new Error('jumlah URL tak sesuai');
        const out = new Map();
        keys.forEach((k, i) => {
          const u = String(arr[i] || '');
          // Hanya fetch URL dari host CDN yang diizinkan — jangan fetch URL arbitrer dari respons.
          if (!FETCH_URL_RE.test(u)) throw new Error('URL hasil signing di luar whitelist host');
          out.set(k, u);
          cachePut(k, u);
        });
        return out;
      } catch (e) {
        lastErr = e;
        if (e && e.status === 502) break; // code visitsign non-200: retry percuma
      }
    }
    throw lastErr || new Error('signing gagal');
  }

  function scheduleSigns() {
    while (signActive < SIGN_CONC && signQueue.length) {
      const batch = signQueue.splice(0, SIGN_BATCH);
      signActive++;
      doSignBatch(batch).then(
        (map) => {
          batch.forEach((k) => {
            const w = signWaiters.get(k);
            signWaiters.delete(k);
            if (w) w.resolve(map.get(k));
          });
        },
        (err) => {
          batch.forEach((k) => {
            const w = signWaiters.get(k);
            signWaiters.delete(k);
            if (w) w.reject(err);
          });
        }
      ).finally(() => { signActive--; scheduleSigns(); });
    }
  }

  function signKey(key) {
    const hit = signCache.get(key);
    if (hit && hit.exp > Date.now()) return Promise.resolve(hit.url);
    if (hit) signCache.delete(key);
    const w = signWaiters.get(key);
    if (w) return w.promise;
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    signWaiters.set(key, { resolve, reject, promise });
    signQueue.push(key);
    scheduleSigns();
    return promise;
  }

  // ---------- fetch byte bersih (semaphore) ----------
  let fetchActive = 0;
  const fetchWaiters = [];
  function pumpFetch() {
    while (fetchActive < FETCH_CONC && fetchWaiters.length) {
      fetchWaiters.shift()();
    }
  }
  function fetchBytes(url) {
    return new Promise((resolve, reject) => {
      const run = () => {
        fetchActive++;
        xhr('GET', url).then(
          (r) => {
            fetchActive--; pumpFetch();
            if (r.bytes) resolve(r.bytes.buffer);
            else reject(Object.assign(new Error('respons kosong'), { status: r.status }));
          },
          (e) => { fetchActive--; pumpFetch(); reject(e); }
        );
      };
      if (fetchActive < FETCH_CONC) run();
      else fetchWaiters.push(run);
    });
  }

  function validKey(key) {
    return typeof key === 'string' && key.length <= 1024 &&
      KEY_RE.test(key) && key.indexOf('..') === -1 && key.indexOf('://') === -1 && key.charAt(0) !== '/';
  }

  // ---------- pesan dari shim ----------
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return; // hanya frame yang sama
    const d = ev && ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.__jj === 0) {
      try { window.postMessage({ __jj: 3, ok: true, v: VERSION }, '*'); } catch (e) {}
      return;
    }
    if (d.__jj !== 1) return;
    const id = d.id;
    if (typeof id !== 'number') return;

    let settled = false;
    const reply = (ok, status, buf) => {
      if (settled) return;
      settled = true;
      try { window.postMessage({ __jj: 2, id, ok, status: status || 0, buf: buf || null }, '*'); } catch (e) {}
    };

    const work = (async () => {
      if (typeof d.key === 'string') {
        // v3.8: key -> sign via visitsign -> fetch byte asli
        if (!validKey(d.key)) { reply(false, 400, null); return; }
        const url = await signKey(d.key);
        const buf = await fetchBytes(url);
        log('GET (visitsign)', d.key.slice(0, 70), buf ? buf.byteLength + 'B' : '-');
        reply(true, 200, buf);
        return;
      }
      if (typeof d.url === 'string' && LEGACY_URL_RE.test(d.url)) {
        // legacy v3.7.x: URL langsung (kini watermarked — hanya untuk kompatibilitas shim lama)
        const buf = await fetchBytes(d.url);
        log('GET (legacy url)', d.url.slice(0, 70), buf ? buf.byteLength + 'B' : '-');
        reply(true, 200, buf);
        return;
      }
      reply(false, 400, null); // bukan pesan kita / di luar whitelist
    })();
    work.catch((e) => reply(false, (e && e.status) || 0, null));
  }, false);

  log('v' + VERSION + ' aktif — signing visitsign + fetch byte bersih, menunggu permintaan dari shim');
})();
