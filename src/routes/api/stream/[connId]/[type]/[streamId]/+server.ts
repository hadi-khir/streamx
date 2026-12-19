import { error } from '@sveltejs/kit';
import { requireConnectionApi } from '$lib/server/connections';
import { buildStreamUrl, isPrivateHost } from '$lib/server/xtream';
import { isWatching, notePlayback, yieldForPlayback } from '$lib/server/downloads';
import { releaseTranscode } from '$lib/server/transcode';
import type { RequestHandler } from './$types';

const UA = 'StreamX/1.0';
const HEADER_TIMEOUT = 30_000;

/**
 * Give the provider 30s to answer, then let the body run as long as it needs.
 * A plain AbortSignal.timeout covers the whole response, which cuts a movie
 * off mid-transfer — fatal for a download, and for any player that streams a
 * title over one long request instead of re-asking by range.
 */
const MAX_REDIRECTS = 5;

// Most providers allow one connection at a time, and take a moment to notice the last
// one has gone. Changing channel, or reconnecting after a hang, asks for the next
// stream before then and is refused; asked again a moment later, it isn't.
const BUSY_RETRIES = 2;
const BUSY_WAIT = 1_500;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Refused extends Error {}

/**
 * A request that follows redirects itself, so that each address on the way can be
 * looked at first. The provider's own server (`own`, its origin) is always fine;
 * anywhere else has to be a public address. Otherwise a playlist or a redirect
 * could point this server at its own machine or network and read back the answer.
 */
async function fetchPublic(url: string, init: RequestInit, own: string): Promise<Response> {
	let current = url;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const target = new URL(current);
		if (target.origin !== own && isPrivateHost(target.hostname)) throw new Refused('Not a public address');
		const res = await fetch(current, { ...init, redirect: 'manual' });
		const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
		if (!location) return res;
		res.body?.cancel().catch(() => {});
		current = new URL(location, current).toString();
	}
	throw new Error('Too many redirects');
}

async function openStream(url: string, headers: Record<string, string>, client: AbortSignal, own: string): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), HEADER_TIMEOUT);
	// The browser has gone (the player moved on to another source, or sought
	// elsewhere): don't hold the provider's one connection open for an answer
	// nobody is waiting for. Once the answer has started, closing the response
	// closes the provider's side with it.
	const gone = () => controller.abort();
	client.addEventListener('abort', gone, { once: true });
	if (client.aborted) controller.abort();
	try {
		return await fetchPublic(url, { signal: controller.signal, headers }, own);
	} finally {
		clearTimeout(timer);
		client.removeEventListener('abort', gone);
	}
}

/** The browser stopped waiting; there's nobody to answer. */
const clientGone = () => new Response(null, { status: 499 });

// The hosts each connection's playlists have pointed at. A segment request names
// a whole URL, and without this check anyone signed in could have the server
// fetch any address it can reach, its own network included.
const segmentHosts = new Map<number, Set<string>>();
const MAX_HOSTS = 300;

function allowHost(connId: number, url: string) {
	let hosts = segmentHosts.get(connId);
	if (!hosts) segmentHosts.set(connId, (hosts = new Set()));
	try {
		const { origin } = new URL(url);
		if (hosts.size >= MAX_HOSTS && !hosts.has(origin)) hosts.delete(hosts.values().next().value!);
		hosts.add(origin);
	} catch {
		// Not a URL: the request for it will be refused
	}
}

function hostAllowed(connId: number, own: string, url: string): boolean {
	try {
		const { origin, hostname } = new URL(url);
		if (origin === own) return true;
		// A playlist naming an address on this network is not one to follow
		return !isPrivateHost(hostname) && (segmentHosts.get(connId)?.has(origin) ?? false);
	} catch {
		return false;
	}
}

/**
 * Proxies streams through the backend so provider credentials never reach the
 * browser. Rewrites m3u8 playlists so segments and sub-playlists also route
 * through this endpoint. Forwards Range headers for VOD seeking.
 */
