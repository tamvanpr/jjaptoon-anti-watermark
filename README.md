# JJaptoon Anti-Watermark

Tampermonkey / Violentmonkey script(s) that remove the watermark (site logo)
baked into comic reader images on `prod.jjaptoonXXX.com`, plus a standalone
chapter image downloader.

## Files

| File | Role |
|---|---|
| `jjaptoon-anti-watermark.user.js` | **Shim** (page context) — intercepts the reader's watermarked image fetches / SSR `<img>` tags and swaps them for clean bytes delivered by the core |
| `jjaptoon-anti-watermark-core.user.js` | **Core** (isolated context) — signs object keys via the site's `/api/file/visitsign` endpoint (AES/RSA, same crypto as the downloader), fetches the clean originals via extension XHR (no CORS limit), and hands the bytes back to the shim |
| `jjaptoon-download-images.user.js` | **Downloader** (isolated context) — standalone: downloads all pages of the current chapter as a ZIP archive or individual files, no anti-watermark scripts needed. Has an opt-in "perbaiki watermark hulu" best-effort corner patch (see below) |

The anti-watermark pair (shim + core) are required together; each auto-updates
independently. The downloader is fully standalone and can be used on its own.

## Install

### Anti-watermark (shim + core)

1. `https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark.user.js`
2. `https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark-core.user.js`

Enable both in Tampermonkey or Violentmonkey. (Existing installs of the shim
auto-update in place.)

### Downloader (standalone)

3. `https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-download-images.user.js`

Enable in Tampermonkey or Violentmonkey. No anti-watermark scripts required.

## How it works

The reader displays server-side watermarked images (the logo is composited by
the `/_reader` image pipeline). Up to v3.7 the clean bytes were fetched from
the raw CDN host reusing the reader's own signature — but since then that host
returns the *same* watermarked WebP as `/_reader` when given a reader-minted
signature. v3.8 therefore obtains clean bytes the way the downloader does:
the core signs each object key through the site's `/api/file/visitsign`
endpoint (AES/RSA-encrypted, mirrors the site's own request flow), fetches the
signed original JPEGs in the extension context (no CORS limit), and the shim
(page context) substitutes them for the reader's watermarked fetches and SSR
`<img>` tags. If the core is missing, outdated (< v3.8.0), or failing, the
reader simply shows the watermarked images — the site keeps working normally.

Note: a few titles carry a *third-party* watermark baked into the source
files themselves (the Jjaptoon logo is gone, but e.g. a bottom-right
`아지툰소설 novelagit.xyz` text block remains, because it was in the stored
originals). No URL path can remove that — `visitsign` only signs the exact
files in each chapter's manifest (any other key is rejected with 403,
verified live). Since v3.9.6 (shim) / v1.2.5 (downloader) the "Perbaiki watermark hulu"
checkbox performs **real unwatermarking via inverse-alpha (Fire's formula)**
using the 3 semi-transparent badge templates you provided (embedded in the
script as raw-RGBA base64 — no external fetch). For every pixel where the
badge has alpha `a > 3`, it recovers the pixel underneath:
`original = (255·watermarked − a·badge) / (255 − a)`,
then applies a light denoise blur (to kill JPEG noise amplified by the
division) and a feathered composite so the patch blends into the surrounding
artwork. The badge is **removed**, not blurred over.

Note: because these are **lossy JPEG** files with a **semi-transparent**
overlay, a perfect reconstruction is impossible — a faint ghost of the
badge can remain in high-contrast areas. If a ghost persists, raise
`UNWM.ALPHA_ADJUST` (0.9–1.1) in the script to better match the actual
rendered opacity.

The download panel also **auto-recreates on SPA navigation** (every 2 s) so
it no longer requires a page refresh when moving between chapters.

**Crypto note:** the visitsign signature is RSA-PKCS1-v1.5 of a fixed
string. On runtimes whose WebCrypto is partial (AES works but RSA import
fails with `Algorithm: Unrecognized name` — some WebViews/sandboxes), v1.2 /
core v3.8.2 fall back to a pure-JS BigInt implementation of the same
padding, so signing still works without WebCrypto RSA.

**Downloader:** the panel (bottom-right corner, reader pages only) fetches
signed CDN URLs via the site's own `/api/file/visitsign` endpoint (AES/RSA
encrypted, mirrors the site's request flow), then downloads all pages
concurrently. The ZIP is built in-memory (store method, images are already
compressed). "Per-gambar" mode saves each file individually via `a[download]`.

## Troubleshooting

- Open the DevTools console on a reader page and look for `[jjaptoon-nowm]` lines:
  - `shim v… aktif` … `core v… terdeteksi — swap aktif` → clean path is up.
  - `swap visitsign full cartoon/upload/…` → a clean image was delivered.
  - `swap gagal, pakai respons asli` → core fetch failed (the reader falls back to watermarked); share the console log.
  - `core v3.7.x terlalu lama — update core ke v3.8.0+` → the installed core script is outdated; reinstall `jjaptoon-anti-watermark-core.user.js` (swap stays off until then).
  - `IDB cache dihapus: …` → the site's persisted image cache was cleared (normal, one-time; stale watermarked blobs no longer shortcut the clean path).
- Downloader: look for `[jjaptoon-dl]` lines. `selesai: 168 gambar` = success.
  `ERROR: …` → share the console log.
  - `ERROR: public key RSA tidak valid (…)` → older build (pre-v1.2). Update the
    script; v1.2 falls back to pure-JS signing when WebCrypto lacks RSA.
  - `visitsign code 403` / "N batch tak bisa ditandatangani" → the site
    rotated the chapter's object paths (the manifest changed). Reload the
    reader page so the downloader reads the fresh `reader-start`, then retry.
  - `patch hulu diterapkan` / `patch gagal, pakai byte bersih tanpa patch` →
    the opt-in corner patch applied / failed on one page (that page is saved
    unpatched, the rest continue).
- The first image after a clean swap can take a moment to appear (bytes are pulled
  through the extension XHR, a few MB for large pages) — a brief broken-image
  flicker is expected, not an error.
- The ZIP mode for a long chapter (100+ pages) can use significant RAM (a few
  hundred MB). Use "Per-gambar" mode on memory-constrained mobile browsers.
- The site domain rotates (`prod.jjaptoon009` / `010` / …). The scripts cover
  the known set plus a generic include, and the clean-image host is read from
  the page config on each load, so rotations are handled automatically.
