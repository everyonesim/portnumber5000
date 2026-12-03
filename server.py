#!/usr/bin/env python3
"""portnumber5000 - run the GTA V browser port locally.

index.html is only the page shell. The engine it boots (game.wasm, game.js,
loader.js, the GPU/io workers, shaders) and the game data (/data/) are served
by the upstream host, and the page only works when it is *cross-origin
isolated* (COOP/COEP), which GitHub Pages cannot send. Served as a static file
the page never starts the engine and after 30 s of silence it guesses that the
device ran out of memory. That guess is wrong: nothing was ever downloaded.

This script fixes both halves:

  * serves index.html (and anything else in this folder) with
    Cross-Origin-Opener-Policy: same-origin and
    Cross-Origin-Embedder-Policy: require-corp
  * proxies /b/..., /data/..., /game/..., /shaders... and /log to the upstream
    host, so the engine files and the data are same-origin and the browser lets
    the page create its workers

Usage:
    python3 server.py                 # http://localhost:5000
    PORT=8080 python3 server.py
    UPSTREAM=playgta5.org python3 server.py

Python 3.8+, standard library only. Range requests are passed through, so the
63 MB game.wasm streams (and resumes) the way it does on the real host.
"""

import http.client
import http.server
import os
import sys
import urllib.parse

UPSTREAM = os.environ.get("UPSTREAM", "playgta5.org")
UPSTREAM_PORT = int(os.environ.get("UPSTREAM_PORT", "443"))
PORT = int(os.environ.get("PORT", "5000"))
ROOT = os.path.dirname(os.path.abspath(__file__))

# Everything the engine fetches that lives upstream instead of in this repo.
PROXY_PREFIXES = ("/b/", "/data/", "/game/", "/shaders")
PROXY_EXACT = ("/log",)

CHUNK = 256 * 1024

HOP_BY_HOP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade",
}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".css": "text/css; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
}


def is_proxied(path):
    p = urllib.parse.urlsplit(path).path
    return p in PROXY_EXACT or p.startswith(PROXY_PREFIXES)


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "portnumber5000/1.0"

    # quieter, but keep the lines that matter (errors and proxied 4xx/5xx)
    def log_message(self, fmt, *args):
        line = fmt % args
        if " 200 " in line or " 206 " in line or " 304 " in line:
            return
        sys.stderr.write("[local] %s\n" % line)

    # ---- cross-origin isolation: the page refuses to boot without these ----
    def isolation_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")

    def do_HEAD(self):
        self.handle_any(head_only=True)

    def do_GET(self):
        self.handle_any()

    def do_POST(self):
        self.handle_any()

    def handle_any(self, head_only=False):
        try:
            if is_proxied(self.path):
                self.proxy(head_only)
            else:
                self.serve_local(head_only)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # never kill the server over one request
            sys.stderr.write("[local] %s failed: %r\n" % (self.path, exc))
            try:
                self.send_error(502, "proxy error: %s" % exc)
            except Exception:
                pass

    # ---- local files ----
    def serve_local(self, head_only):
        path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
        if path.endswith("/"):
            path += "index.html"
        target = os.path.abspath(os.path.join(ROOT, path.lstrip("/")))
        if not target.startswith(ROOT) or not os.path.isfile(target):
            body = (
                "404 - %s is not in this repo.\n\n"
                "This page is only the shell: the engine lives upstream and is\n"
                "proxied by server.py. Run  python3 server.py  and open\n"
                "http://localhost:%d instead of opening the file directly.\n"
                % (path, PORT)
            ).encode()
            self.send_response(404)
            self.isolation_headers()
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if not head_only:
                self.wfile.write(body)
            return
        size = os.path.getsize(target)
        ext = os.path.splitext(target)[1].lower()
        self.send_response(200)
        self.isolation_headers()
        self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(size))
        # the page is small and must not be stale after an edit
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if head_only:
            return
        with open(target, "rb") as fh:
            while True:
                chunk = fh.read(CHUNK)
                if not chunk:
                    break
                self.wfile.write(chunk)

    # ---- upstream files ----
    def proxy(self, head_only):
        length = 0
        if self.command == "POST":
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b""
        else:
            body = None

        conn = http.client.HTTPSConnection(UPSTREAM, UPSTREAM_PORT, timeout=120)
        headers = {"Host": UPSTREAM, "User-Agent": "portnumber5000-local/1.0"}
        for key in ("Range", "If-None-Match", "If-Modified-Since", "Content-Type", "Accept"):
            val = self.headers.get(key)
            if val:
                headers[key] = val
        if body is not None:
            headers["Content-Length"] = str(len(body))

        try:
            conn.request(self.command, self.path, body=body, headers=headers)
            resp = conn.getresponse()
        except Exception:
            conn.close()
            raise

        self.send_response(resp.status)
        for key, val in resp.getheaders():
            if key.lower() in HOP_BY_HOP:
                continue
            if key.lower().startswith("cross-origin-"):
                continue  # replaced by ours below
            if key.lower() == "content-length":
                continue  # sent once, from the upstream value, below
            self.send_header(key, val)
        self.isolation_headers()
        if resp.status in (204, 304):
            self.end_headers()
        else:
            self.send_header("Content-Length", resp.getheader("Content-Length") or "0")
            self.end_headers()
            if not head_only:
                try:
                    while True:
                        chunk = resp.read(CHUNK)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    pass
        conn.close()


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128


def main():
    try:
        httpd = Server(("0.0.0.0", PORT), Handler)
    except OSError as exc:
        sys.stderr.write(
            "could not listen on port %d (%s) - another server is probably using it.\n"
            "try: PORT=5001 python3 server.py\n" % (PORT, exc)
        )
        return 1
    print("portnumber5000 -> http://localhost:%d   (upstream: %s)" % (PORT, UPSTREAM))
    print("keep this window open while you play; Ctrl+C stops it")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
