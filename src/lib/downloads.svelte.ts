import type { DownloadItem, DownloadView } from '$lib/server/downloads';

/**
 * What's downloading, shared by everything that shows it: the Downloads link, the
 * list on the Downloads page, and the buttons on a film's or a show's page. One
 * request keeps them all current, and only while something is actually under way.
 */

const POLL_EVERY = 1500;

export const downloads = $state<{ list: DownloadView[]; loaded: boolean }>({ list: [], loaded: false });

export const isBusy = (d: DownloadView) => d.status === 'queued' || d.status === 'downloading' || d.status === 'paused';

let timer: ReturnType<typeof setTimeout> | undefined;
let inFlight: Promise<void> | null = null;

/** Asks the server now, and keeps asking while anything is still downloading. */
export function refreshDownloads(): Promise<void> {
	inFlight ??= (async () => {
		try {
			const res = await fetch('/api/downloads');
			if (res.ok) {
				downloads.list = (await res.json()).downloads ?? [];
				downloads.loaded = true;
			}
		} catch {
			// The next look will do
		} finally {
			inFlight = null;
			clearTimeout(timer);
			timer = downloads.list.some(isBusy) ? setTimeout(refreshDownloads, POLL_EVERY) : undefined;
		}
	})();
	return inFlight;
}

/** Sets the list from what a page was served, so it's right before the first request returns. */
export function seedDownloads(list: DownloadView[]) {
	downloads.list = list;
	downloads.loaded = true;
	if (list.some(isBusy) && !timer && !inFlight) timer = setTimeout(refreshDownloads, POLL_EVERY);
}

export function stopFollowingDownloads() {
	clearTimeout(timer);
	timer = undefined;
}

export interface TitleStatus {
	state: 'waiting' | 'downloading' | 'paused' | 'done' | 'failed';
	fraction: number;
}

/** How one film or episode is getting on, or null if nobody's asked for it. */
export function statusOf(connectionId: number, type: DownloadItem['type'], id: number): TitleStatus | null {
	let found: TitleStatus | null = null;
	for (const d of downloads.list) {
		if (d.connectionId !== connectionId) continue;
		const item = d.items.find((i) => i.type === type && i.id === id);
		if (!item) continue;
		if (item.state === 'done') return { state: 'done', fraction: 1 };
		if (item.state === 'missing' || item.state === 'failed') {
			found ??= { state: 'failed', fraction: 0 };
		} else if (isBusy(d)) {
			// Whatever it's doing, a download that has stepped aside for playback is paused
			const state = item.state === 'downloading' ? (d.status === 'paused' ? 'paused' : 'downloading') : 'waiting';
			return { state, fraction: item.fraction };
		}
	}
	return found;
}

/** What the download button says for a title in this state. */
export function downloadLabel(status: TitleStatus | null, what = ''): string {
	switch (status?.state) {
		case 'waiting':
			return 'Waiting to download: see Downloads';
		case 'downloading':
			return `Downloading · ${Math.round(status.fraction * 100)}%`;
		case 'paused':
			return 'Download paused while you watch on the same login';
		case 'done':
			return 'Downloaded: see Downloads';
		case 'failed':
			return "Couldn't download. Try again";
		default:
			return what ? `Download ${what}` : 'Download for offline viewing';
	}
}

/** Everything downloading, as one figure for the navigation: how many, and how far along. */
export function overall(): { active: number; fraction: number; paused: boolean } {
	const busy = downloads.list.filter(isBusy);
	let files = 0;
	let done = 0;
	for (const d of busy) {
		files += d.items.length;
		for (const item of d.items) done += item.state === 'missing' ? 1 : item.fraction;
	}
	return {
		active: busy.length,
		fraction: files ? done / files : 0,
		paused: busy.length > 0 && busy.every((d) => d.status !== 'downloading')
	};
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
	if (result?.ok) {
		// Whatever shows downloads (the navigation, this title's own button) picks it up from here
		void refreshDownloads();
		return { ok: true };
	}
	return { ok: false, message: result?.message ?? "Couldn't start the download. Try again in a moment." };
}
