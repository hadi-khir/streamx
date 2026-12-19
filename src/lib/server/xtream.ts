import { createHash } from 'node:crypto';
import type { Connection } from '$lib/server/db/schema';
import { dataPath, readJson, writeJson } from '$lib/server/data-dir';

export type XtreamConn = Pick<Connection, 'serverUrl' | 'username' | 'password'>;

export interface Category {
	category_id: string;
	category_name: string;
}

export interface LiveStream {
	stream_id: number;
	name: string;
	stream_icon: string;
	epg_channel_id: string | null;
	category_id: string;
}

export interface VodStream {
	stream_id: number;
	name: string;
	stream_icon: string;
	container_extension: string;
	rating: string | number | null;
	category_id: string;
	added?: string;
	tmdb_id?: string | number;
}

export interface SeriesItem {
	series_id: number;
	name: string;
	cover: string;
	plot: string | null;
	rating: string | number | null;
	category_id: string;
	last_modified?: string;
	tmdb?: string | number;
}

export interface SearchItem {
	type: 'live' | 'movie' | 'series';
	id: number;
	name: string;
	icon: string;
	ext?: string;
}

// How long an answer is taken as current, and how long a failed refresh waits before trying again
const FRESH_FOR = 5 * 60 * 1000;
const RETRY_AFTER = 30_000;
const HOUR = 60 * 60 * 1000;
const INDEX_FETCH_TIMEOUT = 60_000;

interface Entry {
	data: unknown;
	time: number;
	/** A refresh failed: don't ask again before this */
	retryAt: number;
}

/** Answers by request, the least recently used dropped first so a long session can't grow without end. */
class AnswerCache {
	private entries = new Map<string, Entry>();
	constructor(private max: number) {}

	get(key: string): Entry | undefined {
		const entry = this.entries.get(key);
		if (entry) {
			// Re-inserting moves it to the young end
			this.entries.delete(key);
			this.entries.set(key, entry);
		}
		return entry;
	}

	set(key: string, data: unknown, time = Date.now()): Entry {
		const entry = { data, time, retryAt: 0 };
		this.entries.delete(key);
		this.entries.set(key, entry);
		while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
		return entry;
	}
}

// Listings and title details are few and costly to ask for again; guide lookups are
// many and small, and would push the listings out if they shared a cache
const answers = new AnswerCache(400);
const guideAnswers = new AnswerCache(1500);
const inFlight = new Map<string, Promise<unknown>>();
const failedUntil = new Map<string, number>();

// Block requests to private/internal networks (SSRF protection)
const BLOCKED_HOSTS =
	/^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|0\.|localhost$|::1$|\[::1\]|\[?f[cd][0-9a-f]{2}:|\[?fe[89ab][0-9a-f]:)/i;

/** An address on this machine or its own network, which nothing a provider sends should lead to. */
export const isPrivateHost = (hostname: string) => BLOCKED_HOSTS.test(hostname);

export function validateServerUrl(urlStr: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(urlStr);
	} catch {
		throw new Error('Invalid server URL');
	}
	if (!['http:', 'https:'].includes(parsed.protocol)) {
		throw new Error('Server URL must use http or https');
	}
	if (BLOCKED_HOSTS.test(parsed.hostname)) {
		throw new Error('Server URL cannot point to a private/internal network');
	}
	return parsed;
}

function connKey(conn: XtreamConn): string {
	return conn.serverUrl + conn.username;
}

export function buildApiUrl(
	conn: XtreamConn,
	action: string | null,
	params: Record<string, string> = {}
): string {
	const base = conn.serverUrl.replace(/\/+$/, '');
	const url = new URL(`${base}/player_api.php`);
	url.searchParams.set('username', conn.username);
	url.searchParams.set('password', conn.password);
	if (action) url.searchParams.set('action', action);
	for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
	return url.toString();
}

export function buildStreamUrl(
	conn: XtreamConn,
	type: string,
	streamId: string | number,
	extension = 'm3u8'
): string {
	const base = conn.serverUrl.replace(/\/+$/, '');
	const typePath = type === 'live' ? 'live' : type === 'movie' ? 'movie' : 'series';
	return `${base}/${typePath}/${conn.username}/${conn.password}/${streamId}.${extension}`;
}

interface RequestOptions {
	timeout?: number;
	/**
	 * Past fresh, an answer this much older is still shown at once while a new one is
	 * fetched behind it. Listings change a few times a day and take seconds to fetch,
	 * so the wait is better spent on the visit after this one.
	 */
	staleFor?: number;
	skipCache?: boolean;
	/** Kept on disk under this name, so the first use after a restart doesn't wait either */
	persist?: string;
	/** With nothing to fall back on, how long a failure stands before the provider is asked again */
	failFor?: number;
	cache?: AnswerCache;
}

