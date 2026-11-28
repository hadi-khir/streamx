import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { buildStreamUrl, getSeriesInfo } from '$lib/server/xtream';
import { listConnections } from '$lib/server/connections';
import { groupEpisodes, type SeriesEpisode } from '$lib/server/series';
import { inLibrary, PARTIAL } from '$lib/server/library';
import { tmdbFallback } from '$lib/images';
import { displayName } from '$lib/titles';
import type { Connection } from '$lib/server/db/schema';

/**
 * Downloads, saved straight into the library folder: films as
 * "Movies/Title/Title.mkv", episodes as "TV Shows/Show/Season 1/S01E07 - Pilot.mkv",
 * each with its poster. Providers allow few connections, so one file downloads at a
 * time, and a file that's interrupted picks up from where it stopped.
 *
 * Downloads prefer a login nobody's watching on. Where there's only the one, they
 * share it: playback always wins, and the download picks up from the same byte.
 */

const UA = 'StreamX/1.0';
const PROBE_TIMEOUT = 15_000;
const HEADER_TIMEOUT = 30_000;
// The player reports in every few seconds, so this long without a word means it stopped
const IDLE_AFTER = 45_000;
// A provider takes a moment to notice a connection has gone
const RELEASE_WAIT = 1_500;
const RETRY_WAIT = 5_000;
const GIVE_UP_AFTER = 30 * 60 * 1000;
// Finished downloads stay listed this long, so you can see they're done
const KEEP_FINISHED = 60 * 60 * 1000;

type FileState = 'waiting' | 'downloading' | 'done' | 'missing' | 'failed';

interface JobFile {
	type: 'movie' | 'series';
	streamId: number;
	ext: string;
	/** Relative to the library folder */
	path: string;
	size: number | null;
	done: number;
	state: FileState;
}

interface Job {
	id: string;
	userId: string;
	/** What it's asked for, so asking twice doesn't download twice */
	key: string;
	title: string;
	conn: Connection;
	folder: string;
	files: JobFile[];
	poster: { url: string; path: string } | null;
	status: 'queued' | 'downloading' | 'paused' | 'done' | 'failed' | 'cancelled';
	/** Using the login someone's watching on, so it pauses while they do */
	sharesLogin: boolean;
	error: string | null;
	upstream: AbortController | null;
	finishedAt: number | null;
}

/** What the page shows of a download. */
export interface DownloadView {
	id: string;
	title: string;
	status: Job['status'];
	error: string | null;
	sharesLogin: boolean;
	files: number;
	filesDone: number;
	missing: number;
	/** Bytes of the files whose size is known so far */
	bytes: number;
	bytesDone: number;
	current: string | null;
}

const jobs: Job[] = [];
let running = false;
const lastPlayback = new Map<number, number>();
/** The download holding each login: abort() frees its provider connection */
const active = new Map<number, Job>();

/** Someone is watching on this login. Called on every sign of playback. */
export function notePlayback(connectionId: number) {
	lastPlayback.set(connectionId, Date.now());
}

function isWatching(connectionId: number): boolean {
	const last = lastPlayback.get(connectionId);
	return last != null && Date.now() - last < IDLE_AFTER;
}

