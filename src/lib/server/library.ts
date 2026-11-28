import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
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

/** The system's own folder for films: ~/Movies on a Mac, ~/Videos elsewhere. */
export function defaultFolder(): string {
	return join(homedir(), process.platform === 'darwin' ? 'Movies' : 'Videos', 'Streamer');
}

export function libraryFolder(userId: string): string {
	const row = db.select({ folder: users.downloadFolder }).from(users).where(eq(users.id, userId)).get();
	return row?.folder || defaultFolder();
}

/** Checks a folder can hold downloads, creating it if need be. Returns why not, or null. */
export function prepareFolder(folder: string): string | null {
	if (!isAbsolute(folder)) return 'Give the full path to a folder.';
	try {
		if (existsSync(folder) && !statSync(folder).isDirectory()) return "That's a file, not a folder.";
		mkdirSync(folder, { recursive: true });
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
export function revealFolder(folder: string) {
	mkdirSync(folder, { recursive: true });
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
}

function scan(root: string): Scanned {
	const out: Scanned = { videos: [], archives: [], images: new Map(), videosIn: new Map(), truncated: false };
	let seen = 0;
	const walk = (dir: string, depth: number) => {
		let entries;
		try {
			entries = readdirSync(join(root, dir), { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			if (++seen > MAX_ENTRIES) {
				out.truncated = true;
				return;
			}
			const path = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (depth < MAX_DEPTH) walk(path, depth + 1);
				continue;
			}
			const ext = extname(entry.name).slice(1).toLowerCase();
			if (IMAGE.has(ext)) {
				const list = out.images.get(dir) ?? [];
				list.push(entry.name);
				out.images.set(dir, list);
				continue;
			}
			if (!VIDEO.has(ext) && !ARCHIVE.has(ext)) continue;
			let stat;
			try {
				stat = statSync(join(root, path));
			} catch {
				continue;
			}
			const file = { path, ext, size: stat.size, modified: stat.mtimeMs };
			if (VIDEO.has(ext)) {
				out.videos.push(file);
				out.videosIn.set(dir, (out.videosIn.get(dir) ?? 0) + 1);
			} else {
				out.archives.push(file);
			}
		}
	};
	walk('', 0);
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

/** Everything playable in the library, newest first. */
export function readLibrary(folder: string): Library {
	const scanned = scan(folder);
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
		truncated: scanned.truncated
	};
}
