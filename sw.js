// GitHub Pages cannot send headers, so this service worker does the two things the page needs and a static host
// cannot do by itself:
//
//  1. Isolation. Every same-origin response is re-served with Cross-Origin-Opener-Policy: same-origin and
//     Cross-Origin-Embedder-Policy: require-corp, so the page becomes cross-origin isolated and the engine can
//     allocate SharedArrayBuffer and start its threads. index.html registers this worker when it is not isolated
//     and reloads once.
//
//  2. Game data. The engine streams 19.5 GB of archives out of /data/; that lives in this repo's `game-assets`
//     branch (mirror/chunk-NNN.bin, 90 MB each) because GitHub Pages caps a site at 1 GB. raw.githubusercontent.com
//     serves those chunks with CORS and Range, and this worker answers the engine's Range reads and its batched
//     POST /data/batch from them.
//
// Hosts that can proxy (_worker.js on Cloudflare Pages, server.py locally) are already cross-origin isolated, so
// index.html never registers this worker there and the live upstream data is used instead.

const ENGINE_LOG = [];		// the engine's own last words: the page and its threads POST them to /log
const MISSES = new Map();		// data the engine asked for that the mirror does not hold: path -> [first, last, requests]
const SCOPE = self.location.pathname.replace(/\/sw\.js$/, '');		// '' at the domain root, '/portnumber5000' on a project site
const DATA_PREFIX = SCOPE + '/data/';
const GITHUB = self.location.hostname.endsWith('.github.io');
const ACCOUNT = GITHUB ? self.location.hostname.split('.')[0] : 'everyonesim';
const REPO = GITHUB ? (self.location.pathname.split('/')[1] || 'portnumber5000') : 'portnumber5000';
const MIRROR = 'https://raw.githubusercontent.com/' + ACCOUNT + '/' + REPO + '/game-assets/mirror/';
// The mirror outgrew one repository (GitHub stops a repo near 5 GB), so chunks can live in a second one. The index
// carries `bases` (one URL per repository) and `chunkBase` (which repository each chunk is in).
const MIRROR2 = 'https://raw.githubusercontent.com/' + ACCOUNT + '/' + REPO + '-data/main/mirror/';
const chunkUrl = (idx, ci) => {
	const b = (idx && idx.chunkBase && idx.chunkBase[ci]) || 0;
	return ((idx && idx.bases && idx.bases[b]) || (b === 1 ? MIRROR2 : MIRROR));
};
const JSON_FILES = ['manifest.json', 'bootset.json', 'bootset_low.json'];

let indexPromise = null;
function getIndex() {
	if (!indexPromise) {
		// The mirror grows with every push, and raw.githubusercontent.com caches by path: a bare index.json (even with a
		// query string) came back stale for minutes after each push, so the page kept reporting files that were already
		// mirrored and kept stopping at 63%. Ask the GitHub API for the branch head and read the index at that commit:
		// that URL never existed before, so it can never be served from a cache.
		indexPromise = (async () => {
			let url = MIRROR + 'index.json?v=' + Date.now();
			try {
				const b = await fetch('https://api.github.com/repos/' + ACCOUNT + '/' + REPO + '/branches/game-assets', { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } });
				if (b.ok) {
					const sha = ((await b.json()) || {}).commit;
					if (sha && sha.sha) url = MIRROR.replace('/game-assets/', '/' + sha.sha + '/') + 'index.json';
				}
			} catch (e) { /* offline or rate limited: fall back to the branch URL */ }
			return fetch(url, { cache: 'no-store' });
		})()
			.then((r) => (r.ok ? r.json() : null))
			.catch(() => null);
	}
	return indexPromise;
}

// Reads are served in 4 MB aligned spans kept in memory (24 of them, ~96 MB). The engine asks for the archives in
// thousands of small ranges; one request per range to raw.githubusercontent.com is what made the boot crawl to a stop
// at 63% (and raw starts refusing bursts). One request per 4 MB instead.
const SPAN = 4 * 1024 * 1024;
const spanCache = new Map(), spanOrder = [];
async function getSpan(base, name, idx) {
	const key = name + ':' + idx;
	const hit = spanCache.get(key);
	if (hit) {
		const at = spanOrder.indexOf(key);
		if (at >= 0) spanOrder.splice(at, 1);
		spanOrder.push(key);
		return hit;
	}
	const start = idx * SPAN;
	const r = await fetch(base + name, { headers: { Range: 'bytes=' + start + '-' + (start + SPAN - 1) } });
	if (r.status !== 206 && r.status !== 200) throw new Error('chunk ' + name + ' HTTP ' + r.status);
	let buf = new Uint8Array(await r.arrayBuffer());
	if (r.status === 200 && buf.length > SPAN) buf = buf.subarray(start, start + SPAN);
	spanCache.set(key, buf);
	spanOrder.push(key);
	while (spanOrder.length > 24) spanCache.delete(spanOrder.shift());
	return buf;
}

async function fetchChunk(name, off, len, base) {
	const out = new Uint8Array(len);
	let done = 0;
	while (done < len) {
		const abs = off + done;
		const idx = Math.floor(abs / SPAN);
		const span = await getSpan(base || MIRROR, name, idx);
		const from = abs - idx * SPAN;
		const n = Math.min(len - done, span.length - from);
		if (n <= 0) break;
		out.set(span.subarray(from, from + n), done);
		done += n;
	}
	return out;
}

