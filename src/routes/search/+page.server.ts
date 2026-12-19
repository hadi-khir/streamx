import { requireConnection } from '$lib/server/connections';
import { searchLive, type SearchItem } from '$lib/server/xtream';
import { getCatalog } from '$lib/server/catalog';
import { searchTitles, type TitleResult } from '$lib/server/search';
import type { PageServerLoad } from './$types';

const MAX_CHANNELS = 60;
// A cold catalog gets this long to come up before search makes do
const CATALOG_WAIT = 15_000;

export const load: PageServerLoad = async ({ locals, url }) => {
	const conn = requireConnection(locals.user!);
	const q = url.searchParams.get('q')?.trim() ?? '';

	let titles: TitleResult[] = [];
	let otherLanguages: TitleResult[] = [];
	let loadError = '';
	let partial = false;
	// Null means the channel list couldn't be had, as opposed to holding no match
	let live: Promise<SearchItem[] | null> = Promise.resolve([]);

	if (q.length >= 2) {
		// Channels come from one enormous listing that can take half a minute the
		// first time it's asked for. Films and shows don't wait for it: it's
		// streamed in behind them.
		live = searchLive(conn, q)
			.then((found) => found.slice(0, MAX_CHANNELS))
			.catch(() => null);

		const catalog = await getCatalog(conn, CATALOG_WAIT).catch(() => null);
		if (catalog) {
			partial = !catalog.complete;
			({ titles, otherLanguages } = searchTitles(catalog, q, locals.user!.language));
		} else {
			loadError = "Couldn't search films and shows: the provider didn't answer.";
		}
	}

	return { connId: conn.id, q, live, titles, otherLanguages, loadError, partial };
};
