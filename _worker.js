// Cloudflare Pages advanced-mode worker.
//
// GitHub Pages cannot host this game: it cannot send COOP/COEP (the page needs
// cross-origin isolation for SharedArrayBuffer), it caps a published site at 1 GB
// (the game data is 19.5 GB) and it cannot proxy. playgta5.org also sends
// `Cross-Origin-Resource-Policy: same-origin` with no `Access-Control-Allow-Origin`,
// so a page on another origin can neither fetch its files nor frame it.
//
// This worker makes one origin out of both halves: the repo's static files are
// served locally, and /b, /data, /game, /shaders and /log are proxied to the
// upstream host server-side, with COOP/COEP added so the page is cross-origin
// isolated and can start its workers. Range requests are passed through, so the
// 63 MB game.wasm and the streamed data blocks behave exactly as on the real host.

const UPSTREAM = 'https://playgta5.org';
const PROXY_PREFIXES = ['/b/', '/data/', '/game/', '/shaders'];
const PROXY_EXACT = ['/log'];

const ISOLATION = {
	'Cross-Origin-Opener-Policy': 'same-origin',
	'Cross-Origin-Embedder-Policy': 'require-corp',
	'Cross-Origin-Resource-Policy': 'same-origin',
};

function isolate(res) {
	const headers = new Headers(res.headers);
	for (const [k, v] of Object.entries(ISOLATION)) headers.set(k, v);
	// the repo's own files are edited often; never let a stale copy decide what runs
	if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'no-cache');
	return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const path = url.pathname;
		const proxied = PROXY_EXACT.includes(path) || PROXY_PREFIXES.some((p) => path.startsWith(p));

		if (!proxied) return isolate(await env.ASSETS.fetch(request));

		const headers = new Headers(request.headers);
		headers.set('host', new URL(UPSTREAM).host);
		headers.delete('cf-connecting-ip');
		headers.delete('cf-ipcountry');
		headers.delete('cf-ray');
		headers.delete('cf-visitor');
		headers.delete('x-forwarded-proto');
		headers.delete('x-real-ip');

		const init = { method: request.method, headers, redirect: 'follow' };
		if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;

		const upstream = await fetch(new URL(path + url.search, UPSTREAM).toString(), init);

		const out = new Headers();
		for (const [k, v] of upstream.headers) {
			const lk = k.toLowerCase();
			if (lk.startsWith('cross-origin-')) continue;		// replaced below
			if (lk === 'transfer-encoding' || lk === 'connection') continue;
			out.set(k, v);
		}
		for (const [k, v] of Object.entries(ISOLATION)) out.set(k, v);

		return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
	},
};
