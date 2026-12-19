import { factsOf, findItem, titleIndex, type Catalog } from '$lib/server/catalog';
import { prepareItem, prepareVersions } from '$lib/server/versions';
import { prepareRarity } from '$lib/server/recommend';
import { searchName } from '$lib/server/search';

/**
 * Gets a catalog's lookup tables ready in the background. Each is built on first
 * use otherwise, and over a hundred thousand titles that's a few hundred
 * milliseconds during which the server answers nobody: the first search of the
 * day would freeze whatever was playing. Here the same work is done a slice at a
 * time, with a breath between slices for requests to get through.
 */

const SLICE = 1500;
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));
const prepared = new WeakSet<Catalog>();

export async function prepareCatalog(catalog: Catalog): Promise<void> {
	if (prepared.has(catalog)) return;
	prepared.add(catalog);
	const { items } = catalog;
	for (let start = 0; start < items.length; start += SLICE) {
		const end = Math.min(items.length, start + SLICE);
		for (let i = start; i < end; i++) {
			factsOf(items[i]);
			prepareItem(items[i], catalog);
			searchName(items[i]);
		}
		await breathe();
	}
	// With the per-title work done, these are passes of map inserts
	titleIndex(catalog);
	await breathe();
	findItem(catalog, 'movie', 0);
	await breathe();
	prepareVersions(catalog);
	await breathe();
	prepareRarity(catalog);
}
