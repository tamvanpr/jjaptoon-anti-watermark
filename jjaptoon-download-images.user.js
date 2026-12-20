// ==UserScript==
// @name         JJaptoon Image Downloader
// @namespace    agora.local
// @version      1.2.2
// @description  Download all pages of the current Jjaptoon reader chapter as clean (no-Jjaptoon-logo) images, as a ZIP archive or individual files. Standalone: works without the anti-watermark scripts. v1.2.1: the opt-in "perbaiki watermark hulu" patch is now badge-aware — it targets the exact 짭툰.com badge footprint per raw width (690→172×169, 720→175×170, 760→190×190, bottom-right anchor) instead of a blind 45%×10% corner, smudging far less of the scene. v1.2: pure-JS (BigInt) RSA-PKCS1-v1.5 signing fallback for runtimes with partial WebCrypto. Tampermonkey & Violentmonkey.
// @author       kamu
// @homepageURL  https://github.com/tamvanpr/jjaptoon-anti-watermark
// @updateURL    https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-download-images.user.js
// @downloadURL  https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-download-images.user.js
// @match        https://prod.jjaptoon009.com/*
// @match        https://prod.jjaptoon010.com/*
// @match        https://prod.jjaptoon011.com/*
// @match        https://prod.jjaptoon012.com/*
// @match        https://prod.jjaptoon013.com/*
// @match        https://prod.jjaptoon014.com/*
// @include      /^https?:\/\/([a-z0-9-]+\.)*jjaptoon\d*\.[a-z]+\/.*$/
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  // ---------- guard: hanya halaman reader ----------
  const m = location.pathname.match(/^\/reader\/(\d+)\/(\d+)/);
  if (!m) return;
  const TOON_ID = m[1];
  const ORD = m[2];

  if (typeof GM_xmlhttpRequest !== 'function') {
    console.warn('[jjaptoon-dl] GM_xmlhttpRequest tidak tersedia — skrip tidak aktif');
    return;
  }

  const TAG = '[jjaptoon-dl]';
  const log = (...a) => { try { console.log(TAG, ...a); } catch (e) {} };

  // ---------- util base64 / bytes ----------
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

  // ---------- XHR extension (tanpa batas CORS) ----------
  function xhr(method, url, body, headers) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        headers: headers || {},
        data: body !== undefined ? body : undefined,
        responseType: 'arraybuffer',
        timeout: 25000,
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
        onerror: () => reject(new Error('network error')),
        ontimeout: () => reject(Object.assign(new Error('timeout'), { status: 408 }))
      });
    });
  }

  // ---------- config dari HTML halaman ----------
  function getCfg() {
    const html = (document.documentElement && document.documentElement.outerHTML) || '';
    const grab = (re) => { const x = html.match(re); return x ? x[1] : null; };
    return {
      aesKey: grab(/aesKey:"([A-Za-z0-9+/=]+)"/),
      aesIv: grab(/aesIv:"([A-Za-z0-9+/=]+)"/),
      pubkey: grab(/pubkey:"(MIIBIjAN[^"]+)"/)
    };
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

  // ---------- kriptografi (meniru perilaku situs) ----------
  function subtle() {
    if (typeof crypto === 'undefined' || !crypto.subtle) {
      throw new Error('WebCrypto (crypto.subtle) tidak tersedia di browser ini — perbarui browser / pastikan halaman https');
    }
    return crypto.subtle;
  }
  let cryptoReady = null;
  async function ensureCrypto(cfg) {
    if (cryptoReady) return cryptoReady;
    if (!cfg.aesKey || !cfg.aesIv || !cfg.pubkey) throw new Error('config kriptografi tidak ditemukan di halaman');
    const s = subtle();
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
    const api = {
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
    cryptoReady = api;
    return api;
  }

  // ---------- data bab ----------
  async function getChapter() {
    const r = await xhr('GET', location.origin + '/reader-start?toonId=' + TOON_ID + '&ord=' + ORD + '&client=1');
    const j = JSON.parse(r.text);
    if (!j || !j.chapter) throw new Error('reader-start tidak mengembalikan chapter');
    return j.chapter;
  }

  function buildKeys(ch) {
    let dir = String(ch.contentDir || '').trim().replace(/\/+$/, '');
    if (dir.startsWith('upload/')) dir = 'cartoon/' + dir;
    if (!dir.startsWith('cartoon/upload/')) throw new Error('contentDir tidak valid: ' + dir);
    let ext = String(ch.dirPre || 'jpg').trim().toLowerCase().replace(/^\.+/, '');
    if (ext === 'mixed') ext = 'jpg'; // kasus langka — coba .jpg
    const total = Math.max(0, Math.trunc(Number(ch.dirRan) || 0));
    let pad3 = false;
    try {
      const sp = typeof ch.sorParams === 'string' ? JSON.parse(ch.sorParams) : (ch.sorParams || {});
      pad3 = sp && sp.image_number_width === 3;
    } catch (e) {}
    const keys = [];
    for (let i = 1; i <= total; i++) {
      keys.push(dir + '/' + (pad3 ? String(i).padStart(3, '0') : String(i)) + '.' + ext);
    }
    return keys;
  }

  // ---------- tanda tangan batch (visitsign) ----------
  async function signKeys(keys, api) {
    // batch 10, konkurensi 2 (membatasi server sama seperti situs sendiri)
    const urls = new Array(keys.length);
    let next = 0;
    const failed = [];
    const worker = async () => {
      while (next < keys.length) {
        const i0 = next;
        next += 10;
        const batch = keys.slice(i0, Math.min(next, keys.length));
        try {
          const body = JSON.stringify({ val: await api.encryptJson(JSON.stringify(batch)) });
          const r = await xhr('POST', location.origin + '/api/file/visitsign', body, {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/plain, */*',
            'os': 'pc',
            'sign': api.signB64
          });
          const j = JSON.parse(r.text);
          if (j.code !== 200 || !j.data) throw new Error('visitsign code ' + j.code + ' ' + (j.message || ''));
          let dec = j.data;
          if (typeof dec === 'string') dec = JSON.parse(await api.decryptB64(dec));
          const arr = (dec && dec.data) || dec;
          if (!Array.isArray(arr) || arr.length !== batch.length) throw new Error('jumlah URL tak sesuai');
          batch.forEach((k, idx) => { urls[i0 + idx] = arr[idx]; });
        } catch (e) {
          log('batch gagal:', e.message);
          failed.push({ i0, len: batch.length, attempts: 1 });
        }
      }
    };
    await Promise.all([worker(), worker()]);
    // retry batch yang gagal (backoff, maks 3x)
    for (let round = 0; round < 3 && failed.length; round++) {
      const queue = failed.splice(0);
      await new Promise((res) => setTimeout(res, 1500 * 2 ** round));
      await Promise.all(queue.map(async (f) => {
        try {
          const batch = keys.slice(f.i0, f.i0 + f.len);
          const body = JSON.stringify({ val: await api.encryptJson(JSON.stringify(batch)) });
          const r = await xhr('POST', location.origin + '/api/file/visitsign', body, {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/plain, */*',
            'os': 'pc',
            'sign': api.signB64
          });
          const j = JSON.parse(r.text);
          if (j.code !== 200 || !j.data) throw new Error('visitsign ' + j.code);
          let dec = j.data;
          if (typeof dec === 'string') dec = JSON.parse(await api.decryptB64(dec));
          const arr = (dec && dec.data) || dec;
          batch.forEach((k, idx) => { urls[f.i0 + idx] = arr[idx]; });
        } catch (e) {
          failed.push({ i0: f.i0, len: f.len, attempts: f.attempts + 1 });
        }
      }));
    }
    if (failed.length) throw new Error(failed.length + ' batch tak bisa ditandatangani');
    if (urls.some((u) => !u)) throw new Error('ada URL kosong dari visitsign');
    return urls;
  }

  // ---------- unduh byte ----------
  async function fetchAll(urls, onProgress) {
    const out = new Array(urls.length);
    let done = 0;
    let next = 0;
    const CONC = 4;
    const worker = async () => {
      while (next < urls.length) {
        const i = next++;
        try {
          out[i] = await fetchOne(urls[i]);
        } catch (e) {
          log('gagal halaman', i + 1, urls[i].slice(0, 80), e.message);
          out[i] = null;
        }
        done++;
        if (done % 5 === 0 || done === urls.length) onProgress(done, urls.length);
      }
    };
    await Promise.all(Array.from({ length: CONC }, worker));
    return out;
  }
  async function fetchOne(url) {
    const attempt = async () => {
      const r = await xhr('GET', url);
      return r.bytes;
    };
    try {
      return await attempt();
    } catch (e) {
      await new Promise((res) => setTimeout(res, 1000));
      return await attempt();
    }
  }

  // ---------- patch hulu: blok teks pihak ketiga yang TERBAKAR di file sumber ----------
  // Opt-in (checkbox panel; flag disimpan di localStorage per judul, sinkron
  // dengan tombol "patch hulu" skrip anti-watermark saat membaca). Mengisi
  // sudut kanan-bawah dengan salinan blur dari strip bersih di atasnya.
  // Best effort & destruktif: halus di adegan gelap, bisa terlihat sebagai
  // blur di adegan ramai.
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

  function patchOn() {
    try { return localStorage.getItem('jjnowm-upwpatch-' + TOON_ID) === '1'; } catch (e) { return false; }
  }
  function setPatchOn(on) {
    try { on ? localStorage.setItem('jjnowm-upwpatch-' + TOON_ID, '1') : localStorage.removeItem('jjnowm-upwpatch-' + TOON_ID); } catch (e) {}
  }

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

    // Ambil strip dari area lebih luas di sekitar badge (kiri=px, atas=py-ph-EXTRA, lebar=pw),
    // dengan EXTRA = 20px tambahan untuk tekstur.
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
    // crop ke area pw x ph
    const tileCrop = document.createElement('canvas');
    tileCrop.width = pw; tileCrop.height = ph;
    const tcc = tileCrop.getContext('2d');
    tcc.drawImage(tile, 0, 0, pw, ph, 0, 0, pw, ph);
    // feather lebih rapit: 16px di semua 4 tepi
    const F = 16;
    if (F > 1) {
      const mask = document.createElement('canvas');
      mask.width = pw; mask.height = ph;
      const mc = mask.getContext('2d');
      mc.fillStyle = '#000';
      mc.fillRect(F, F, pw - F * 2, ph - F * 2);
      let g = mc.createLinearGradient(0, 0, 0, F);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,1)');
      mc.fillStyle = g;
      mc.fillRect(0, 0, pw, F);
      g = mc.createLinearGradient(0, ph - F, 0, ph);
      g.addColorStop(0, 'rgba(0,0,0,1)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      mc.fillStyle = g;
      mc.fillRect(0, ph - F, pw, F);
      g = mc.createLinearGradient(0, 0, F, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,1)');
      mc.fillStyle = g;
      mc.fillRect(0, 0, F, ph);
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

  // u8: byte halaman dari CDN; kembalikan byte ter-patch (atau null bila gagal)
  async function patchBytes(u8, url) {
    const mime = /\.png$/i.test(String(url || '').split('?')[0]) ? 'image/png' : 'image/jpeg';
    try {
      const src = await decodeImageBytes(u8, mime);
      const canvas = patchCorner(src);
      const blob = await new Promise((res) => canvas.toBlob(res, mime, PATCH_JPEG_QUALITY));
      if (!blob) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } catch (e) {
      log('patch gagal untuk 1 halaman, simpan tanpa patch', e && e.message);
      return null;
    }
  }

  // ---------- ZIP (method store — gambar sudah terkompresi) ----------
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function dosDateTime(d) {
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time, date };
  }
  function buildZip(files) {
    // files: [{name: string, data: Uint8Array}]
    const { time, date } = dosDateTime(new Date());
    const now = new Date();
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    const w32 = (dv, off, v) => dv.setUint32(off, v >>> 0, true);
    const w16 = (dv, off, v) => dv.setUint16(off, v & 0xffff, true);
    for (const f of files) {
      const name = enc.encode(f.name);
      const crc = crc32(f.data);
      const local = new ArrayBuffer(30 + name.length + f.data.length);
      const lv = new DataView(local);
      const lb = new Uint8Array(local);
      w32(lv, 0, 0x04034b50);
      w16(lv, 4, 20);            // version needed
      w16(lv, 6, 0x0800);         // flags: UTF-8
      w16(lv, 8, 0);              // method: store
      w16(lv, 10, time);
      w16(lv, 12, date);
      w32(lv, 14, crc);
      w32(lv, 18, f.data.length); // compressed
      w32(lv, 22, f.data.length); // uncompressed
      w16(lv, 26, name.length);
      w16(lv, 28, 0);             // extra
      lb.set(name, 30);
      lb.set(f.data, 30 + name.length);
      parts.push(new Uint8Array(local));
      // central dir entry
      const cd = new Uint8Array(46 + name.length);
      const cv = new DataView(cd.buffer);
      w32(cv, 0, 0x02014b50);
      w16(cv, 4, 20);            // version made by
      w16(cv, 6, 20);            // version needed
      w16(cv, 8, 0x0800);
      w16(cv, 10, 0);
      w16(cv, 12, time);
      w16(cv, 14, date);
      w32(cv, 16, crc);
      w32(cv, 20, f.data.length);
      w32(cv, 24, f.data.length);
      w16(cv, 28, name.length);
      // extra/comment len, disk, attr sudah 0
      w32(cv, 42, offset);
      cd.set(name, 46);
      central.push(cd);
      offset += 30 + name.length + f.data.length;
    }
    const cdSize = central.reduce((a, c) => a + c.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    w32(ev, 0, 0x06054b50);
    w16(ev, 8, files.length);
    w16(ev, 10, files.length);
    w32(ev, 12, cdSize);
    w32(ev, 16, offset);
    const total = offset + cdSize + 22;
    const out = new Uint8Array(total);
    let p = 0;
    for (const s of parts) { out.set(s, p); p += s.length; }
    for (const c of central) { out.set(c, p); p += c.length; }
    out.set(eocd, p);
    return out;
  }

  // ---------- UI ----------
  function sanitize(s) {
    return String(s || 'chapter').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60).trim() || 'chapter';
  }
  function makePanel() {
    const host = document.createElement('div');
    host.id = 'jjaptoon-dl-panel';
    host.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;' +
      'background:#1118;color:#fff;font:12px/1.5 system-ui,sans-serif;padding:10px 12px;' +
      'border-radius:10px;box-shadow:0 4px 18px rgba(0,0,0,.5);max-width:260px;' +
      'border:1px solid #333;user-select:none;';
    const inner = document.createElement('div');
    inner.innerHTML =
      '<div style="font-weight:700;margin-bottom:4px">⬇ Jjaptoon Downloader</div>' +
      '<div id="jjd-info" style="opacity:.8;margin-bottom:6px">memuat info bab…</div>' +
      '<div style="background:#223;border-radius:4px;height:6px;overflow:hidden;margin-bottom:6px">' +
      '<div id="jjd-bar" style="height:100%;width:0;background:#4f8"></div></div>' +
      '<div id="jjd-status" style="opacity:.7;margin-bottom:6px">siap</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
      '<button id="jjd-zip" style="cursor:pointer">ZIP semua</button>' +
      '<button id="jjd-files" style="cursor:pointer">Per-gambar</button>' +
      '<button id="jjd-close" style="cursor:pointer">Tutup</button>' +
      '</div>' +
      '<label style="display:block;margin-top:6px;opacity:.85;cursor:pointer">' +
      '<input type="checkbox" id="jjd-patch"> Perbaiki watermark hulu (best effort, sudut kanan-bawah)</label>';
    host.appendChild(inner);
    (document.body || document.documentElement).appendChild(host);

    const $ = (id) => inner.querySelector('#' + id);
    const info = $('jjd-info'), bar = $('jjd-bar'), status = $('jjd-status');
    let busy = false;
    const setBusy = (b) => { busy = b; $('jjd-zip').disabled = b; $('jjd-files').disabled = b; };
    const setStatus = (s) => { status.textContent = s; };

    $('jjd-close').addEventListener('click', () => host.remove());
    $('jjd-zip').addEventListener('click', () => run(false));
    $('jjd-files').addEventListener('click', () => run(true));

    const patchBox = $('jjd-patch');
    patchBox.checked = patchOn();
    patchBox.addEventListener('change', () => {
      setPatchOn(patchBox.checked);
      log('patch hulu ' + (patchBox.checked ? 'ON' : 'OFF') + ' (flag sama dengan tombol skrip anti-watermark)');
    });

    async function run(perFile) {
      if (busy) return;
      setBusy(true);
      bar.style.width = '0%';
      try {
        setStatus('mengambil info bab…');
        const [cfg, ch] = [getCfg(), await getChapter()];
        const keys = buildKeys(ch);
        const api = await ensureCrypto(cfg);
        info.textContent = (ch.name ? ch.name + ' · ' : '') + keys.length + ' halaman';
        setStatus('menandatangani ' + keys.length + ' URL…');
        const urls = await signKeys(keys, api);
        setStatus('mengunduh 0/' + urls.length + '…');
        const bytes = await fetchAll(urls, (d, n) => {
          bar.style.width = Math.round((d / n) * 100) + '%';
          setStatus('mengunduh ' + d + '/' + n + (d < n ? '…' : ' — selesai'));
        });
        if (patchBox.checked) {
          const total = bytes.filter(Boolean).length;
          let pi = 0;
          for (let i = 0; i < bytes.length; i++) {
            if (!bytes[i]) continue;
            pi++;
            const p = await patchBytes(bytes[i], urls[i]);
            if (p) bytes[i] = p;
            if (pi % 5 === 0 || pi === total) setStatus('memperbaiki hulu ' + pi + '/' + total + '…');
          }
          setStatus('perbaikan hulu selesai');
        }
        const bad = bytes.filter((b) => !b).length;
        const extGuess = (b, i) => {
          const u = urls[i];
          const qm = u.indexOf('?');
          const base = (qm === -1 ? u : u.slice(0, qm)).split('/').pop() || '';
          const me = base.match(/\.(jpe?g|png|webp|gif|bmp|avif|tiff?)$/i);
          if (me) return me[1].toLowerCase();
          if (b && b[0] === 0xFF && b[1] === 0xD8) return 'jpg';
          if (b && b[0] === 0x89 && b[1] === 0x50) return 'png';
          if (b && b[0] === 0x52 && b[1] === 0x49) return 'webp';
          return 'img';
        };
        const files = bytes.map((b, i) => b ? {
          name: 'jjaptoon_' + TOON_ID + '_' + ORD + '/' + String(i + 1).padStart(3, '0') + '.' + extGuess(b, i),
          data: b
        } : null).filter(Boolean);
        if (!files.length) { setStatus('semua unduhan gagal'); return; }
        if (perFile) {
          setStatus('menyimpan ' + files.length + ' file…');
          for (const f of files) {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([f.data], { type: 'application/octet-stream' }));
            a.download = f.name.split('/').pop();
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 5000);
            await new Promise((res) => setTimeout(res, 300));
          }
        } else {
          setStatus('membangun ZIP… (membutuh waktu, data di memori)');
          const zip = buildZip(files);
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([zip], { type: 'application/zip' }));
          a.download = 'jjaptoon_' + TOON_ID + '_' + ORD + (bad ? ('_partial_' + (files.length) + 'h') : '') + '.zip';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 30000);
        }
        setStatus('selesai' + (bad ? ' (' + bad + ' gagal)' : '') + ' — ' + files.length + ' gambar');
        log('selesai:', files.length, 'gambar', bad ? bad + ' gagal' : '');
      } catch (e) {
        log('error:', e.message, e.text || '');
        setStatus('ERROR: ' + e.message + (e.text ? ' (' + e.text.slice(0, 80) + ')' : ''));
      } finally {
        setBusy(false);
      }
    }

    // pra-muat info
    getChapter()
      .then((ch) => {
        info.textContent = (ch.name ? ch.name + ' · ' : '') + (Number(ch.dirRan) || '?') + ' halaman';
      })
      .catch(() => {});
  }

  makePanel();
  log('aktif — panel di pojok kanan bawah (hanya di halaman reader)');
})();