const isTimeout = (e: unknown) => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');

/** One request to the provider, with failures worded for the person who'll read them. */
async function fetchJson<T>(url: string, timeout: number): Promise<T> {
	let res: Response;
	try {
		res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
	} catch (e) {
		throw new Error(isTimeout(e) ? 'The provider took too long to answer.' : "Couldn't reach the provider.");
	}
	if (!res.ok) {
		res.body?.cancel().catch(() => {});
		throw new Error(`The provider answered with an error (${res.status}).`);
	}
	try {
		return (await res.json()) as T;
	} catch (e) {
		throw new Error(isTimeout(e) ? 'The provider took too long to answer.' : "The provider's answer couldn't be read.");
	}
}

function persistPath(conn: XtreamConn, name: string): string {
	const hash = createHash('sha1').update(connKey(conn)).digest('hex').slice(0, 16);
	return dataPath('catalog', `${hash}.${name}.json`);
}

/** Fetches and stores one answer. Callers asking for the same thing at once share the request. */
function load<T>(key: string, conn: XtreamConn, action: string, params: Record<string, string>, opts: RequestOptions): Promise<T> {
	const running = inFlight.get(key);
	if (running) return running as Promise<T>;
	const cache = opts.cache ?? answers;
	const request = (async () => {
		try {
			const data = await fetchJson<T>(buildApiUrl(conn, action, params), opts.timeout ?? 15_000);
			cache.set(key, data);
			failedUntil.delete(key);
			if (opts.persist) {
				writeJson(persistPath(conn, opts.persist), { time: Date.now(), data }).catch(() => {});
			}
			return data;
		} catch (e) {
			const entry = cache.get(key);
			if (entry) entry.retryAt = Date.now() + RETRY_AFTER;
			else if (opts.failFor) failedUntil.set(key, Date.now() + opts.failFor);
			throw e;
		} finally {
			inFlight.delete(key);
		}
	})();
	inFlight.set(key, request);
	return request;
}

async function xtreamRequest<T>(
	conn: XtreamConn,
	action: string,
	params: Record<string, string> = {},
	opts: RequestOptions = {}
): Promise<T> {
	const key = `${connKey(conn)}:${action}:${JSON.stringify(params)}`;
	const cache = opts.cache ?? answers;
	let entry: Entry | undefined;
	if (!opts.skipCache) {
		entry = cache.get(key);
		if (!entry && opts.persist && !inFlight.has(key)) {
			const saved = await readJson<{ time: number; data: unknown }>(persistPath(conn, opts.persist));
			// Someone else asking at the same moment may have put it there meanwhile
			entry = cache.get(key);
			// However old: it's shown now and replaced by the refresh it sets off
			if (!entry && saved?.data != null) {
				entry = cache.set(key, saved.data, Math.min(Number(saved.time) || 0, Date.now() - FRESH_FOR));
			}
		}
		if (entry) {
			const age = Date.now() - entry.time;
			if (age < FRESH_FOR) return entry.data as T;
			if (opts.persist || age < FRESH_FOR + (opts.staleFor ?? 0)) {
				if (Date.now() >= entry.retryAt) load<T>(key, conn, action, params, opts).catch(() => {});
				return entry.data as T;
			}
		}
		if ((failedUntil.get(key) ?? 0) > Date.now()) throw new Error("Couldn't reach the provider.");
	}
	try {
		return await load<T>(key, conn, action, params, opts);
	} catch (e) {
		// Too old to have been shown without asking, but with the provider not
		// answering, an old listing beats an error page
		if (entry && opts.staleFor) return entry.data as T;
		throw e;
	}
}

/** Validates credentials against the provider; throws on failure. */
export async function authenticate(conn: XtreamConn) {
	validateServerUrl(conn.serverUrl);
	const res = await fetch(buildApiUrl(conn, null), { signal: AbortSignal.timeout(10_000) });
	if (!res.ok) throw new Error('Failed to connect to server');
	const data = await res.json();
	if (!data.user_info || data.user_info.auth === 0) throw new Error('Invalid credentials');
	return data;
}

// A day-old category list is still the category list
const LISTING: RequestOptions = { staleFor: 24 * HOUR };

export const getLiveCategories = (c: XtreamConn) =>
	xtreamRequest<Category[]>(c, 'get_live_categories', {}, LISTING);
