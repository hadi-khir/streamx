import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { listConnections } from '$lib/server/connections';
import { getCatalog, titleIndex, type Catalog } from '$lib/server/catalog';
import { inLibrary, libraryChanged, type Library } from '$lib/server/library';
import { titleKey } from '$lib/server/popular';
import { fold, searchName } from '$lib/server/search';
import { hasTmdb, lookup } from '$lib/server/tmdb';
import { bestCopy } from '$lib/server/versions';
import { posterAt, tmdbFallback } from '$lib/images';
import { displayName } from '$lib/titles';

/**
 * Artwork for what's in the library folder. A download saves its poster beside the
 * files, but shows downloaded before that was so, or copied in by hand, have none
 * and show as a bare title card. Whenever the folder is listed, the ones without
 * are looked up (in the provider's catalog first, which costs nothing, then on
 * TMDB) and their poster is saved into the folder like any other.
 */

const UA = 'StreamX/1.0';
const FETCH_TIMEOUT = 15_000;
const MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const SAVED_AS = ['jpg', 'jpeg', 'png', 'webp'];

// A title nothing was found for isn't looked up again on every visit
const RETRY_AFTER = 6 * 60 * 60 * 1000;
const AT_ONCE = 2;
const MAX_A_RUN = 40;
/** How long a page waits for covers before showing the library as it stands */
const PAGE_WAIT = 4000;

const exists = (path: string) => stat(path).then(
	() => true,
	() => false
);

/**
 * Saves the first of `urls` that answers with an image as `<base>.<ext>`, unless
 * artwork is already there. Returns the extension it was saved with, or null.
 */
