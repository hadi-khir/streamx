import { spawn } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { users } from '$lib/server/db/schema';
import { displayName } from '$lib/titles';

/**
 * The offline library: one folder on this machine that downloads are saved to,
 * and that you can drop your own videos into. Whatever playable is in it is
 * listed, however it's arranged. Archives are listed too, to be unzipped there.
 */

export const VIDEO = new Set(['mp4', 'm4v', 'mkv', 'mov', 'avi', 'ts', 'm2ts', 'webm', 'wmv', 'mpg', 'mpeg', 'flv']);
export const IMAGE = new Set(['jpg', 'jpeg', 'png', 'webp']);
const ARCHIVE = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz']);
/** Downloads in progress, until they're complete */
export const PARTIAL = '.part';

// Someone pointing the library at their home folder shouldn't hang the page
const MAX_DEPTH = 6;
const MAX_ENTRIES = 20_000;
// The folder is often on an external or network disk that takes many seconds to wake.
// Nothing here may wait on it synchronously: that would stop every request, playback
// included. And only a couple of file calls run at once, so the rest of the app
// (which shares the same small pool of threads for them) keeps moving meanwhile.
const AT_ONCE = 2;
// Going from Downloads to a show to an episode reads the same folder each time
const SCAN_FRESH_FOR = 10_000;

/** The system's own folder for films: ~/Movies on a Mac, ~/Videos elsewhere. */
export function defaultFolder(): string {
	return join(homedir(), process.platform === 'darwin' ? 'Movies' : 'Videos', 'Streamer');
}

export function libraryFolder(userId: string): string {
	const row = db.select({ folder: users.downloadFolder }).from(users).where(eq(users.id, userId)).get();
	return row?.folder || defaultFolder();
}

/** Checks a folder can hold downloads, creating it if need be. Returns why not, or null. */
export async function prepareFolder(folder: string): Promise<string | null> {
	if (!isAbsolute(folder)) return 'Give the full path to a folder.';
	try {
		const existing = await stat(folder).catch(() => null);
		if (existing && !existing.isDirectory()) return "That's a file, not a folder.";
		if (!existing) await mkdir(folder, { recursive: true });
	} catch {
		return "Streamer can't create or open that folder.";
	}
	return null;
}

export function setLibraryFolder(userId: string, folder: string | null) {
	db.update(users).set({ downloadFolder: folder }).where(eq(users.id, userId)).run();
}

/** A path within the library, or null for one that would reach outside it. */
export function inLibrary(root: string, path: string): string | null {
	const full = resolve(root, path);
	const back = relative(resolve(root), full);
	if (!back || back.startsWith('..') || isAbsolute(back)) return null;
	return full;
}

