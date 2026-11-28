import { error, json } from '@sveltejs/kit';
import { extname } from 'node:path';
import { inLibrary, libraryFolder, VIDEO } from '$lib/server/library';
import { LIBRARY_SLOT, openFeed, probe, readFeed, transcodeAudio } from '$lib/server/transcode';
import type { RequestHandler } from './$types';

/**
 * A library file with its audio re-encoded to AAC, as /api/transcode does for the
 * provider's titles, and answering the player the same way: `?probe=1`, `?start=`,
 * `?audio=` and `?feed=1`.
 */
export const GET: RequestHandler = async ({ url, locals }) => {
	const user = locals.user!;
	const full = inLibrary(libraryFolder(user.id), url.searchParams.get('path') ?? '');
	if (!full || !VIDEO.has(extname(full).slice(1).toLowerCase())) error(404, 'Not in the library');

	if (url.searchParams.get('probe') === '1') {
		try {
			return json(await probe(full, `library:${full}`));
		} catch {
			error(502, 'Could not read the file');
		}
	}

	const start = Math.max(0, Number(url.searchParams.get('start')) || 0);
	const audioTrack = Math.max(0, Math.floor(Number(url.searchParams.get('audio')) || 0));
	const stream = transcodeAudio(LIBRARY_SLOT, full, { start, live: false, audioTrack });

	// The player will ask for this in pieces (see openFeed)
	if (url.searchParams.get('feed') === '1') {
		const feed = openFeed(user.id, stream);
		let piece: Uint8Array | null;
		try {
			piece = await readFeed(feed);
		} catch {
			error(502, 'Could not read the file');
		}
		return new Response(piece as BodyInit | null, {
			status: piece ? 200 : 204,
			headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'X-Stream-Feed': feed.id }
		});
	}

	return new Response(stream, {
		headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none' }
	});
};
