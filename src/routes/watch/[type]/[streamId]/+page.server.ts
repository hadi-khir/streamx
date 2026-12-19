import { error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { favorites, watchProgress } from '$lib/server/db/schema';
import { requireConnection } from '$lib/server/connections';
import { getSeriesInfo, getShortEpg, getVodInfo, type EpgListing } from '$lib/server/xtream';
import { audioCodecOf, groupEpisodes, type SeriesEpisode } from '$lib/server/series';
import { knownToNeedFix } from '$lib/server/transcode';
import type { PageServerLoad } from './$types';

// How long playback waits on the provider's description of a title
const INFO_WAIT = 5000;

/** `promise`, or null if it fails or takes longer than `ms`: nothing here is worth delaying playback for. */
function within<T>(ms: number, promise: Promise<T>): Promise<T | null> {
	return Promise.race([
		promise.catch(() => null),
		new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))
	]);
}

export const load: PageServerLoad = async ({ params, url, locals }) => {
	const user = locals.user!;
	const { type, streamId } = params;
	if (!['live', 'movie', 'series'].includes(type)) error(404, 'Not found');

	const conn = requireConnection(user, url.searchParams.get('conn'));
	const ext = url.searchParams.get('ext');
	const name = url.searchParams.get('name') ?? `Stream ${streamId}`;
	const icon = url.searchParams.get('icon') ?? '';
	const seriesId = url.searchParams.get('series');

	const base = `/api/stream/${conn.id}/${type}/${streamId}`;
	const attempts: { label: string; method: 'hls' | 'direct'; url: string }[] = [];
	if (type === 'live') {
		attempts.push({ label: 'HLS', method: 'hls', url: `${base}?ext=m3u8` });
		attempts.push({ label: 'TS', method: 'direct', url: `${base}?ext=ts` });
	} else {
		// VOD: the provider's own container format is the most likely to work —
		// trying HLS first fails visibly on most providers before MP4 succeeds.
		const extOk = ext && ext !== 'm3u8' && /^[a-zA-Z0-9]{1,10}$/.test(ext);
		if (extOk) attempts.push({ label: ext.toUpperCase(), method: 'direct', url: `${base}?ext=${ext}` });
		if (!extOk || ext !== 'mp4') {
			attempts.push({ label: 'MP4', method: 'direct', url: `${base}?ext=mp4` });
		}
		attempts.push({ label: 'HLS', method: 'hls', url: `${base}?ext=m3u8` });
		if (ext !== 'ts') attempts.push({ label: 'TS', method: 'direct', url: `${base}?ext=ts` });
	}

	const progressType = type === 'live' ? 'live' : type === 'movie' ? 'movie' : 'episode';
	const numericId = Number(streamId);

	// Saved resume position (VOD only); "Start over" asks for none
	let savedPosition = 0;
	if (progressType !== 'live' && !url.searchParams.has('restart')) {
		const row = db
			.select({ position: watchProgress.position, duration: watchProgress.duration })
			.from(watchProgress)
			.where(
				and(
					eq(watchProgress.userId, user.id),
					eq(watchProgress.connectionId, conn.id),
					eq(watchProgress.streamType, progressType),
					eq(watchProgress.streamId, numericId)
				)
			)
			.get();
		if (row && row.position > 0 && (!row.duration || row.position < row.duration * 0.95)) {
			savedPosition = row.position;
		}
	}

	// Nothing is written to watch history here. Links are loaded ahead on hover, so a
	// write in this function recorded every card the pointer crossed as watched; the
	// player reports in once something is actually playing (see /api/progress).

	// Favorite state (live channels + movies only)
	let favorited = false;
	if (type === 'live' || type === 'movie') {
		favorited =
			db
				.select({ id: favorites.id })
				.from(favorites)
				.where(
					and(
						eq(favorites.userId, user.id),
						eq(favorites.connectionId, conn.id),
						eq(favorites.streamType, type),
						eq(favorites.streamId, numericId)
					)
				)
				.get() != null;
	}

	// What the provider's own probe says about the file: the player needs the
	// audio codec to know up front whether this browser can play the sound,
	// and the length to seek a re-encoded stream, which can't report one.
	// Arriving from the title's page these are already cached; otherwise the
	// provider gets a few seconds, and playback starts without them if it's slower.
	let nextEpisode: SeriesEpisode | null = null;
	let seriesName = '';
	let seriesPoster: string | null = null;
	let audioCodec: string | null = null;
	let durationSecs: number | null = null;
	if (type === 'movie') {
		const info = await within(INFO_WAIT, getVodInfo(conn, streamId));
		audioCodec = audioCodecOf(info?.info);
		const secs = Number(info?.info?.duration_secs);
		if (secs > 0) durationSecs = secs;
	}
	if (type === 'series' && seriesId) {
		const info = await within(INFO_WAIT, getSeriesInfo(conn, seriesId));
		if (info) {
			seriesName = info.info?.name || name.split(' — ')[0];
			seriesPoster = info.info?.cover || null;
			// Up next, for autoplay: the episode below this one on the series page
			const ordered = groupEpisodes(info).flatMap((s) => s.episodes);
			const idx = ordered.findIndex((e) => e.id === numericId);
			if (idx >= 0) {
				audioCodec = ordered[idx].audioCodec;
				durationSecs = ordered[idx].durationSecs;
			}
			if (idx >= 0 && idx + 1 < ordered.length) nextEpisode = ordered[idx + 1];
		}
	}

	// The guide is a nicety and some providers take their time over it, so it's
	// streamed in behind the player instead of holding the channel up
	const epg: Promise<EpgListing[]> =
		type === 'live' ? getShortEpg(conn, streamId, 10).catch(() => [] as EpgListing[]) : Promise.resolve([]);

	// Same title with the audio re-encoded, for when the original is silent here
	const transcodeExt = type === 'live' ? 'ts' : ext && /^[a-zA-Z0-9]{1,10}$/.test(ext) && ext !== 'm3u8' ? ext : 'mp4';
	const transcode = {
		url: `/api/transcode/${conn.id}/${type}/${streamId}?ext=${transcodeExt}${seriesId ? `&series=${seriesId}` : ''}`,
		known: knownToNeedFix(conn.id, type, numericId, seriesId ? Number(seriesId) : null)
	};

	return {
		type: type as 'live' | 'movie' | 'series',
		audioCodec,
		durationSecs,
		transcode,
		streamId: numericId,
		connectionId: conn.id,
		seriesId: seriesId ? Number(seriesId) : null,
		name,
		icon,
		ext,
		attempts,
		savedPosition,
		favorited,
		epg,
		progressType,
		nextEpisode,
		seriesName,
		seriesPoster
	};
};