/** Playback is starting: if a download holds this login, take its connection back. */
export async function yieldForPlayback(connectionId: number): Promise<void> {
	notePlayback(connectionId);
	const job = active.get(connectionId);
	if (!job?.upstream) return;
	job.upstream.abort();
	job.upstream = null;
	await new Promise((resolve) => setTimeout(resolve, RELEASE_WAIT));
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// A function, so the check reads the status now, not what it was before an await
const isCancelled = (job: Job) => job.status === 'cancelled';

function cleanPart(text: string): string {
	return text
		.replace(/[\\/:*?"<>|]/g, ' ')
		.replace(/[\u0000-\u001f\u007f]/g, '')
		.replace(/\s+/g, ' ')
		.replace(/^\.+|\.+$/g, '')
		.trim();
}

/** Trim to a byte length, without cutting a multi-byte character in half. */
function clip(text: string, bytes: number): string {
	const raw = Buffer.from(text);
	return raw.length <= bytes ? text : raw.subarray(0, bytes).toString().replace(/�+$/, '');
}

const safeExt = (ext: string | null | undefined) => (ext && /^[a-zA-Z0-9]{1,10}$/.test(ext) && ext !== 'm3u8' ? ext : 'mp4');

/** "S01E07 - Pilot.mkv", from an episode title that often just repeats the show. */
function episodeFile(show: string, ep: SeriesEpisode): string {
	const code = `S${ep.season.padStart(2, '0')}E${String(ep.num).padStart(2, '0')}`;
	let title = displayName(ep.title);
	if (title.toLowerCase().startsWith(show.toLowerCase())) title = title.slice(show.length);
	title = cleanPart(title.replace(/\bS\d+\s*E\d+\b/gi, '').replace(/^[\s\-–—:|]+|[\s\-–—:|]+$/g, ''));
	return `${clip(title ? `${code} - ${title}` : code, 95)}.${safeExt(ep.ext)}`;
}

function seasonFolder(season: string): string {
	return `Season ${cleanPart(season).slice(0, 40) || '1'}`;
}

function view(job: Job): DownloadView {
	const current = job.files.find((f) => f.state === 'downloading');
	return {
		id: job.id,
		title: job.title,
		status: job.status,
		error: job.error,
		sharesLogin: job.sharesLogin,
		files: job.files.length,
		filesDone: job.files.filter((f) => f.state === 'done').length,
		missing: job.files.filter((f) => f.state === 'missing').length,
		bytes: job.files.reduce((sum, f) => sum + (f.size ?? 0), 0),
		bytesDone: job.files.reduce((sum, f) => sum + f.done, 0),
		current: current ? current.path.slice(current.path.lastIndexOf('/') + 1) : null
	};
}

export function listDownloads(userId: string): DownloadView[] {
	const cutoff = Date.now() - KEEP_FINISHED;
	for (let i = jobs.length - 1; i >= 0; i--) {
		if (jobs[i].finishedAt && jobs[i].finishedAt! < cutoff) jobs.splice(i, 1);
	}
	return jobs.filter((job) => job.userId === userId).map(view);
}

export function cancelDownload(userId: string, id: string): boolean {
	const job = jobs.find((j) => j.id === id && j.userId === userId);
	if (!job) return false;
	if (job.status === 'queued' || job.status === 'downloading' || job.status === 'paused') {
		job.status = 'cancelled';
		job.finishedAt = Date.now();
		job.upstream?.abort();
	} else {
		// Already over: this just clears it from the list
		jobs.splice(jobs.indexOf(job), 1);
	}
	return true;
}

export type DownloadRequest =
	| { kind: 'movie'; streamId: number; name: string; ext: string | null; year: string | null; poster: string | null }
	| { kind: 'episode'; seriesId: number; episodeId: number; poster: string | null }
	| { kind: 'season'; seriesId: number; season: string; poster: string | null }
	| { kind: 'series'; seriesId: number; poster: string | null };

/** Queues a download into `folder`, or hands back the same one if it's already under way. */
export async function startDownload(
	userId: string,
	conn: Connection,
	folder: string,
	request: DownloadRequest
): Promise<DownloadView | null> {
	const key = `${conn.id}:${JSON.stringify({ ...request, poster: null })}`;
	const existing = jobs.find((j) => j.userId === userId && j.key === key && !j.finishedAt);
	if (existing) return view(existing);

	let title: string;
	let files: JobFile[];
	let poster: Job['poster'] = null;
	if (request.kind === 'movie') {
		const name = cleanPart(displayName(request.name)) || `Movie ${request.streamId}`;
		const dir = `Movies/${clip(request.year && !name.includes(request.year) ? `${name} (${request.year})` : name, 120)}`;
		title = displayName(request.name);
		files = [newFile('movie', request.streamId, request.ext, `${dir}/${clip(name, 120)}.${safeExt(request.ext)}`)];
		if (request.poster) poster = { url: request.poster, path: `${dir}/poster` };
	} else {
		const data = await getSeriesInfo(conn, request.seriesId);
		const seasons = groupEpisodes(data);
		const episodes = seasons
			.flatMap((s) => s.episodes)
			.filter((ep) =>
				request.kind === 'episode' ? ep.id === request.episodeId : request.kind === 'season' ? ep.season === request.season : true
			);
		if (!episodes.length) return null;
		const show = cleanPart(displayName(String(data.info?.name ?? ''))) || `Series ${request.seriesId}`;
		const dir = `TV Shows/${clip(show, 120)}`;
		title =
			request.kind === 'series'
				? show
				: request.kind === 'season'
					? `${show} — Season ${request.season}`
					: `${show} — S${episodes[0].season} E${episodes[0].num}`;
		files = episodes.map((ep) =>
			newFile('series', ep.id, ep.ext, `${dir}/${seasonFolder(ep.season)}/${episodeFile(show, ep)}`)
		);
		const cover = request.poster || data.info?.cover || null;
		if (cover) poster = { url: cover, path: `${dir}/poster` };
	}

	const job: Job = {
		id: randomUUID(),
		userId,
		key,
		title,
		conn,
		folder,
		files,
		poster,
		status: 'queued',
		sharesLogin: false,
		error: null,
		upstream: null,
		finishedAt: null
	};
	jobs.push(job);
	void runQueue();
	return view(job);
}

function newFile(type: JobFile['type'], streamId: number, ext: string | null, path: string): JobFile {
	return { type, streamId, ext: safeExt(ext), path, size: null, done: 0, state: 'waiting' };
}

async function runQueue() {
	if (running) return;
	running = true;
	try {
		for (let job = jobs.find((j) => j.status === 'queued'); job; job = jobs.find((j) => j.status === 'queued')) {
			await runJob(job).catch((e) => {
				if (isCancelled(job!)) return;
				job!.status = 'failed';
				job!.error = e instanceof Error ? e.message : String(e);
			});
			job.finishedAt ??= Date.now();
			job.upstream = null;
			for (const [id, holder] of active) if (holder === job) active.delete(id);
		}
	} finally {
		running = false;
	}
}

/** A file's size, 'missing' if the provider doesn't have it, or null if this login can't reach it now. */
async function probe(login: Connection, file: JobFile): Promise<number | 'missing' | null> {
	try {
		const res = await fetch(buildStreamUrl(login, file.type, file.streamId, file.ext), {
			headers: { 'User-Agent': UA, Range: 'bytes=0-0' },
			redirect: 'follow',
			signal: AbortSignal.timeout(PROBE_TIMEOUT)
		});
		const range = res.headers.get('content-range')?.match(/\/(\d+)\s*$/)?.[1];
		const length = res.headers.get('content-length');
		res.body?.cancel().catch(() => {});
		if (res.status === 404 || res.status === 410) return 'missing';
		if (res.ok && range) return Number(range);
		if (res.status === 200 && length) return Number(length);
	} catch {
		// Timed out or refused
	}
	return null;
}

/** Another login on the same provider if one's free, so watching stays untouched. */
async function chooseLogin(job: Job, first: JobFile): Promise<Connection> {
	const host = (c: Connection) => c.serverUrl.replace(/\/+$/, '').toLowerCase();
	const others = listConnections(job.userId).filter((c) => c.id !== job.conn.id && host(c) === host(job.conn));
	for (const login of others) {
		if (isWatching(login.id) || active.has(login.id)) continue;
		const answer = await probe(login, first);
		await wait(RELEASE_WAIT);
		if (typeof answer === 'number') return login;
	}
	job.sharesLogin = true;
	return job.conn;
}

async function savePoster(job: Job) {
	if (!job.poster) return;
	const base = inLibrary(job.folder, job.poster.path);
	if (!base || ['jpg', 'png', 'webp'].some((ext) => existsSync(`${base}.${ext}`))) return;
	for (const url of [job.poster.url, tmdbFallback(job.poster.url)]) {
		if (!url || !/^https?:\/\//.test(url)) continue;
		try {
			const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(PROBE_TIMEOUT) });
			const type = res.headers.get('content-type') ?? '';
			if (!res.ok || !type.startsWith('image/')) continue;
			const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
			mkdirSync(dirname(base), { recursive: true });
			writeFileSync(`${base}.${ext}`, Buffer.from(await res.arrayBuffer()));
			return;
		} catch {
			// Artwork is a nicety; the library shows a title card without it
		}
	}
}

async function runJob(job: Job) {
	job.status = 'downloading';
	for (const file of job.files) {
		const full = inLibrary(job.folder, file.path);
		if (!full) throw new Error('Unusable file name');
		// Already there, from an earlier download of the same title
		if (existsSync(full)) {
			file.size = file.done = statSync(full).size;
			file.state = 'done';
		}
	}
	const pending = job.files.filter((f) => f.state === 'waiting');
	if (!pending.length) {
		job.status = 'done';
		return;
	}

	const login = await chooseLogin(job, pending[0]);
	active.set(login.id, job);

	for (const [i, file] of pending.entries()) {
		if (isCancelled(job)) return;
		// Each file is a new connection, and the provider must notice the last one closed first
		if (i) await wait(RELEASE_WAIT);
		await downloadFile(job, login, file);
		// Once there's something to show it beside
		if (file.state === 'done') await savePoster(job);
	}
	const failed = job.files.filter((f) => f.state === 'failed').length;
	if (isCancelled(job)) return;
	if (failed) {
		job.status = 'failed';
		job.error = `${failed} file${failed === 1 ? '' : 's'} couldn't be downloaded`;
	} else if (job.files.every((f) => f.state === 'missing')) {
		job.status = 'failed';
		job.error = "The provider doesn't have this any more";
	} else {
		job.status = 'done';
	}
}

/** Removes a partial download, and its folder if that leaves it empty. */
function discard(partial: string) {
	rmSync(partial, { force: true });
	try {
		rmdirSync(dirname(partial));
	} catch {
		// Other episodes are in it
	}
}

/** One file, resuming from its partial copy, and stepping aside whenever someone watches on the login. */
async function downloadFile(job: Job, login: Connection, file: JobFile) {
	const full = inLibrary(job.folder, file.path)!;
	const partial = full + PARTIAL;
	mkdirSync(dirname(full), { recursive: true });
	const url = buildStreamUrl(login, file.type, file.streamId, file.ext);
	file.state = 'downloading';
	file.done = existsSync(partial) ? statSync(partial).size : 0;
	let lastProgress = Date.now();

	while (file.size == null || file.done < file.size) {
		if (isCancelled(job)) return discard(partial);
		if (isWatching(login.id)) {
			// Playback's turn. The clock is for failures, not for this
			job.status = 'paused';
			lastProgress = Date.now();
			await wait(1_000);
			continue;
		}
		job.status = 'downloading';
		if (Date.now() - lastProgress > GIVE_UP_AFTER) {
			file.state = 'failed';
			return;
		}

		const controller = new AbortController();
		job.upstream = controller;
		const headerTimer = setTimeout(() => controller.abort(), HEADER_TIMEOUT);
		let ended = false;
		try {
			const res = await fetch(url, {
				headers: { 'User-Agent': UA, ...(file.done ? { Range: `bytes=${file.done}-` } : {}) },
				redirect: 'follow',
				signal: controller.signal
			});
			clearTimeout(headerTimer);
			if (res.status === 404 || res.status === 410) {
				res.body?.cancel().catch(() => {});
				file.state = 'missing';
				return discard(partial);
			}
			if (res.status === 416 && file.done) {
				// The partial copy already holds all of it
				res.body?.cancel().catch(() => {});
				file.size = file.done;
				break;
			}
			if (!res.ok || !res.body) {
				res.body?.cancel().catch(() => {});
				throw new Error(`HTTP ${res.status}`);
			}
			const total = res.headers.get('content-range')?.match(/\/(\d+)\s*$/)?.[1] ?? (res.status === 200 ? res.headers.get('content-length') : null);
			if (total) file.size = Number(total);
			// A provider that ignores the range sends it all again: skip what we already have
			let skip = file.done && res.status === 200 ? file.done : 0;
			const handle = await open(partial, file.done ? 'a' : 'w');
			const reader = res.body.getReader();
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) {
						ended = true;
						break;
					}
					let chunk: Uint8Array = value;
					if (skip) {
						const dropped = Math.min(skip, chunk.length);
						skip -= dropped;
						chunk = chunk.subarray(dropped);
						if (!chunk.length) continue;
					}
					if (file.size != null && chunk.length > file.size - file.done) chunk = chunk.subarray(0, file.size - file.done);
					await handle.write(chunk);
					file.done += chunk.length;
					lastProgress = Date.now();
					if (file.size != null && file.done >= file.size) break;
				}
			} finally {
				reader.cancel().catch(() => {});
				await handle.close();
			}
		} catch {
			// Dropped, refused, or taken back for playback. All pick up from `done`
			clearTimeout(headerTimer);
		} finally {
			if (job.upstream === controller) job.upstream = null;
		}
		// Without a size, the stream ending is the file ending
		if (file.size == null && ended && file.done > 0) break;
		if (isCancelled(job)) continue;
		if (file.size == null || file.done < file.size) await wait(isWatching(login.id) ? 0 : RETRY_WAIT);
	}

	if (isCancelled(job)) return discard(partial);
	await rename(partial, full);
	file.state = 'done';
}
