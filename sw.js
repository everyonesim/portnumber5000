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

const MISSES = new Map();		// data the engine asked for that the mirror does not hold: path -> [first, last, requests]
const SCOPE = self.location.pathname.replace(/\/sw\.js$/, '');		// '' at the domain root, '/portnumber5000' on a project site
const DATA_PREFIX = SCOPE + '/data/';
const GITHUB = self.location.hostname.endsWith('.github.io');
const ACCOUNT = GITHUB ? self.location.hostname.split('.')[0] : 'everyonesim';
const REPO = GITHUB ? (self.location.pathname.split('/')[1] || 'portnumber5000') : 'portnumber5000';
const MIRROR = 'https://raw.githubusercontent.com/' + ACCOUNT + '/' + REPO + '/game-assets/mirror/';
const JSON_FILES = ['manifest.json', 'bootset.json', 'bootset_low.json'];

let indexPromise = null;
function getIndex() {
	if (!indexPromise) {
		indexPromise = fetch(MIRROR + 'index.json', { cache: 'force-cache' })
			.then((r) => (r.ok ? r.json() : null))
			.catch(() => null);
	}
	return indexPromise;
}

async function fetchChunk(name, off, len) {
	const r = await fetch(MIRROR + name, { headers: { Range: 'bytes=' + off + '-' + (off + len - 1) } });
	if (r.status !== 206 && r.status !== 200) throw new Error('chunk ' + name + ' HTTP ' + r.status);
	const buf = await r.arrayBuffer();
	if (r.status === 200 && buf.byteLength > len) return buf.slice(off, off + len);
	return buf;
}

// Bytes [a,b] of one archive file, out of the contiguous run the mirror recorded for it. The mirror only holds the
// ranges the engine actually read at boot, so a read that reaches past them returns the covered prefix (a short 206)
// instead of inventing bytes.
async function readRange(idx, path, a, b) {
	const runs = (idx.files[path] || []).filter((r) => r[1] >= a && r[0] <= b).sort((x, y) => x[0] - y[0]);
	if (!runs.length) return new Uint8Array(0);
	const start = Math.max(runs[0][0], a);
	let end = Math.min(runs[0][1], b);
	for (let i = 1; i < runs.length; i++) {
		const prev = runs[i - 1], r = runs[i];
		const prevChunkEnd = prev[3] + (prev[1] - prev[0]);
		if (r[0] <= end + 1 && r[2] === prev[2] && r[3] === prevChunkEnd + 1) end = Math.min(r[1], b);
		else break;
	}
	const spans = new Map(), pieces = [];
	for (const r of runs) {
		const s = Math.max(r[0], start), e = Math.min(r[1], end);
		if (s > e) continue;
		const off = r[3] + (s - r[0]);
		pieces.push({ chunk: r[2], off, len: e - s + 1, dest: s - start });
		const sp = spans.get(r[2]);
		if (!sp) spans.set(r[2], [off, off + e - s]);
		else { sp[0] = Math.min(sp[0], off); sp[1] = Math.max(sp[1], off + e - s); }
	}
	const bufs = new Map();
	await Promise.all([...spans].map(async ([c, [lo, hi]]) => {
		bufs.set(c, new Uint8Array(await fetchChunk(idx.chunks[c], lo, hi - lo + 1)));
	}));
	const out = new Uint8Array(end - start + 1);
	for (const pc of pieces) {
		const base = spans.get(pc.chunk)[0];
		out.set(bufs.get(pc.chunk).subarray(pc.off - base, pc.off - base + pc.len), pc.dest);
	}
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
			lens.push(buf.length);
			parts.push(buf);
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
	if (!buf.length) return new Response('', { status: 404 });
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
	if (url.pathname === SCOPE + '/log') { event.respondWith(new Response('', { status: 204 })); return; }
	event.respondWith(fetch(req).then((res) => {
		if (res.status === 0) return res;
		const headers = new Headers(res.headers);
		headers.set('Cross-Origin-Opener-Policy', 'same-origin');
		headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
		return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
	}));
});
