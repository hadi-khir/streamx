import { requireConnection } from '$lib/server/connections';
import { withPins } from '$lib/server/pins';
import { browseTitles } from '$lib/server/browse';
import { getVodCategories } from '$lib/server/xtream';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const user = locals.user!;
	const conn = requireConnection(user);

	let rawCategories: { category_id: string; category_name: string }[] = [];
	try {
		rawCategories = await getVodCategories(conn);
	} catch {
		// The listing below says what went wrong
	}
	const categories = withPins(user.id, conn.id, 'vod', rawCategories);

	const selected = url.searchParams.get('cat') ?? categories[0]?.id ?? 'all';
	const { items, total, loadError } = await browseTitles(conn, 'movie', selected);

	return { connId: conn.id, categories, selected, items, total, loadError };
};
