import { libraryFolder, revealFolder } from '$lib/server/library';
import type { RequestHandler } from './$types';

/** Opens the library folder in the system's file manager, to add or tidy files. */
export const POST: RequestHandler = async ({ locals }) => {
	revealFolder(libraryFolder(locals.user!.id));
	return new Response(null, { status: 204 });
};
