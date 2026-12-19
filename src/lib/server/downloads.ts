import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { buildStreamUrl, getSeriesInfo } from '$lib/server/xtream';
import { getConnection, listConnections } from '$lib/server/connections';
import { groupEpisodes, type SeriesEpisode } from '$lib/server/series';
import { inLibrary, lastKnownPaths, libraryChanged, onLibraryRead, PARTIAL } from '$lib/server/library';
import { dataPath, readJson, writeJson } from '$lib/server/data-dir';
import { posterSources, saveImage } from '$lib/server/covers';
import { displayName } from '$lib/titles';
import type { Connection } from '$lib/server/db/schema';

/**
 * Downloads, saved straight into the library folder (see moviePlan and seriesPlan): films as
 * "Movies/Title/Title.mkv", episodes as "TV Shows/Show/Season 1/S01E07 - Pilot.mkv",
 * each with its poster. Providers allow few connections, so one file downloads at a
 * time, and a file that's interrupted picks up from where it stopped.
 *
 * Downloads prefer a login nobody's watching on. Where there's only the one, they
 * share it: playback always wins, and the download picks up from the same byte.
 *
 * The queue is kept on disk, so quitting the app in the middle of a season doesn't
 * lose it: what was unfinished carries on at the next launch. Nothing here waits on
 * the folder synchronously, since it's often on a disk that takes its time.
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

/** One file of a download, by the provider's id for it: what a title's page ticks off. */
export interface DownloadItem {
	type: 'movie' | 'series';
	id: number;
	state: FileState;
	/** How much of it has arrived, from 0 to 1 */
	fraction: number;
}

/** What the page shows of a download. */
export interface DownloadView {
	id: string;
	connectionId: number;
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
	items: DownloadItem[];
}

const jobs: Job[] = [];
/** Where each downloaded title ended up, by who and what it is: outlives the list above */
let completed: Record<string, { folder: string; path: string }> = {};
let running = false;
const lastPlayback = new Map<number, number>();
/** The download holding each login: abort() frees its provider connection */
const active = new Map<number, Job>();

/** Someone is watching on this login. Called on every sign of playback. */
export function notePlayback(connectionId: number) {
	lastPlayback.set(connectionId, Date.now());
}

/** Whether something has been playing on this login in the last little while. */
export function isWatching(connectionId: number): boolean {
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
// How often downloads whose disk isn't connected look for it again
const FOLDER_RETRY = 20_000;
/** Whether the folder is there to save into. It's made if need be, which fails when its disk is gone. */
const reachable = (folder: string) => mkdir(folder, { recursive: true }).then(
	() => true,
	() => false
);
const sizeOf = (path: string) => stat(path).then(
	(info) => info.size,
	() => null
);
const hostOf = (conn: Pick<Connection, 'serverUrl'>) => conn.serverUrl.replace(/\/+$/, '').toLowerCase();
// Two logins on one provider are the same library, so a title is the same whichever fetched it
const titleKeyOf = (userId: string, conn: Pick<Connection, 'serverUrl'>, type: JobFile['type'], streamId: number) =>
	`${userId}|${hostOf(conn)}|${type}|${streamId}`;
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
		current: current ? current.path.slice(current.path.lastIndexOf('/') + 1) : null,
		connectionId: job.conn.id,
		items: job.files.map((f) => ({
			type: f.type,
			id: f.streamId,
			// A cancelled download's unfinished files aren't waiting for anything
			state: job.status === 'cancelled' && f.state !== 'done' ? 'failed' : f.state,
			fraction: f.state === 'done' ? 1 : f.size ? Math.min(1, f.done / f.size) : 0
		}))
	};
}

// --- kept between launches

const STORE = () => dataPath('downloads.json');

interface SavedJob extends Omit<Job, 'conn' | 'upstream' | 'sharesLogin'> {
	connectionId: number;
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;

/** Writes the queue down shortly: after the burst of changes, not for each one. */
function save() {
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => {
		const saved: SavedJob[] = jobs.map(({ conn, upstream: _upstream, sharesLogin: _shares, ...job }) => ({
			...job,
			connectionId: conn.id
		}));
		writeJson(STORE(), { jobs: saved, completed }).catch((e) => console.error("Couldn't save the download queue:", e));
	}, 400);
}

let restored = false;

