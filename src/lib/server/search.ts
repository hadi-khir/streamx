import { factsOf, type Catalog, type CatalogItem } from '$lib/server/catalog';
import { bestCopy, copiesOf, hasLanguage, languagesOf } from '$lib/server/versions';
import { displayName } from '$lib/titles';

/**
 * Search over the catalog. Every title's name is folded once (lower case, no
 * accents, no punctuation) and kept, so a search is a pass of plain substring
 * tests rather than a hundred thousand regular expressions per keystroke.
 */

const MAX_TITLES = 60;

export interface TitleResult {
	type: 'movie' | 'series';
	id: number;
	name: string;
	icon: string;
	year: number | null;
	languages: string[];
}

/** "Spider-Man: Nó Way Home" reads as "spider man no way home". */
export function fold(text: string): string {
	return text
		.toLowerCase()
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.replace(/['’`]/g, '')
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
}

interface Folded {
	name: string;
	/** Without the spaces, so "spiderman" finds "Spider-Man" */
	compact: string;
}

const folded = new WeakMap<CatalogItem, Folded>();

export function searchName(item: CatalogItem): Folded {
	let known = folded.get(item);
	if (!known) {
		const name = fold(displayName(item.name));
		known = { name, compact: name.replaceAll(' ', '') };
		folded.set(item, known);
	}
	return known;
}

interface Query {
	text: string;
	words: string[];
	compact: string;
}

/**
 * Best match first: the whole title, then titles starting with the query, then a
 * word starting with it, then anywhere; after those, titles holding every word in
 * some other order, and ones that only match once spaces are ignored.
 */
function matchScore({ name, compact }: Folded, q: Query): number {
	const at = name.indexOf(q.text);
	if (at >= 0) return name === q.text ? 100 : at === 0 ? 60 : name[at - 1] === ' ' ? 35 : 10;
	if (q.words.length > 1 && q.words.every((word) => name.includes(word))) return 8;
	// Short ones would match across any two words that happen to meet
	if (q.compact.length >= 5 && compact.includes(q.compact)) return 6;
	return -1;
}

/**
 * Each title once, as the copy in the viewer's language. Titles they can't watch
 * in that language come back separately, so they don't crowd the ones they can.
 */
export function searchTitles(
	catalog: Catalog,
	query: string,
	language: string
): { titles: TitleResult[]; otherLanguages: TitleResult[] } {
	const text = fold(query);
	if (!text) return { titles: [], otherLanguages: [] };
	const q: Query = { text, words: text.split(' '), compact: text.replaceAll(' ', '') };

	const matches = new Map<CatalogItem[], number>();
	for (const item of catalog.items) {
		const score = matchScore(searchName(item), q);
		if (score < 0 || !factsOf(item).playable) continue;
		const copies = copiesOf(catalog, item);
		matches.set(copies, Math.max(score, matches.get(copies) ?? 0));
	}

	const scored = [...matches].map(([copies, match]) => {
		const best = bestCopy(catalog, copies, language);
		return {
			copies,
			best,
			score: match + (best.image ? 4 : 0) + (best.rating ?? 0) / 10,
			inLanguage: hasLanguage(catalog, copies, language)
		};
	});
	scored.sort((a, b) => b.score - a.score);

	const results = (inLanguage: boolean): TitleResult[] =>
		scored
			.filter((s) => s.inLanguage === inLanguage)
			.slice(0, MAX_TITLES)
			.map(({ best, copies }) => ({
				type: best.kind,
				id: best.id,
				name: best.name,
				icon: best.image,
				year: best.year ?? null,
				languages: languagesOf(catalog, copies)
			}));
	return { titles: results(true), otherLanguages: results(false) };
}