export const GET: RequestHandler = async ({ params, url, request, locals }) => {
	const user = locals.user!;
	const conn = requireConnectionApi(user, Number(params.connId));

	const { type, streamId } = params;
	if (!['live', 'movie', 'series'].includes(type)) error(400, 'Invalid stream type');

	const ext = url.searchParams.get('ext') ?? 'm3u8';
	if (!/^[a-zA-Z0-9]{1,10}$/.test(ext)) error(400, 'Invalid extension');

	const proxyBase = `/api/stream/${conn.id}/${type}/${streamId}`;
	// The provider's own address, which may well be on this network; everything else must be public
	const own = new URL(conn.serverUrl).origin;

	function rewriteM3u8(text: string, originUrl: string): string {
		const parsedOrigin = new URL(originUrl);
		const urlOrigin = parsedOrigin.origin;
		const baseUrl = originUrl.substring(0, originUrl.lastIndexOf('/') + 1);

		return text.replace(/^(?!#)(.+)$/gm, (match) => {
			const trimmed = match.trim();
			if (!trimmed) return match;

			let absoluteUrl: string;
			if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
				absoluteUrl = trimmed;
			} else if (trimmed.startsWith('/')) {
				absoluteUrl = urlOrigin + trimmed;
			} else {
				absoluteUrl = baseUrl + trimmed;
			}

			const isPlaylist = /\.m3u8?(\?|$)/i.test(trimmed);
			const segExt = isPlaylist ? 'm3u8' : 'ts';
			allowHost(conn.id, absoluteUrl);
			return `${proxyBase}?ext=${segExt}&seg=${encodeURIComponent(absoluteUrl)}`;
		});
	}

	// Segment / sub-playlist requests (already-absolute upstream URL in ?seg=)
	const seg = url.searchParams.get('seg');
	if (seg) {
		notePlayback(conn.id);
		if (!seg.startsWith('http://') && !seg.startsWith('https://')) {
			error(400, 'Invalid segment URL');
		}
		if (!hostAllowed(conn.id, own, seg)) error(403, 'Not part of this stream');

		let upstream: Response;
		try {
			upstream = await fetchPublic(
				seg,
				{ signal: AbortSignal.any([AbortSignal.timeout(30_000), request.signal]), headers: { 'User-Agent': UA } },
				own
			);
		} catch (e) {
			if (e instanceof Refused) error(403, 'Not part of this stream');
			// A segment that doesn't arrive is the player's to retry, not a server error
			return request.signal.aborted ? clientGone() : new Response(null, { status: 504 });
		}
		if (!upstream.ok) {
			upstream.body?.cancel().catch(() => {});
			return new Response(null, { status: upstream.status });
		}

		const ct = upstream.headers.get('content-type') ?? '';
		const isM3u8 =
			ext === 'm3u8' || ct.includes('mpegurl') || ct.includes('m3u8') || /\.m3u8?(\?|$)/i.test(seg);

		if (isM3u8) {
			const text = await upstream.text();
			return new Response(rewriteM3u8(text, upstream.url || seg), {
				headers: {
					'Content-Type': 'application/vnd.apple.mpegurl',
					'Cache-Control': 'no-store'
				}
			});
		}

		const headers = new Headers({ 'Cache-Control': 'no-store' });
		if (ct) headers.set('Content-Type', ct);
		const cl = upstream.headers.get('content-length');
		if (cl) headers.set('Content-Length', cl);
		return new Response(upstream.body, { headers });
	}

	// Before this request counts as playback itself: was something else just playing?
	const followsAnother = isWatching(conn.id);
	// A download sharing this login steps aside
	await yieldForPlayback(conn.id);
	await releaseTranscode(conn.id);
	if (request.signal.aborted) return clientGone();

	// Main stream request
	const streamUrl = buildStreamUrl(
		{ serverUrl: conn.serverUrl, username: conn.username, password: conn.password },
		type,
		streamId,
		ext
	);

	const fetchHeaders: Record<string, string> = { 'User-Agent': UA };
	const range = request.headers.get('range');
	if (range) fetchHeaders.Range = range;

	let upstream: Response;
	for (let attempt = 0; ; attempt++) {
		try {
			upstream = await openStream(streamUrl, fetchHeaders, request.signal, own);
		} catch (e) {
			if (request.signal.aborted) return clientGone();
			if (e instanceof Refused) error(502, 'The provider sent the stream somewhere it cannot be fetched from');
			error(504, 'The provider did not answer');
		}
		// Refused straight after another stream, which may be all that's wrong with it.
		// "Not found" is a different answer, and asking again wouldn't change it.
		const refused = !upstream.ok && upstream.status !== 404 && upstream.status !== 410;
		if (!refused || !followsAnother || attempt >= BUSY_RETRIES) break;
		upstream.body?.cancel().catch(() => {});
		await wait(BUSY_WAIT);
		if (request.signal.aborted) return clientGone();
	}

	if (!upstream.ok && upstream.status !== 206) {
		// Let go of the connection: an unread error page would hold it
		upstream.body?.cancel().catch(() => {});
		error(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502, 'Stream not available');
	}

	if (ext === 'm3u8') {
		const ct = upstream.headers.get('content-type') ?? '';
		const looksLikeM3u8 =
			ct.includes('mpegurl') || ct.includes('m3u8') || ct.includes('text') || ct.includes('utf-8') || !ct;

		if (!looksLikeM3u8) {
			upstream.body?.cancel().catch(() => {});
			error(415, `Server did not return an HLS playlist (got ${ct})`);
		}

		const text = await upstream.text();
		if (!text.trim().startsWith('#EXTM3U') && !text.includes('#EXT-X-')) {
			error(415, 'Server did not return a valid HLS playlist');
		}

		return new Response(rewriteM3u8(text, upstream.url || streamUrl), {
			headers: {
				'Content-Type': 'application/vnd.apple.mpegurl',
				'Cache-Control': 'no-store'
			}
		});
	}

	const headers = new Headers({ 'Cache-Control': 'no-store' });
	for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
		const val = upstream.headers.get(h);
		if (val) headers.set(h, val);
	}
	return new Response(upstream.body, { status: upstream.status, headers });
};