/** Picks the queue back up after a restart. Unfinished downloads carry on from their partial files. */
export async function restoreDownloads() {
	if (restored) return;
	restored = true;
	const saved = await readJson<{ jobs?: SavedJob[]; completed?: typeof completed }>(STORE());
	if (!saved) return;
	if (saved.completed && typeof saved.completed === 'object') completed = { ...saved.completed, ...completed };
	for (const old of Array.isArray(saved.jobs) ? saved.jobs : []) {
		try {
			if (jobs.some((j) => j.id === old.id) || !Array.isArray(old.files)) continue;
			const conn = getConnection(old.userId, old.connectionId);
			const unfinished = !old.finishedAt;
			const job: Job = {
				...old,
				conn: conn!,
				upstream: null,
				sharesLogin: false,
				// Whatever it was in the middle of, it starts that file again from its partial copy
				files: old.files.map((f) => ({ ...f, state: unfinished && f.state !== 'done' && f.state !== 'missing' ? 'waiting' : f.state })),
				status: unfinished ? 'queued' : old.status
			};
			if (!conn) {
				if (!unfinished) continue;
				job.conn = { id: old.connectionId } as Connection;
				job.status = 'failed';
				job.error = 'The provider login this was downloading with has been removed';
				job.finishedAt = Date.now();
			}
			jobs.push(job);
		} catch {
			// One unreadable entry shouldn't take the rest with it
		}
	}
	if (jobs.some((j) => j.status === 'queued')) void runQueue();
}

// A title deleted from the folder is no longer downloaded, whatever was recorded
onLibraryRead((folder, paths) => {
	let changed = false;
	for (const [key, where] of Object.entries(completed)) {
		if (where.folder === folder && !paths.has(where.path)) {
			delete completed[key];
			changed = true;
		}
	}
	// Nor is a finished download still "downloaded" on the list once its files have gone
	for (let i = jobs.length - 1; i >= 0; i--) {
		const job = jobs[i];
		if (job.finishedAt && job.folder === folder && job.files.some((f) => f.state === 'done' && !paths.has(f.path))) {
			jobs.splice(i, 1);
			changed = true;
		}
	}
	if (changed) save();
});

function noteCompleted(job: Job, file: JobFile) {
	completed[titleKeyOf(job.userId, job.conn, file.type, file.streamId)] = { folder: job.folder, path: file.path };
}

/**
 * Which of these titles are in the library folder, as far as is known without reading
 * it: the ones downloaded here, and any whose file was there when the folder was last
 * listed. `planned` is where each would be saved.
 */
export function downloadedAmong(
	userId: string,
	conn: Pick<Connection, 'serverUrl'>,
	folder: string,
	type: JobFile['type'],
	planned: Map<number, string>
): Record<number, string> {
	const seen = lastKnownPaths(folder);
	const out: Record<number, string> = {};
	for (const [id, path] of planned) {
		const done = completed[titleKeyOf(userId, conn, type, id)];
		if (done && done.folder === folder && (!seen || seen.has(done.path))) out[id] = done.path;
		else if (seen?.has(path)) out[id] = path;
	}
	return out;
}

export function listDownloads(userId: string): DownloadView[] {
	const cutoff = Date.now() - KEEP_FINISHED;
	let pruned = false;
	for (let i = jobs.length - 1; i >= 0; i--) {
		if (jobs[i].finishedAt && jobs[i].finishedAt! < cutoff) {
			jobs.splice(i, 1);
			pruned = true;
		}
	}
	if (pruned) save();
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
	save();
	return true;
}

// Someone who points the library at their "TV Shows" folder means the shows to go in
// it, beside the ones already there: not in a second "TV Shows" folder inside it.
// The same goes for a folder of films.
const SHOWS_FOLDER = /^(tv[ ._-]?(shows?|series)|shows|series)$/i;
const FILMS_FOLDER = /^(movies|films)$/i;
const showsRoot = (folder: string) => (SHOWS_FOLDER.test(basename(folder)) ? '' : 'TV Shows/');
const filmsRoot = (folder: string) => (FILMS_FOLDER.test(basename(folder)) ? '' : 'Movies/');

/** Where a film is saved in the library `folder`, and what it's called there. */
export function moviePlan(movie: { streamId: number; name: string; ext: string | null; year: string | null }, folder: string) {
	const name = cleanPart(displayName(movie.name)) || `Movie ${movie.streamId}`;
	const dir = `${filmsRoot(folder)}${clip(movie.year && !name.includes(movie.year) ? `${name} (${movie.year})` : name, 120)}`;
	return { title: displayName(movie.name), dir, path: `${dir}/${clip(name, 120)}.${safeExt(movie.ext)}` };
}

