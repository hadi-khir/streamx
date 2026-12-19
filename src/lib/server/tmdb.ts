import { env } from '$env/dynamic/private';
import { dataPath, readJson, writeJson } from '$lib/server/data-dir';

export interface TmdbInfo {
	id: number | null;
	/** What TMDB calls it: a search returns its nearest guess, which isn't always the title asked for */
	title?: string | null;
	poster: string | null;
	backdrop: string | null;
	overview: string | null;
	rating: number | null;
	year: string | null;
	genres: string[];
}

const DAY = 24 * 60 * 60 * 1000;
// A film's poster and synopsis don't change; "nothing found" might, once TMDB adds it
const FOUND_FOR = 30 * DAY;
const NOT_FOUND_FOR = 3 * DAY;
// Lists (trending, what audiences watched next) are fresh for a day. Past that the
// old one is still shown, while a new one is fetched for next time.
const LIST_FRESH_FOR = DAY;
const LIST_KEPT_FOR = 14 * DAY;
const MAX_LOOKUPS = 4000;
const MAX_LISTS = 500;

interface Kept<T> {
	data: T;
	time: number;
}

const cache = new Map<string, Kept<TmdbInfo | null>>();
const looking = new Map<string, Promise<TmdbInfo | null>>();

// Kept on disk as well: the billboard, a title's page and the recommendations all
// lean on these, and without it every launch would ask TMDB for all of it again.
const STORE = () => dataPath('tmdb.json');
let restoring: Promise<void> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function restore(): Promise<void> {
	restoring ??= (async () => {
		const saved = await readJson<{ lookups?: [string, Kept<TmdbInfo | null>][]; lists?: [string, Kept<TmdbTitle[]>][] }>(STORE());
		const now = Date.now();
		for (const [key, entry] of saved?.lookups ?? []) {
			if (entry && now - entry.time < FOUND_FOR && !cache.has(key)) cache.set(key, entry);
		}
		for (const [key, entry] of saved?.lists ?? []) {
			if (entry && Array.isArray(entry.data) && now - entry.time < LIST_KEPT_FOR && !listCache.has(key)) listCache.set(key, entry);
		}
	})().catch(() => {});
	return restoring;
}

/** Drops the oldest entries past `max`: maps keep the order things went in. */
function trim<T>(map: Map<string, T>, max: number) {
	while (map.size > max) map.delete(map.keys().next().value!);
}

function save() {
	clearTimeout(saveTimer);
	// A page sets off a flurry of lookups; one write after it settles
	saveTimer = setTimeout(() => {
		trim(cache, MAX_LOOKUPS);
		trim(listCache, MAX_LISTS);
		writeJson(STORE(), { lookups: [...cache], lists: [...listCache] }).catch(() => {});
	}, 5000);
	saveTimer.unref?.();
}

const IMG = 'https://image.tmdb.org/t/p';

function apiKey(): string | null {
	return env.TMDB_API_KEY || null;
}

/** Strip provider prefixes/suffixes: "EN - Movie (2023) [4K]" -> "Movie", year "2023" */
export function cleanTitle(raw: string): { title: string; year: string | null } {
	let title = raw
		.replace(/^[A-Z]{2,3}\s*[-|:]\s*/i, '') // "EN - ", "FR| "
		.replace(/\[(.*?)\]/g, '')
		.replace(/\b(4k|uhd|fhd|hd|sd|hevc|h265|h264|multi(sub)?|vip)\b/gi, '')
		.trim();
	let year: string | null = null;
	const m = title.match(/\((19|20)\d{2}\)|\b(19|20)\d{2}\b\s*$/);
	if (m) {
		year = m[0].replace(/[()]/g, '').trim();
		title = title.replace(m[0], '').trim();
	}
	return { title: title.replace(/\s{2,}/g, ' '), year };
}

async function tmdbFetch(path: string, params: Record<string, string>): Promise<any | null> {
	const key = apiKey();
	if (!key) return null;
	const url = new URL(`https://api.themoviedb.org/3${path}`);
	url.searchParams.set('api_key', key);
	for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
		if (!res.ok) return null;
		return await res.json();
	} catch {
		return null;
	}
}

function toInfo(d: any, type: 'movie' | 'tv'): TmdbInfo {
	return {
		id: typeof d.id === 'number' ? d.id : null,
		title: (type === 'movie' ? d.title : d.name) || null,
		poster: d.poster_path ? `${IMG}/w500${d.poster_path}` : null,
		backdrop: d.backdrop_path ? `${IMG}/w1280${d.backdrop_path}` : null,
		overview: d.overview || null,
		rating: typeof d.vote_average === 'number' && d.vote_average > 0 ? d.vote_average : null,
		year: (type === 'movie' ? d.release_date : d.first_air_date)?.slice(0, 4) || null,
		genres: Array.isArray(d.genres) ? d.genres.map((g: any) => g.name) : []
	};
}

