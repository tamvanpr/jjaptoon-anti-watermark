# jjaptoon-anti-watermark

A [Tampermonkey] userscript that removes the site watermark from reader images on Jjaptoon.

[Tampermonkey]: https://www.tampermonkey.net/

## What it does

The Jjaptoon reader serves images through an endpoint that bakes the site logo into the picture bytes. This script fetches the original image in the background, rebuilds the reader tiles from it in your browser, and displays them without the watermark. If anything fails, it quietly falls back to the normal (watermarked) images so the site keeps working.

Nothing else on the site is modified; the script only affects how reader pages look.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (Chrome/Edge/Firefox).
2. Open this link in your browser and confirm the install:
   <https://raw.githubusercontent.com/tamvanpr/jjaptoon-anti-watermark/main/jjaptoon-anti-watermark.user.js>

## Automatic updates

The script registers its `@updateURL` and `@downloadURL`, so Tampermonkey checks for new versions automatically and updates it in place. You do not need to re-install.

## Disabling

Toggle the script off in Tampermonkey, or set `DEBUG`/install state as you normally would. The script also self-disables on a reader page if the clean path is unreachable, to avoid breaking the reader.

## License

MIT