function noteMiss(path, a, b) {
	const m = MISSES.get(path);
	if (m) { m[0] = Math.min(m[0], a); m[1] = Math.max(m[1], b); m[2]++; }
	else MISSES.set(path, [a, b, 1]);
}

// Bytes [a,b] of one archive file. ALWAYS exactly b-a+1 bytes: the engine's reader takes the length it asked for and
// dies on a short answer ("THREAD REJECTION (main): RuntimeError: unreachable"), which is what stopped it at 63%.
// Ranges the mirror does not hold come back as zeros of the right length, so every offset stays aligned; the missing
// paths are counted for the bar instead of failing the read.
async function readRange(idx, path, a, b) {
	const out = new Uint8Array(b - a + 1);
	const runs = (idx.files[path] || []).filter((r) => r[1] >= a && r[0] <= b).sort((x, y) => x[0] - y[0]);
	if (!runs.length) { noteMiss(path, a, b); return null; }
	const spans = new Map(), pieces = [];
	let covered = 0;
	for (const r of runs) {
		const s = Math.max(r[0], a), e = Math.min(r[1], b);
		if (s > e) continue;
		const off = r[3] + (s - r[0]);
		pieces.push({ chunk: r[2], off, len: e - s + 1, dest: s - a });
		covered += e - s + 1;
		const sp = spans.get(r[2]);
		if (!sp) spans.set(r[2], [off, off + e - s]);
		else { sp[0] = Math.min(sp[0], off); sp[1] = Math.max(sp[1], off + e - s); }
	}
	const bufs = new Map();
	await Promise.all([...spans].map(async ([c, [lo, hi]]) => {
		bufs.set(c, new Uint8Array(await fetchChunk(idx.chunks[c], lo, hi - lo + 1, chunkUrl(idx, c))));
	}));
	for (const pc of pieces) {
		const src = bufs.get(pc.chunk), from = pc.off - spans.get(pc.chunk)[0];
		if (src && from >= 0 && from + pc.len <= src.length) out.set(src.subarray(from, from + pc.len), pc.dest);
	}
	if (covered < out.length) { noteMiss(path, a, b); return null; }		// never hand the engine bytes we do not have: it parses them as structures and the renderer dies with SIGILL
	return out;
}

async function dataResponse(req, url) {
	const path = decodeURIComponent(url.pathname.slice(DATA_PREFIX.length));
	if (JSON_FILES.includes(path)) return fetch(MIRROR + path, { cache: 'force-cache' });
	if (path.startsWith('batchc/')) return new Response('', { status: 404 });	// not prebuilt: the engine falls back to POST batch
	const idx = await getIndex();
	if (!idx) return new Response('mirror index unavailable', { status: 503 });

	if (req.method === 'POST' && path === 'batch') {
		const runs = JSON.parse(await req.text());
		const parts = [], lens = [];
		for (const [p, start, end] of runs) {
			const buf = await readRange(idx, p, start, end);
			lens.push(buf ? buf.length : 0);
			if (buf) parts.push(buf);
		}
		return new Response(new Blob(parts), {
			status: 200,
			headers: { 'Content-Type': 'application/octet-stream', 'X-Run-Lengths': lens.join(',') },
		});
	}

	const size = (idx.sizes || {})[path] || 0;
	const m = /bytes=(\d+)-(\d*)/.exec(req.headers.get('Range') || '');
	if (!m) return new Response('range required', { status: 400 });
	const a = +m[1], b = m[2] ? +m[2] : (size ? size - 1 : a + 262143);
	const buf = await readRange(idx, path, a, b);
	if (!buf) return new Response('mirror has no bytes for ' + path + ' ' + a + '-' + b, { status: 503 });
	return new Response(buf, {
		status: 206,
		headers: {
			'Content-Type': 'application/octet-stream',
			'Accept-Ranges': 'bytes',
			'Content-Length': String(buf.length),
			'Content-Range': 'bytes ' + a + '-' + (a + buf.length - 1) + '/' + (size || '*'),
		},
	});
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
	const req = event.request;
	const url = new URL(req.url);
	if (url.origin !== self.location.origin) return;		// raw.githubusercontent and friends: untouched
	if (url.pathname === SCOPE + '/__miss') { event.respondWith(Response.json([...MISSES].map(([path, v]) => ({ path, first: v[0], last: v[1], n: v[2] })).sort((a, b) => b.n - a.n))); return; }
	if (url.pathname.startsWith(DATA_PREFIX)) { event.respondWith(dataResponse(req, url)); return; }
	if (url.pathname === SCOPE + '/log') {
		event.respondWith((async () => {
			try {
				const body = await req.text();
				for (const line of body.split('\n')) if (line.trim()) ENGINE_LOG.push(line.slice(0, 400));
				while (ENGINE_LOG.length > 400) ENGINE_LOG.shift();
			} catch (e) { /* ignore */ }
			return new Response('', { status: 204 });
		})());
		return;
	}
	if (url.pathname === SCOPE + '/__log') { event.respondWith(new Response(ENGINE_LOG.join('\n'), { headers: { 'Content-Type': 'text/plain' } })); return; }
	event.respondWith(fetch(req).then((res) => {
		if (res.status === 0) return res;
		const headers = new Headers(res.headers);
		headers.set('Cross-Origin-Opener-Policy', 'same-origin');
		headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
		return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
	}));
});