/** Where each episode of a show is saved in the library `folder`, from the provider's description of it. */
export function seriesPlan(seriesId: number, data: Record<string, any>, folder: string) {
	const show = cleanPart(displayName(String(data.info?.name ?? ''))) || `Series ${seriesId}`;
	const dir = `${showsRoot(folder)}${clip(show, 120)}`;
	const episodes = groupEpisodes(data).flatMap((s) => s.episodes);
	const paths = new Map(episodes.map((ep) => [ep.id, `${dir}/${seasonFolder(ep.season)}/${episodeFile(show, ep)}`]));
	return { show, dir, episodes, paths };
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
		const plan = moviePlan(request, folder);
		title = plan.title;
		files = [newFile('movie', request.streamId, request.ext, plan.path)];
		if (request.poster) poster = { url: request.poster, path: `${plan.dir}/poster` };
	} else {
		const data = await getSeriesInfo(conn, request.seriesId);
		const plan = seriesPlan(request.seriesId, data, folder);
		const episodes = plan.episodes.filter((ep) =>
			request.kind === 'episode' ? ep.id === request.episodeId : request.kind === 'season' ? ep.season === request.season : true
		);
		if (!episodes.length) return null;
		title =
			request.kind === 'series'
				? plan.show
				: request.kind === 'season'
					? `${plan.show} — Season ${request.season}`
					: `${plan.show} — S${episodes[0].season} E${episodes[0].num}`;
		files = episodes.map((ep) => newFile('series', ep.id, ep.ext, plan.paths.get(ep.id)!));
		const cover = request.poster || data.info?.cover || null;
		if (cover) poster = { url: cover, path: `${plan.dir}/poster` };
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
	save();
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
		for (;;) {
			const queued = jobs.filter((j) => j.status === 'queued');
			if (!queued.length) break;
			// The next one whose folder is there to save into. A disk that isn't plugged in
			// mustn't write off what was queued for it: those wait until it's back.
			let job: Job | undefined;
			for (const candidate of queued) {
				if (await reachable(candidate.folder)) {
					job = candidate;
					break;
				}
			}
			if (!job) {
				await wait(FOLDER_RETRY);
				continue;
			}
			const running = job;
			const outcome = await runJob(running).catch((e) => {
				if (isCancelled(running)) return;
				running.status = 'failed';
				running.error = e instanceof Error ? e.message : String(e);
			});
			running.upstream = null;
			for (const [id, holder] of active) if (holder === running) active.delete(id);
			if (outcome !== 'deferred') running.finishedAt ??= Date.now();
			save();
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
	const others = listConnections(job.userId).filter((c) => c.id !== job.conn.id && hostOf(c) === hostOf(job.conn));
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
	if (base) await saveImage(posterSources(job.poster.url), base);
}

/** Back in the queue: its folder's disk went away, and it carries on when that returns. */
function defer(job: Job): 'deferred' {
	for (const file of job.files) if (file.state === 'failed' || file.state === 'downloading') file.state = 'waiting';
	job.status = 'queued';
	return 'deferred';
}

async function runJob(job: Job): Promise<'deferred' | void> {
	// Without its folder every file would look deleted, and then fail to download
	if (!(await reachable(job.folder))) return defer(job);
	job.status = 'downloading';
	for (const file of job.files) {
		if (isCancelled(job)) return;
		const full = inLibrary(job.folder, file.path);
		if (!full) throw new Error('Unusable file name');
		if (file.state === 'missing') continue;
		// Already there, from an earlier download of the same title
		const size = await sizeOf(full);
		if (size != null) {
			file.size = file.done = size;
			file.state = 'done';
			noteCompleted(job, file);
		} else if (file.state === 'done') {
			// Listed as done before a restart, and since deleted
			file.state = 'waiting';
			file.done = 0;
		}
	}
	save();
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
		// A file that failed because the disk was unplugged under it hasn't failed
		if (file.state !== 'done' && !isCancelled(job) && !(await reachable(job.folder))) return defer(job);
		save();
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
async function discard(partial: string) {
	await rm(partial, { force: true }).catch(() => {});
	// Fails, as it should, when other episodes are in it
	await rmdir(dirname(partial)).catch(() => {});
}

/** One file, resuming from its partial copy, and stepping aside whenever someone watches on the login. */
async function downloadFile(job: Job, login: Connection, file: JobFile) {
	const full = inLibrary(job.folder, file.path)!;
	const partial = full + PARTIAL;
	try {
		await mkdir(dirname(full), { recursive: true });
	} catch {
		// The folder's disk has gone, say
		file.state = 'failed';
		return;
	}
	const url = buildStreamUrl(login, file.type, file.streamId, file.ext);
	file.state = 'downloading';
	file.done = (await sizeOf(partial)) ?? 0;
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
	noteCompleted(job, file);
	// The Downloads page lists the folder itself, and should see this at once
	libraryChanged();
}
