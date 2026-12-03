# portnumber5000

Browser port of GTA V. `index.html` is only the **page shell**: the loading
screen, the input bridge and the diagnostics. The engine itself
(`game.wasm` 63 MB, `game.js`, `loader.js`, the GPU and io workers, the shader
packs) and **19.5 GB** of game data live upstream at `playgta5.org`, and the page
only boots when it is served **cross-origin isolated** (COOP + COEP headers).

## Why it froze at 5-6 % (not memory)

Served as a static file the page never starts the engine at all: no workers, no
download, and the progress bar creeps to exactly 6 % (its own creep cap) before
the watchdog guesses "out of memory". A faster device changes nothing, because
the page never got as far as using one. The loading screen now says which step is
missing instead of guessing.

## GitHub Pages cannot host this

Three hard blockers, all verifiable with `curl -I`:

| Blocker | GitHub Pages | What this port needs |
| --- | --- | --- |
| Isolation headers | cannot send any custom header | `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp` (SharedArrayBuffer, required for the engine's threads) |
| Game data | 1 GB published site, 100 MB per file | 19.5 GB (5814 files in `data/manifest.json`) |
| Borrowing upstream | no proxying | `playgta5.org` sends `Cross-Origin-Resource-Policy: same-origin` and **no** `Access-Control-Allow-Origin`, so another origin can neither fetch its files nor frame it |

A service worker can fake the headers on Pages, but the 19.5 GB still has to come
from somewhere, and upstream refuses cross-origin reads. So the page needs a host
that can proxy server-side.

## Deploy (works, free)

**Cloudflare Pages** — `_worker.js` in this repo is the whole server: it serves
these static files with COOP/COEP and proxies `/b`, `/data`, `/game`, `/shaders`
and `/log` to `playgta5.org` (Range passthrough, so the 63 MB wasm and the data
blocks stream and resume).

1. Cloudflare dashboard → Workers & Pages → Create → Pages → Connect to Git →
   pick `everybodysim/portnumber5000`
2. Framework preset: **None**, Build command: *(empty)*, Build output directory: `.`
3. Save and deploy. Every push redeploys.

Or from a terminal: `npx wrangler pages deploy .`

`netlify.toml` and `vercel.json` do the same on those hosts if you prefer them.

Verified: booting this repo's `index.html` through `_worker.js` (local `wrangler
pages dev`) reaches the start menu — `66%`, "Choose Story Mode, Sandbox Mode, or
Chromebook Mode", 474 MB of game data streamed.

## Run locally instead

```sh
python3 server.py        # http://localhost:5000
```

Standard library only, Python 3.8+. `PORT=8080 python3 server.py` if 5000 is taken.

## If it stops early

| What the screen says | What it means |
| --- | --- |
| `This host is missing the engine loader (...: HTTP 404)` | the page was opened as a static file instead of through the proxy |
| `not cross-origin isolated` | the host is not sending COOP/COEP |
| `No progress for N s (last step: Downloading and compiling the engine (3 MB))` | the download stalled at that many MB; reload |
| `The game stopped (...): this looks like a lack of memory` | a real crash report from the engine threads |