export const getVodCategories = (c: XtreamConn) =>
	xtreamRequest<Category[]>(c, 'get_vod_categories', {}, LISTING);
export const getSeriesCategories = (c: XtreamConn) =>
	xtreamRequest<Category[]>(c, 'get_series_categories', {}, LISTING);

const listing = (categoryId?: string | null, timeout?: number): [Record<string, string>, RequestOptions] => [
	categoryId ? { category_id: categoryId } : {},
	{ ...LISTING, timeout }
];

export const getLiveStreams = (c: XtreamConn, categoryId?: string | null, timeout?: number) =>
	xtreamRequest<LiveStream[]>(c, 'get_live_streams', ...listing(categoryId, timeout));
export const getVodStreams = (c: XtreamConn, categoryId?: string | null, timeout?: number) =>
	xtreamRequest<VodStream[]>(c, 'get_vod_streams', ...listing(categoryId, timeout));
export const getSeries = (c: XtreamConn, categoryId?: string | null, timeout?: number) =>
	xtreamRequest<SeriesItem[]>(c, 'get_series', ...listing(categoryId, timeout));

/**
 * Every channel the provider has. It's the one full listing providers reliably answer,
 * but slowly (half a minute for twenty thousand channels), so it's kept on disk too.
 */
export const getAllLiveStreams = (c: XtreamConn) =>
	xtreamRequest<LiveStream[]>(c, 'get_live_streams', {}, {
		timeout: INDEX_FETCH_TIMEOUT,
		staleFor: 24 * HOUR,
		persist: 'live',
		failFor: RETRY_AFTER
	});

// A film's details don't change; a show's do when an episode lands, so that waits less
export const getVodInfo = (c: XtreamConn, vodId: string | number) =>
	xtreamRequest<Record<string, any>>(c, 'get_vod_info', { vod_id: String(vodId) }, { staleFor: 24 * HOUR });

/**
 * Some panels return partial get_series_info responses under load (no
 * `episodes` key). Retry once bypassing the cache so a bad response doesn't
 * get pinned for the full cache TTL.
 */
export async function getSeriesInfo(c: XtreamConn, seriesId: string | number) {
	const params = { series_id: String(seriesId) };
	let data = await xtreamRequest<Record<string, any>>(c, 'get_series_info', params, { staleFor: HOUR });
	const empty =
		!data?.episodes ||
		(!Array.isArray(data.episodes) && Object.keys(data.episodes).length === 0) ||
		(Array.isArray(data.episodes) && data.episodes.length === 0);
	if (empty) {
		data = await xtreamRequest<Record<string, any>>(c, 'get_series_info', params, { timeout: 20_000, skipCache: true });
	}
	return data;
}

export interface EpgListing {
	title: string;
	description: string;
	start: number; // unix seconds
	end: number;
	now: boolean;
}

function decodeB64(value: unknown): string {
	if (typeof value !== 'string' || !value) return '';
	try {
		return Buffer.from(value, 'base64').toString('utf8');
	} catch {
		return value;
	}
}

export async function getShortEpg(
	conn: XtreamConn,
	streamId: string | number,
	limit = 4
): Promise<EpgListing[]> {
	const data = await xtreamRequest<{ epg_listings?: any[] }>(
		conn,
		'get_short_epg',
		{ stream_id: String(streamId), limit: String(limit) },
		{ cache: guideAnswers, timeout: 10_000 }
	);
	const now = Date.now() / 1000;
	return (data.epg_listings ?? []).map((e) => {
		const start = Number(e.start_timestamp);
		const end = Number(e.stop_timestamp);
		return {
			title: decodeB64(e.title),
			description: decodeB64(e.description),
			start,
			end,
			now: start <= now && end >= now
		};
	});
}

const lowerNames = new WeakMap<object, string[]>();

/**
 * Live channels matching `query`. Movies and shows are searched in the catalog
 * index instead (see $lib/server/catalog).
 */
export async function searchLive(conn: XtreamConn, query: string): Promise<SearchItem[]> {
	const live = (await getAllLiveStreams(conn)) ?? [];
	if (!Array.isArray(live)) return [];
	let names = lowerNames.get(live);
	if (!names) {
		names = live.map((s) => (typeof s?.name === 'string' ? s.name.toLowerCase() : ''));
		lowerNames.set(live, names);
	}
	const q = query.toLowerCase();
	const out: SearchItem[] = [];
	for (let i = 0; i < live.length; i++) {
		if (names[i] && names[i].includes(q)) {
			out.push({ type: 'live', id: live[i].stream_id, name: live[i].name, icon: live[i].stream_icon });
		}
	}
	return out;
}