export async function saveImage(urls: (string | null | undefined)[], base: string): Promise<string | null> {
	for (const ext of SAVED_AS) if (await exists(`${base}.${ext}`)) return null;
	for (const url of new Set(urls)) {
		if (!url || !/^https?:\/\//.test(url)) continue;
		try {
			const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
			const ext = IMAGE_TYPES[(res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()];
			if (!res.ok || !ext) {
				res.body?.cancel().catch(() => {});
				continue;
			}
			const bytes = Buffer.from(await res.arrayBuffer());
			if (!bytes.length || bytes.length > MAX_BYTES) continue;
			await mkdir(dirname(base), { recursive: true });
			// Written under a hidden name first: half a picture must never pass for the poster
			const partial = join(dirname(base), `.${basename(base)}.${ext}.part`);
			await writeFile(partial, bytes);
			try {
				await rename(partial, `${base}.${ext}`);
			} catch (e) {
				await rm(partial, { force: true }).catch(() => {});
				throw e;
			}
			return ext;
		} catch {
			// Artwork is a nicety; the library shows a title card without it
		}
	}
	return null;
}

/** The addresses worth trying for one piece of artwork: a size that suits a poster first. */
export function posterSources(url: string | null | undefined): string[] {
	// Catalogs often hold a thumbnail's address; the same picture is there at poster size
	return [posterAt(url, 'w500'), url, tmdbFallback(url)].filter((u): u is string => !!u);
}

interface Wanted {
	kind: 'movie' | 'series';
	/** What to look it up as */
	name: string;
	/** Where its poster goes, as a library path without the extension */
	base: string;
	/** The show's key or the film's path, to hand the poster back to */
	key: string;
}

/** What in the library has a folder of its own and no artwork in it. */
function withoutCovers(library: Library): Wanted[] {
	const wanted: Wanted[] = [];
	for (const show of library.shows) {
		// Episodes loose in the library have no folder to put one in
		if (show.poster || show.key.startsWith('~')) continue;
		wanted.push({ kind: 'series', name: show.name, base: `${show.key}/poster`, key: show.key });
	}
	// A film counts only when it has a folder to itself, as downloads are laid out:
	// a loose file could be anything, and guessing at a poster for it would be worse than none
	const videosIn = new Map<string, number>();
	const count = (path: string) => {
		const dir = path.includes('/') ? dirname(path) : '';
		videosIn.set(dir, (videosIn.get(dir) ?? 0) + 1);
	};
	for (const movie of library.movies) count(movie.path);
	for (const show of library.shows) for (const ep of show.episodes) count(ep.path);
	for (const movie of library.movies) {
		const dir = movie.path.includes('/') ? dirname(movie.path) : '';
		if (movie.poster || !dir || videosIn.get(dir) !== 1) continue;
		wanted.push({ kind: 'movie', name: basename(dir), base: `${dir}/poster`, key: movie.path });
	}
	return wanted;
}

/**
 * What two names must share to be the same title. A name in another script is
 * compared as it's written (marked with "="): titleKey keeps only Latin letters and
 * digits, and would take any two Arabic or Cyrillic names for each other.
 */
function nameKey(name: string): string {
	const written = fold(displayName(name));
	return /[^a-z0-9 ]/.test(written) ? `=${written}` : titleKey(name);
}

/** The provider's own artwork for a title of this name, in the viewer's language where there's a choice. */
function fromCatalog(catalog: Catalog, want: Wanted, language: string): string | null {
	const key = nameKey(want.name);
	if (!key) return null;
	const named = key.startsWith('=')
		? catalog.items.filter((item) => `=${searchName(item).name}` === key)
		: (titleIndex(catalog).get(key) ?? []);
	const matches = named.filter((item) => item.kind === want.kind && item.image);
	if (!matches.length) return null;
	// "Dune (1984)" isn't "Dune (2021)": where the folder gives a year, keep to it if anything does
	const year = Number(want.name.match(/\(((?:19|20)\d{2})\)/)?.[1]);
	const ofThatYear = year ? matches.filter((item) => item.year === year) : [];
	return bestCopy(catalog, ofThatYear.length ? ofThatYear : matches, language).image;
}

async function find(want: Wanted, catalogs: Catalog[], language: string): Promise<string[]> {
	for (const catalog of catalogs) {
		const image = fromCatalog(catalog, want, language);
		if (image) return posterSources(image);
	}
	// TMDB's search returns its nearest guess, so only a title of the same name counts
	const found = await lookup(want.kind === 'movie' ? 'movie' : 'tv', want.name).catch(() => null);
	const key = nameKey(want.name);
	if (found?.poster && found.title && key && nameKey(found.title) === key) return [found.poster];
	return [];
}

const tried = new Map<string, number>();
const running = new Map<string, Promise<Map<string, string>>>();

/**
 * Finds and saves posters for whatever in the library has none. Resolves to the
 * ones it saved, as library paths by show key or film path.
 */
export function fillCovers(userId: string, language: string, library: Library): Promise<Map<string, string>> {
	const { folder } = library;
	const current = running.get(folder);
	if (current) return current;
	const now = Date.now();
	const wanted = library.unavailable
		? []
		: withoutCovers(library)
				.filter((want) => now - (tried.get(`${folder}\n${want.base}`) ?? -Infinity) > RETRY_AFTER)
				.slice(0, MAX_A_RUN);
	if (!wanted.length) return Promise.resolve(new Map());

	const run = (async () => {
		const saved = new Map<string, string>();
		// Whatever each provider's catalog holds right now: this isn't worth waiting on a build for
		const catalogs: Catalog[] = [];
		const providers = new Set<string>();
		for (const conn of listConnections(userId)) {
			const provider = conn.serverUrl.replace(/\/+$/, '').toLowerCase();
			if (providers.has(provider)) continue;
			providers.add(provider);
			const catalog = await getCatalog(conn, 0).catch(() => null);
			if (catalog?.items.length) catalogs.push(catalog);
		}
		// With a catalog still being read in and no TMDB, "not found" means nothing yet
		const fair = hasTmdb() || catalogs.some((catalog) => catalog.complete);

		let next = 0;
		const worker = async () => {
			while (next < wanted.length) {
				const want = wanted[next++];
				if (fair) tried.set(`${folder}\n${want.base}`, Date.now());
				try {
					const base = inLibrary(folder, want.base);
					if (!base) continue;
					const ext = await saveImage(await find(want, catalogs, language), base);
					if (ext) saved.set(want.key, `${want.base}.${ext}`);
				} catch {
					// One title's cover not turning up shouldn't stop the others
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(AT_ONCE, wanted.length) }, worker));
		if (saved.size) libraryChanged();
		return saved;
	})().finally(() => running.delete(folder));
	running.set(folder, run);
	return run;
}

/**
 * The library with any missing covers filled in, if they can be had within a
 * moment. Slower ones are saved all the same, and are there on the next visit.
 */
export async function withCovers(userId: string, language: string, library: Library): Promise<Library> {
	const filling = fillCovers(userId, language, library).catch(() => new Map<string, string>());
	const saved = await Promise.race([filling, new Promise<null>((resolve) => setTimeout(() => resolve(null), PAGE_WAIT))]);
	if (!saved?.size) return library;
	return {
		...library,
		shows: library.shows.map((show) => (saved.has(show.key) ? { ...show, poster: saved.get(show.key)! } : show)),
		movies: library.movies.map((movie) => (saved.has(movie.path) ? { ...movie, poster: saved.get(movie.path)! } : movie))
	};
}
