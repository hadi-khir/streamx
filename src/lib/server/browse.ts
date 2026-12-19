import { factsOf, getCatalog } from '$lib/server/catalog';
import { getSeries, getVodStreams, type XtreamConn } from '$lib/server/xtream';

/** A film or show as the browse grids list it. */
export interface BrowseItem {
	id: number;
	name: string;
	image: string;
	rating: string | null;
	/** Unix seconds the provider added it, for sorting by newest */
	added: number;
}

export interface Browse {
	items: BrowseItem[];
	/** How many there are in all, when that's more than are listed */
	total: number;
	loadError: string;
}

// "All" on a big provider is a hundred thousand titles. Nobody scrolls that, and
// sending it would be megabytes; the newest are what "all" is useful for.
const ALL_LIMIT = 1200;
const CATALOG_WAIT = 10_000;

const rated = (rating: unknown) => (rating ? String(rating) : null);

/** Providers do list a title twice now and then; the grid is keyed by id and wants each once. */
function once(items: BrowseItem[]): BrowseItem[] {
	const seen = new Set<number>();
	return items.filter((item) => !seen.has(item.id) && seen.add(item.id));
}

/**
 * One category's films or shows. The provider is asked for a single category;
 * "all" comes from the catalog instead, because providers never answer for the
 * whole listing, and so does a category the provider fails to list just now.
 */
export async function browseTitles(conn: XtreamConn, kind: 'movie' | 'series', selected: string): Promise<Browse> {
	let failure = '';
	if (selected !== 'all') {
		try {
			if (kind === 'movie') {
				const list = (await getVodStreams(conn, selected)) ?? [];
				const items = once(list.map((m) => ({ id: m.stream_id, name: m.name, image: m.stream_icon, rating: rated(m.rating), added: Number(m.added) || 0 })));
				return { items, total: items.length, loadError: '' };
			}
			const list = (await getSeries(conn, selected)) ?? [];
			const items = once(list.map((s) => ({ id: s.series_id, name: s.name, image: s.cover, rating: rated(s.rating), added: Number(s.last_modified) || 0 })));
			return { items, total: items.length, loadError: '' };
		} catch (e) {
			failure = e instanceof Error ? e.message : 'The provider did not answer.';
		}
	}

	const catalog = await getCatalog(conn, selected === 'all' ? CATALOG_WAIT : 0).catch(() => null);
	// A title filed under two categories is listed once
	const listed = new Set<number>();
	const matching = (catalog?.items ?? []).filter((item) => {
		if (item.kind !== kind || (selected !== 'all' && item.cat !== selected)) return false;
		if (listed.has(item.id) || !factsOf(item).playable) return false;
		listed.add(item.id);
		return true;
	});
	if (!matching.length) {
		const indexing = selected === 'all' && (!catalog || !catalog.complete);
		return {
			items: [],
			total: 0,
			loadError: failure || (indexing ? 'The catalog is still being indexed. Pick a category meanwhile, or try again in a few minutes.' : '')
		};
	}
	if (selected === 'all') matching.sort((a, b) => b.added - a.added);
	const items = matching
		.slice(0, ALL_LIMIT)
		.map((item) => ({ id: item.id, name: item.name, image: item.image, rating: rated(item.rating), added: item.added }));
	return { items, total: matching.length, loadError: '' };
}
