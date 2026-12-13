# JJaptoon Anti-Watermark

Tampermonkey script(s) that remove the watermark (site logo) baked into comic
reader images on `prod.jjaptoonXXX.com`.

## Files

| File | Role |
|---|---|
| `jjaptoon-anti-watermark.user.js` | **Shim** (page context) — intercepts the reader's watermarked image fetches and swaps them for clean bytes |
| `jjaptoon-anti-watermark-core.user.js` | **Core** (isolated context) — fetches the clean bytes from the image CDN via extension XHR (no CORS limit) and hands them back to the shim |

Both scripts are required; each auto-updates independently via its `@updateURL`.

## Install

1. `https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark.user.js`
2. `https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark-core.user.js`

Enable both in Tampermonkey. (Existing installs of the shim auto-update in place.)

## How it works

The reader displays server-side watermarked images (the logo is composited by
the image pipeline). The clean originals live on a separate CDN host, but that
host only allows browser CORS requests from older site origins — so a plain
page script cannot `fetch()` them on the current domain. The core script runs
in the extension context, where CORS does not apply; the shim (page context)
intercepts the reader's own image fetches and substitutes the clean bytes.
If the core is missing or failing, the reader simply shows the watermarked
images — the site keeps working normally.

## Troubleshooting

- Open the DevTools console on a reader page and look for `[jjaptoon-nowm]` lines:
  - `shim v… aktif` … `core v… terdeteksi — swap aktif` → clean path is up.
  - `swap full https://image-…` → a clean image was delivered.
  - `swap gagal, pakai respons asli` → core fetch failed (the reader falls back to watermarked); share the console log.
  - `IDB cache dihapus: …` → the site's persisted image cache was cleared (normal, one-time; stale watermarked blobs no longer shortcut the clean path).
- The first image after a clean swap can take a moment to appear (bytes are pulled
  through the extension XHR, a few MB for large pages) — a brief broken-image
  flicker is expected, not an error.
- Current builds render the first pages as server-signed `<img>` tags and inline
  the very first page as a watermarked `data:` webp. The shim re-hosts both to
  the clean CDN with CORS disabled for the element (`crossorigin` removed).
  If you see the logo on only the first few pages, the scripts are out of date:
  restart the browser/app so Tampermonkey pulls the latest versions.
- The site domain rotates (`prod.jjaptoon009` / `010` / …). The scripts cover
  the known set plus a generic include, and the clean-image host is read from
  the page config on each load, so rotations are handled automatically.
