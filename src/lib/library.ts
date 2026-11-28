/** Links into the offline library, and where you got to in each file. */

export const libraryFileUrl = (path: string) => `/api/library/file?${new URLSearchParams({ path })}`;
export const libraryWatchUrl = (path: string) => `/downloads/watch?${new URLSearchParams({ path })}`;
export const libraryShowUrl = (key: string) => `/downloads/show?${new URLSearchParams({ key })}`;

// Library files have no provider id to hang progress on, and the app only runs
// on this machine, so the place you got to stays in this browser
const POSITION_KEY = 'streamx:offline:';

export interface SavedPosition {
	position: number;
	duration: number;
	/** When it was saved, to find what you watched last */
	at: number;
}

export function savedPosition(path: string): SavedPosition | null {
	try {
		const saved = JSON.parse(localStorage.getItem(POSITION_KEY + path) ?? 'null');
		return saved && saved.duration > 0 ? saved : null;
	} catch {
		return null;
	}
}

export function savePosition(path: string, position: number, duration: number) {
	try {
		localStorage.setItem(POSITION_KEY + path, JSON.stringify({ position, duration, at: Date.now() }));
	} catch {
		// Private browsing or full storage: you start from the beginning next time
	}
}

const finished = (saved: SavedPosition) => saved.position / saved.duration >= 0.95;

/** How far through, from 0 to 1; finished counts as unwatched again. */
export function watchedFraction(saved: SavedPosition | null): number {
	return saved && !finished(saved) ? saved.position / saved.duration : 0;
}

/** The episode to carry on with: the one watched last, or the one after it if that was finished. */
export function nextToWatch<T extends { path: string }>(episodes: T[]): { episode: T; resume: boolean } | null {
	let last = -1;
	let lastAt = 0;
	episodes.forEach((ep, i) => {
		const saved = savedPosition(ep.path);
		if (saved && (saved.at ?? 0) >= lastAt) {
			last = i;
			lastAt = saved.at ?? 0;
		}
	});
	if (last < 0) return episodes[0] ? { episode: episodes[0], resume: false } : null;
	if (!finished(savedPosition(episodes[last].path)!)) return { episode: episodes[last], resume: true };
	const next = episodes[last + 1];
	return next ? { episode: next, resume: false } : { episode: episodes[0], resume: false };
}

export function formatBytes(n: number): string {
	return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;
}

export function episodeLabel(ep: { season: number | null; episode: number | null }): string {
	if (ep.season != null && ep.episode != null) return `S${ep.season} E${ep.episode}`;
	if (ep.episode != null) return `Episode ${ep.episode}`;
	return '';
}

export type DownloadBody = { connectionId: number; poster?: string | null } & (
	| { kind: 'movie'; streamId: number; name: string; ext: string | null; year?: string | null }
	| { kind: 'episode'; seriesId: number; episodeId: number }
	| { kind: 'season'; seriesId: number; season: string }
	| { kind: 'series'; seriesId: number }
);

/** Queues a download into the library folder; the Downloads page shows how it's going. */
export async function requestDownload(body: DownloadBody): Promise<{ ok: true } | { ok: false; message: string }> {
	const res = await fetch('/api/downloads', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	}).catch(() => null);
	const result = await res?.json().catch(() => null);
	if (result?.ok) return { ok: true };
	return { ok: false, message: result?.message ?? "Couldn't start the download. Try again in a moment." };
}