/** Shows the folder in Finder, Explorer or the desktop's file manager. */
export async function revealFolder(folder: string) {
	await mkdir(folder, { recursive: true }).catch(() => {});
	const [command, args] =
		process.platform === 'darwin' ? ['open', [folder]] : process.platform === 'win32' ? ['explorer', [folder]] : ['xdg-open', [folder]];
	spawn(command, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

export interface LibraryFile {
	/** Relative to the library folder, with forward slashes */
	path: string;
	ext: string;
	size: number;
	modified: number;
}

export interface LibraryEpisode extends LibraryFile {
	season: number | null;
	episode: number | null;
	title: string;
}

export interface LibraryShow {
	key: string;
	name: string;
	poster: string | null;
	episodes: LibraryEpisode[];
	modified: number;
}

export interface LibraryMovie extends LibraryFile {
	title: string;
	poster: string | null;
}

export interface Library {
	folder: string;
	shows: LibraryShow[];
	movies: LibraryMovie[];
	archives: LibraryFile[];
	/** The folder held more than is listed */
	truncated: boolean;
	/** The folder couldn't be opened: a disk that isn't connected, most often */
	unavailable: boolean;
}

const EPISODE_CODE = /\bS(\d{1,2})[\s._-]*E(\d{1,3})\b|\b(\d{1,2})x(\d{2,3})\b/i;
const SEASON_FOLDER = /^(season|series|saison|staffel|s)[\s._-]*\d+$|^specials$/i;
const POSTER_NAMES = ['poster', 'folder', 'cover', 'show'];

/** "The.Matrix.1999.1080p" reads as "The Matrix 1999 1080p". */
function readable(name: string): string {
	const spaced = /\s/.test(name) ? name : name.replace(/[._]+/g, ' ');
	return displayName(spaced.trim()) || name;
}

function sortKey(a: string, b: string) {
	return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

interface Scanned {
	videos: LibraryFile[];
	archives: LibraryFile[];
	/** Images by folder, lower-cased names */
	images: Map<string, string[]>;
	/** How many videos each folder holds directly */
	videosIn: Map<string, number>;
	truncated: boolean;
	unavailable: boolean;
}

async function scan(root: string): Promise<Scanned> {
	const out: Scanned = { videos: [], archives: [], images: new Map(), videosIn: new Map(), truncated: false, unavailable: false };
	let seen = 0;
	const walk = async (dir: string, depth: number): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await readdir(join(root, dir), { withFileTypes: true });
		} catch (e) {
			if (dir) return;
			// There but unreadable is a problem to report. Not there at all is an empty
			// library, unless the folder it sits in has gone too: that's a disk that
			// isn't connected, and what was saved on it is still there.
			const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
			if (!missing || !(await stat(dirname(root)).catch(() => null))) out.unavailable = true;
			return;
		}
		const folders: string[] = [];
		const files: { path: string; ext: string }[] = [];
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			if (++seen > MAX_ENTRIES) {
				out.truncated = true;
				break;
			}
			const path = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (depth < MAX_DEPTH) folders.push(path);
				continue;
			}
			const ext = extname(entry.name).slice(1).toLowerCase();
			if (IMAGE.has(ext)) {
				const list = out.images.get(dir) ?? [];
				list.push(entry.name);
				out.images.set(dir, list);
			} else if (VIDEO.has(ext) || ARCHIVE.has(ext)) {
				files.push({ path, ext });
			}
		}

		// Sizes and dates, a couple at a time
		let next = 0;
		const worker = async () => {
			while (next < files.length) {
				const { path, ext } = files[next++];
				const info = await stat(join(root, path)).catch(() => null);
				if (!info) continue;
				const file = { path, ext, size: info.size, modified: info.mtimeMs };
				if (VIDEO.has(ext)) {
					out.videos.push(file);
					out.videosIn.set(dir, (out.videosIn.get(dir) ?? 0) + 1);
				} else {
					out.archives.push(file);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(AT_ONCE, files.length) }, worker));

		for (const folder of folders) {
			if (out.truncated) return;
			await walk(folder, depth + 1);
		}
	};
	await walk('', 0);
	return out;
}

/** "poster.jpg" and the like in a folder, as a library path. */
function folderPoster(scanned: Scanned, dir: string): string | null {
	const images = scanned.images.get(dir) ?? [];
	for (const name of POSTER_NAMES) {
		const hit = images.find((file) => file.slice(0, file.lastIndexOf('.')).toLowerCase() === name);
		if (hit) return dir ? `${dir}/${hit}` : hit;
	}
	return null;
}

const reads = new Map<string, { at: number; pending: boolean; outdated: boolean; result: Promise<Library> }>();

/** The folder changed (a download landed, a file was removed): read it again next time. */
export function libraryChanged() {
	for (const [folder, read] of reads) {
		// A reading under way may have passed the change by: it isn't reused once it's done
		if (read.pending) read.outdated = true;
		else reads.delete(folder);
	}
}

/**
 * Everything playable in the library, newest first. Pages asking at the same moment
 * share one reading of the folder, and one from the last few seconds is reused.
 */
