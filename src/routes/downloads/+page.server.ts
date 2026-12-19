import { listDownloads } from '$lib/server/downloads';
import { libraryFolder, readLibrary } from '$lib/server/library';
import { withCovers } from '$lib/server/covers';
import type { PageServerLoad } from './$types';

/** Reads the folder itself, so it works with no connection at all, and lists files added by hand too. */
export const load: PageServerLoad = async ({ locals, depends }) => {
	depends('app:library');
	const user = locals.user!;
	const folder = libraryFolder(user.id);
	return {
		folder,
		// Streamed: a disk that has gone to sleep takes a while to list, and the page
		// (with whatever's downloading) shouldn't wait for it. Shows and films that
		// have no cover in the folder get one on the way.
		library: readLibrary(folder).then((library) => withCovers(user.id, user.language, library)),
		downloads: listDownloads(user.id)
	};
};