/**
 * Look up TMDB info for a movie or series. Uses the provider-supplied tmdb id
 * when present, otherwise searches by cleaned title. Returns null without an API key.
 */
export async function lookup(
	type: 'movie' | 'tv',
	rawName: string,
	tmdbId?: string | number | null
): Promise<TmdbInfo | null> {
	if (!apiKey()) return null;
	await restore();
	const cacheKey = `${type}:${tmdbId || rawName}`;
	const hit = cache.get(cacheKey);
	if (hit && Date.now() - hit.time < (hit.data ? FOUND_FOR : NOT_FOUND_FOR)) return hit.data;

	// The billboard, a row and a title's page often ask about the same title at once
	const running = looking.get(cacheKey);
	if (running) return running;
	const request = find(type, rawName, tmdbId)
		.then((found) => {
			// Undefined is an outage: not something to remember
			if (found === undefined) return null;
			cache.delete(cacheKey);
			cache.set(cacheKey, { data: found, time: Date.now() });
			save();
			return found;
		})
		.finally(() => looking.delete(cacheKey));
	looking.set(cacheKey, request);
	return request;
}

/** The title on TMDB, null if it isn't there, undefined if TMDB couldn't be asked. */
async function find(type: 'movie' | 'tv', rawName: string, tmdbId?: string | number | null): Promise<TmdbInfo | null | undefined> {
	if (tmdbId && String(tmdbId) !== '0') {
		const d = await tmdbFetch(`/${type}/${tmdbId}`, {});
		if (d && !d.status_code) return toInfo(d, type);
	}
	const { title, year } = cleanTitle(rawName);
	const params: Record<string, string> = { query: title };
	if (year) params[type === 'movie' ? 'year' : 'first_air_date_year'] = year;
	const d = await tmdbFetch(`/search/${type}`, params);
	if (!d) return undefined;
	const first = d.results?.[0];
	return first ? toInfo(first, type) : null;
}

export function hasTmdb(): boolean {
	return apiKey() != null;
}

export interface TmdbTitle {
	type: 'movie' | 'tv';
	title: string;
	year: string | null;
	/** TMDB's audience score out of 10, and how many votes stand behind it */
	rating: number;
	votes: number;
}

const listCache = new Map<string, Kept<TmdbTitle[]>>();
const listing = new Map<string, Promise<TmdbTitle[]>>();

async function titleList(path: string, fallbackType: 'movie' | 'tv' | null): Promise<TmdbTitle[]> {
	if (!apiKey()) return [];
	await restore();
	const hit = listCache.get(path);
	const age = hit ? Date.now() - hit.time : Infinity;
	if (hit && age < LIST_FRESH_FOR) return hit.data;
	const fetching = listing.get(path) ?? fetchList(path, fallbackType);
	// Yesterday's list now, today's the next time it's wanted
	if (hit && age < LIST_KEPT_FOR) {
		fetching.catch(() => {});
		return hit.data;
	}
	return fetching;
}

function fetchList(path: string, fallbackType: 'movie' | 'tv' | null): Promise<TmdbTitle[]> {
	const request = (async () => {
		const pages = await Promise.all([1, 2].map((page) => tmdbFetch(path, { page: String(page) })));
		const data: TmdbTitle[] = [];
		for (const d of pages) {
			for (const r of d?.results ?? []) {
				const type = r.media_type === 'movie' || r.media_type === 'tv' ? r.media_type : fallbackType;
				if (!type) continue;
				const title = type === 'movie' ? r.title : r.name;
				if (!title) continue;
				const date: string | undefined = type === 'movie' ? r.release_date : r.first_air_date;
				data.push({
					type,
					title,
					year: date?.slice(0, 4) || null,
					rating: Number(r.vote_average) || 0,
					votes: Number(r.vote_count) || 0
				});
			}
		}
		// An empty answer with a failed page is an outage, not a list to keep.
		// A title nobody has recommendations for really is an empty list.
		if (data.length || pages.every(Boolean)) {
			listCache.delete(path);
			listCache.set(path, { data, time: Date.now() });
			save();
		}
		return data;
	})().finally(() => listing.delete(path));
	listing.set(path, request);
	return request;
}

/** What TMDB's audience watched alongside this title, best first. */
export function recommendations(type: 'movie' | 'tv', tmdbId: number): Promise<TmdbTitle[]> {
	return titleList(`/${type}/${tmdbId}/recommendations`, type);
}

/** This week's most-watched films and shows, worldwide. */
export function trending(): Promise<TmdbTitle[]> {
	return titleList('/trending/all/week', null);
}