export function readLibrary(folder: string): Promise<Library> {
	const recent = reads.get(folder);
	if (recent && (recent.pending || Date.now() - recent.at < SCAN_FRESH_FOR)) return recent.result;
	const entry = { at: Date.now(), pending: true, outdated: false, result: buildLibrary(folder) };
	reads.set(folder, entry);
	entry.result.then(
		(library) => {
			// Fresh from when it finished, not from when a slow disk was first asked
			entry.pending = false;
			entry.at = Date.now();
			if (entry.outdated && reads.get(folder) === entry) reads.delete(folder);
			// A reading that couldn't open the folder, that a download landed during, or
			// that stopped short of the end says nothing about what's no longer there
			if (library.unavailable || entry.outdated || library.truncated) return;
			const paths = new Set<string>();
			for (const movie of library.movies) paths.add(movie.path);
			for (const show of library.shows) for (const ep of show.episodes) paths.add(ep.path);
			known.set(folder, paths);
			for (const listener of listeners) listener(folder, paths);
		},
		() => reads.get(folder) === entry && reads.delete(folder)
	);
	return entry.result;
}

const known = new Map<string, Set<string>>();
const listeners: ((folder: string, paths: Set<string>) => void)[] = [];

/** Calls `listener` with the videos found each time a folder has been read. */
export function onLibraryRead(listener: (folder: string, paths: Set<string>) => void) {
	listeners.push(listener);
}

/**
 * The videos the folder held when it was last read, or null if it hasn't been since
 * the app started. Asking doesn't read it again: on an external disk that means
 * waking it, which a page that only wants to tick off what's downloaded shouldn't do.
 */
export function lastKnownPaths(folder: string): Set<string> | null {
	return known.get(folder) ?? null;
}

async function buildLibrary(folder: string): Promise<Library> {
	const scanned = await scan(folder);
	const shows = new Map<string, LibraryShow>();
	const movies: LibraryMovie[] = [];

	for (const file of scanned.videos) {
		const dir = file.path.includes('/') ? dirname(file.path) : '';
		const base = basename(file.path, extname(file.path));
		const code = base.match(EPISODE_CODE);
		const inSeasonFolder = SEASON_FOLDER.test(basename(dir));

		if (code || inSeasonFolder) {
			const showDir = inSeasonFolder ? (dir.includes('/') ? dirname(dir) : '') : dir;
			// Episodes loose in the library are grouped by the name before the code
			const prefix = code ? readable(base.slice(0, code.index).replace(/[\s._-]+$/, '')) : '';
			const key = showDir || `~${prefix.toLowerCase()}`;
			const show = shows.get(key) ?? {
				key,
				name: showDir ? readable(basename(showDir)) : prefix || 'Episodes',
				poster: showDir ? folderPoster(scanned, showDir) : null,
				episodes: [],
				modified: 0
			};
			const season = code ? Number(code[1] ?? code[3]) : Number(basename(dir).match(/\d+/)?.[0] ?? NaN);
			// In a season folder, "03 - Pilot" is episode 3
			const leading = code ? null : base.match(/^(\d{1,3})(?!\d)/);
			const rest = code ? base.slice((code.index ?? 0) + code[0].length) : leading ? base.slice(leading[0].length) : base;
			show.episodes.push({
				...file,
				season: Number.isFinite(season) ? season : null,
				episode: code ? Number(code[2] ?? code[4]) : leading ? Number(leading[1]) : null,
				title: readable(rest.replace(/^[\s._\-–—:|]+/, ''))
			});
			show.modified = Math.max(show.modified, file.modified);
			shows.set(key, show);
			continue;
		}

		// A film's own artwork sits beside it, or in a folder it has to itself
		const images = scanned.images.get(dir) ?? [];
		const sidecar = images.find((name) => name.slice(0, name.lastIndexOf('.')) === base);
		const poster = sidecar
			? dir
				? `${dir}/${sidecar}`
				: sidecar
			: dir && scanned.videosIn.get(dir) === 1
				? folderPoster(scanned, dir)
				: null;
		movies.push({ ...file, title: readable(base), poster });
	}

	for (const show of shows.values()) {
		show.episodes.sort(
			(a, b) =>
				(a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0) || sortKey(a.path, b.path)
		);
	}
	return {
		folder,
		shows: [...shows.values()].sort((a, b) => b.modified - a.modified),
		movies: movies.sort((a, b) => b.modified - a.modified),
		archives: scanned.archives.sort((a, b) => sortKey(a.path, b.path)),
		truncated: scanned.truncated,
		unavailable: scanned.unavailable
	};
}
