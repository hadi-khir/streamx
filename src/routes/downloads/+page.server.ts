import { listDownloads } from '$lib/server/downloads';
import { libraryFolder, readLibrary } from '$lib/server/library';
import type { PageServerLoad } from './$types';

/** Reads the folder itself, so it works with no connection at all, and lists files added by hand too. */
export const load: PageServerLoad = async ({ locals, depends }) => {
	depends('app:library');
	const user = locals.user!;
	return {
		library: readLibrary(libraryFolder(user.id)),
		downloads: listDownloads(user.id)
	};
};
