import { cancelDownload } from '$lib/server/downloads';
import type { RequestHandler } from './$types';

/** Stops a download (keeping the files it finished), or clears a finished one from the list. */
export const DELETE: RequestHandler = async ({ params, locals }) => {
	const found = cancelDownload(locals.user!.id, params.id);
	return new Response(null, { status: found ? 204 : 404 });
};
