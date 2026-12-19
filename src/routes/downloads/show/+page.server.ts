import { error } from '@sveltejs/kit';
import { libraryFolder, readLibrary } from '$lib/server/library';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const key = url.searchParams.get('key') ?? '';
	const show = (await readLibrary(libraryFolder(locals.user!.id))).shows.find((s) => s.key === key);
	if (!show) error(404, "That show isn't in your downloads any more");
	return { show };
};
