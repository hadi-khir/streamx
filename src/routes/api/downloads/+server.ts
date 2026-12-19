import { error, json } from '@sveltejs/kit';
import { requireConnectionApi } from '$lib/server/connections';
import { listDownloads, startDownload, type DownloadRequest } from '$lib/server/downloads';
import { libraryFolder, prepareFolder } from '$lib/server/library';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
	return json({ downloads: listDownloads(locals.user!.id) }, { headers: { 'Cache-Control': 'no-store' } });
};

/** Queues a film, an episode, a season or a whole series into the library folder. */
export const POST: RequestHandler = async ({ request, locals }) => {
	const user = locals.user!;
	const body = await request.json().catch(() => null);
	const conn = requireConnectionApi(user, Number(body?.connectionId));
	const poster = typeof body?.poster === 'string' && body.poster ? body.poster : null;
	const seriesId = Number(body?.seriesId);

	let req: DownloadRequest;
	switch (body?.kind) {
		case 'movie': {
			const streamId = Number(body.streamId);
			if (!streamId) error(400, 'Invalid movie');
			req = {
				kind: 'movie',
				streamId,
				name: String(body.name ?? ''),
				ext: body.ext ? String(body.ext) : null,
				year: body.year ? String(body.year) : null,
				poster
			};
			break;
		}
		case 'episode':
			if (!seriesId || !Number(body.episodeId)) error(400, 'Invalid episode');
			req = { kind: 'episode', seriesId, episodeId: Number(body.episodeId), poster };
			break;
		case 'season':
			if (!seriesId || body.season == null || body.season === '') error(400, 'Invalid season');
			req = { kind: 'season', seriesId, season: String(body.season), poster };
			break;
		case 'series':
			if (!seriesId) error(400, 'Invalid series');
			req = { kind: 'series', seriesId, poster };
			break;
		default:
			error(400, 'Unknown download');
	}

	const folder = libraryFolder(user.id);
	const problem = await prepareFolder(folder);
	if (problem) return json({ ok: false, message: `Downloads folder: ${problem}` }, { status: 409 });

	const download = await startDownload(user.id, conn, folder, req).catch(() => null);
	if (!download) return json({ ok: false, message: "Couldn't reach this on the provider. Try again in a moment." }, { status: 502 });
	return json({ ok: true, download });
};
