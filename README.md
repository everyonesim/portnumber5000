# portnumber5000

Browser port of GTA V. `index.html` is only the **page shell**: the loading
screen, the input bridge and the diagnostics. The engine itself
(`game.wasm` 63 MB, `game.js`, `loader.js`, the GPU and io workers, the shader
packs) and the ~1.3 GB of game data live upstream, and the page only boots when
it is served **cross-origin isolated** (COOP/COEP headers).

That is why opening this repo as a static site (GitHub Pages, `file://`,
`python3 -m http.server`) freezes at **5-6 %**: the browser never lets the page
create its workers, nothing is downloaded, and after 30 s of silence the page
guesses "out of memory". It is not memory. A faster device changes nothing,
because the page never got as far as using one.

## Run it

```sh
python3 server.py
```

Then open <http://localhost:5000>.

`server.py` (standard library only, Python 3.8+):

* serves `index.html` with `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`
* proxies `/b/...`, `/data/...`, `/game/...`, `/shaders...` and `/log` to
  `playgta5.org`, so the engine files are same-origin and Range requests
  (streaming, resuming the 63 MB wasm) pass through unchanged

`PORT=8080 python3 server.py` if 5000 is taken. Keep the window open while
playing; Ctrl+C stops it.

## If it still stops early

The loading screen now names the step instead of blaming memory:

| What it says | What it means |
| --- | --- |
| `This host is missing the engine loader (...: HTTP 404)` | you opened the page as a static file instead of running `server.py` |
| `not cross-origin isolated` | the host is not sending COOP/COEP; use `server.py` |
| `No progress for N s (last step: Downloading and compiling the engine (3 MB))` | the download stalled at that many MB: the network cut it, reload to resume from scratch |
| `The game stopped (...): this looks like a lack of memory` | a real crash report from the engine threads |
