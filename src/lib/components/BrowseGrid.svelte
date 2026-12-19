<script lang="ts">
	import MediaCard from '$lib/components/MediaCard.svelte';
	import { visible } from '$lib/actions/visible';
	import { displayName } from '$lib/titles';
	import type { BrowseItem } from '$lib/server/browse';

	/** The grid of a category's films or shows, with the order you'd like them in. */
	let {
		items,
		total,
		selected,
		noun,
		href
	}: {
		items: BrowseItem[];
		/** How many the category holds, when only the first of them are listed */
		total: number;
		selected: string;
		/** "movies" or "series", for the counts */
		noun: string;
		href: (item: BrowseItem) => string;
	} = $props();

	const SORT_KEY = 'streamx:sort';
	const SORTS = { listed: "Provider's order", newest: 'Newest', rated: 'Top rated', name: 'A to Z' } as const;
	type Sort = keyof typeof SORTS;

	let sort = $state<Sort>('listed');
	$effect(() => {
		const saved = localStorage.getItem(SORT_KEY);
		if (saved && saved in SORTS) sort = saved as Sort;
	});

	function choose(value: string) {
		sort = value as Sort;
		try {
			localStorage.setItem(SORT_KEY, sort);
		} catch {
			// Private mode: it just won't stick
		}
	}

	const sorted = $derived.by(() => {
		if (sort === 'listed') return items;
		const list = [...items];
		if (sort === 'newest') return list.sort((a, b) => b.added - a.added);
		if (sort === 'rated') return list.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));
		const names = new Map(list.map((item) => [item, displayName(item.name).toLowerCase()]));
		return list.sort((a, b) => names.get(a)!.localeCompare(names.get(b)!, undefined, { numeric: true }));
	});

	const CHUNK = 60;
	let limit = $state(CHUNK);
	$effect(() => {
		selected;
		sort;
		limit = CHUNK;
	});
	const shown = $derived(sorted.slice(0, limit));
</script>

<div class="mb-4 flex items-center justify-between gap-3 text-sm text-zinc-500">
	<p class="tabular-nums">
		{#if total > items.length}
			The {items.length.toLocaleString()} newest of {total.toLocaleString()} {noun}. Search finds the rest.
		{:else}
			{items.length.toLocaleString()} {items.length === 1 ? noun.replace(/s$/, '') : noun}
		{/if}
	</p>
	<label class="flex shrink-0 items-center gap-2">
		<span class="max-sm:sr-only">Sort</span>
		<select
			value={sort}
			onchange={(e) => choose(e.currentTarget.value)}
			class="rounded-lg border border-white/15 bg-surface-900 px-2 py-1.5 text-sm text-zinc-200 outline-none focus:border-accent"
		>
			{#each Object.entries(SORTS) as [value, label] (value)}
				<option {value}>{label}</option>
			{/each}
		</select>
	</label>
</div>

<div class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 xl:grid-cols-7">
	{#each shown as item (item.id)}
		<MediaCard
			href={href(item)}
			image={item.image}
			title={item.name}
			badge={item.rating && item.rating !== '0' ? `★ ${item.rating}` : ''}
		/>
	{/each}
</div>

{#if limit < sorted.length}
	{#key limit}
		<div use:visible={() => (limit += CHUNK)} class="py-6 text-center text-xs text-zinc-600">
			Showing {shown.length.toLocaleString()} of {sorted.length.toLocaleString()}…
		</div>
	{/key}
{/if}
