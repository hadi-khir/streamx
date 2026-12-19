import { requireConnection } from '$lib/server/connections';
import { withPins } from '$lib/server/pins';
import { getAllLiveStreams, getLiveCategories, getLiveStreams } from '$lib/server/xtream';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const user = locals.user!;
	const conn = requireConnection(user);

	let rawCategories: { category_id: string; category_name: string }[] = [];
	try {
		rawCategories = await getLiveCategories(conn);
	} catch {
		// keep empty; page shows an error hint
	}
	const categories = withPins(user.id, conn.id, 'live', rawCategories);

	const selected = url.searchParams.get('cat') ?? categories[0]?.id ?? 'all';

	let channels: { stream_id: number; name: string; stream_icon: string }[] = [];
	let loadError = '';
	try {
		// Every channel at once is a listing that takes its time, so it's the kept copy that's read
		const list = selected === 'all' ? await getAllLiveStreams(conn) : await getLiveStreams(conn, selected);
		// Each channel once: the grid is keyed by id, and a full listing can repeat one
		const seen = new Set<number>();
		channels = (list ?? [])
			.filter((c) => !seen.has(c.stream_id) && seen.add(c.stream_id))
			.map((c) => ({
				stream_id: c.stream_id,
				name: c.name,
				stream_icon: c.stream_icon
			}));
	} catch (e) {
		loadError = e instanceof Error ? e.message : 'Failed to load channels';
	}

	return { connId: conn.id, categories, selected, channels, loadError };
};
