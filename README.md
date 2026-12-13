# JJaptoon Anti-Watermark

Tampermonkey / Violentmonkey script(s) that remove the watermark (site logo)
baked into comic reader images on `prod.jjaptoonXXX.com`, plus a standalone
chapter image downloader.

## Files

| File | Role |
|---|---|
| `jjaptoon-anti-watermark.user.js` | **Shim** (page context) — intercepts the reader's watermarked image fetches and swaps them for clean bytes |
| `jjaptoon-anti-watermark-core.user.js` | **Core** (isolated context) — fetches the clean bytes from the image CDN via extension XHR (no CORS limit) and hands them back to the shim |
| `jjaptoon-download-images.user.js` | **Downloader** (isolated context) — standalone: downloads all pages of the current chapter as a ZIP archive or individual files, no anti-watermark scripts needed |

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
the image pipeline). The clean originals live on a separate CDN host, but that
host only allows browser CORS requests from older site origins — so a plain
page script cannot `fetch()` them on the current domain. The core script runs
in the extension context, where CORS does not apply; the shim (page context)
intercepts the reader's own image fetches and substitutes the clean bytes.
If the core is missing or failing, the reader simply shows the watermarked
images — the site keeps working normally.

**Downloader:** the panel (bottom-right corner, reader pages only) fetches
signed CDN URLs via the site's own `/api/file/visitsign` endpoint (AES/RSA
encrypted, mirrors the site's request flow), then downloads all pages
concurrently. The ZIP is built in-memory (store method, images are already
compressed). "Per-gambar" mode saves each file individually via `a[download]`.

## Troubleshooting

- Open the DevTools console on a reader page and look for `[jjaptoon-nowm]` lines:
  - `shim v… aktif` … `core v… terdeteksi — swap aktif` → clean path is up.
  - `swap full https://image-…` → a clean image was delivered.
  - `swap gagal, pakai respons asli` → core fetch failed (the reader falls back to watermarked); share the console log.
  - `IDB cache dihapus: …` → the site's persisted image cache was cleared (normal, one-time; stale watermarked blobs no longer shortcut the clean path).
- Downloader: look for `[jjaptoon-dl]` lines. `selesai: 168 gambar` = success.
  `ERROR: …` → share the console log.
- The first image after a clean swap can take a moment to appear (bytes are pulled
  through the extension XHR, a few MB for large pages) — a brief broken-image
  flicker is expected, not an error.
- The ZIP mode for a long chapter (100+ pages) can use significant RAM (a few
  hundred MB). Use "Per-gambar" mode on memory-constrained mobile browsers.
- The site domain rotates (`prod.jjaptoon009` / `010` / …). The scripts cover
  the known set plus a generic include, and the clean-image host is read from
  the page config on each load, so rotations are handled automatically.
