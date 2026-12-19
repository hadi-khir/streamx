<script lang="ts">
	import { navigating } from '$app/state';
	import MediaCard from '$lib/components/MediaCard.svelte';
	import type { SearchItem } from '$lib/server/xtream';

	let { data } = $props();

	// Channels arrive behind the titles. The last search's stay up, dimmed, until
	// this one's are in, so the page doesn't jump on every letter typed.
	let live = $state<SearchItem[]>([]);
	let channels = $state<'looking' | 'found' | 'unavailable'>('looking');
	$effect(() => {
		const pending = data.live;
		let current = true;
		channels = 'looking';
		pending.then((found) => {
			if (!current) return;
			live = found ?? [];
			channels = found ? 'found' : 'unavailable';
		});
		return () => (current = false);
	});

	const total = $derived(live.length + data.titles.length + data.otherLanguages.length);
	const searching = $derived(navigating.to?.url.pathname === '/search');

	function subtitle(item: { year: number | null; languages: string[] }, showSingle: boolean): string {
		const { languages, year } = item;
		const spoken = languages.length > 1 ? `${languages.length} languages` : showSingle ? languages[0] : '';
		return [year, spoken].filter(Boolean).join(' · ');
	}

	function liveUrl(item: { id: number; name: string; icon: string }): string {
		const q = new URLSearchParams({ name: item.name, icon: item.icon ?? '', conn: String(data.connId) });
		return `/watch/live/${item.id}?${q}`;
	}
</script>

<svelte:head><title>{data.q ? `${data.q} — ` : ''}Search — Streamer</title></svelte:head>

<div class="gutter pt-6 pb-20">
	<!-- The bar's search box is small on phones; this one is the real thing there -->
	<form method="GET" class="md:hidden">
		<div class="relative">
			<svg class="pointer-events-none absolute top-1/2 left-3 h-5 w-5 -translate-y-1/2 text-zinc-500" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
				<path stroke-linecap="round" stroke-linejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
			</svg>
			<input
				name="q"
				value={data.q}
				placeholder="Search shows, movies, channels"
				class="w-full rounded-full bg-surface-800 py-3 pr-4 pl-11 text-base text-white outline-none placeholder:text-zinc-500 focus:ring-2 focus:ring-accent/50"
			/>
		</div>
	</form>

	{#if searching}
		<div class="flex items-center gap-3 py-6 text-sm text-zinc-400">
			<div class="h-5 w-5 animate-spin rounded-full border-2 border-accent border-t-transparent"></div>
			Searching…
		</div>
	{/if}

	{#if data.q.length < 2}
		<p class="py-16 text-center text-zinc-500">Search for a show, movie or channel.</p>
	{:else if data.loadError && !live.length}
		<p class="mt-6 rounded bg-red-500/10 px-4 py-3 text-sm text-red-400">{data.loadError}</p>
	{:else if total === 0 && channels === 'looking' && !searching}
		<div class="flex items-center gap-3 py-6 text-sm text-zinc-400" role="status">
			<div class="h-5 w-5 animate-spin rounded-full border-2 border-accent border-t-transparent"></div>
			Looking through the channels…
		</div>
	{:else if total === 0 && !searching}
		<div class="py-16 text-center">
			<p class="text-lg text-zinc-300">Your search for “{data.q}” did not have any matches.</p>
			<p class="mt-2 text-sm text-zinc-500">Try a different title, or a channel name.</p>
			{#if data.partial}
				<p class="mt-4 text-xs text-zinc-600">The catalog is still being indexed — more titles appear over the next few minutes.</p>
			{/if}
		</div>
	{/if}

	<div class="transition-opacity {searching ? 'opacity-50' : ''}">
		{#if data.titles.length}
			<section class="mt-4">
				<h2 class="mb-3 text-xl text-zinc-100">Movies &amp; TV</h2>
				<div class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8">
					{#each data.titles as item (item.type + item.id)}
						<MediaCard href="/{item.type === 'movie' ? 'movies' : 'series'}/{item.id}" image={item.icon} title={item.name} subtitle={subtitle(item, false)} />
					{/each}
				</div>
			</section>
		{/if}

		{#if data.otherLanguages.length}
			<section class="mt-10">
				<h2 class="mb-3 text-xl text-zinc-100">In other languages</h2>
				<div class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8">
					{#each data.otherLanguages as item (item.type + item.id)}
						<MediaCard href="/{item.type === 'movie' ? 'movies' : 'series'}/{item.id}" image={item.icon} title={item.name} subtitle={subtitle(item, true)} />
					{/each}
				</div>
			</section>
		{/if}

		{#if live.length}
			<section class="mt-10 transition-opacity {channels === 'looking' ? 'opacity-50' : ''}">
				<h2 class="mb-3 text-xl text-zinc-100">Live channels</h2>
				<div class="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
					{#each live as item (item.id)}
						<MediaCard href={liveUrl(item)} image={item.icon} title={item.name} landscape />
					{/each}
				</div>
			</section>
		{:else if channels === 'looking' && total > 0 && data.q.length >= 2}
			<p class="mt-10 text-sm text-zinc-500" role="status">Looking through the channels…</p>
		{:else if channels === 'unavailable' && data.q.length >= 2}
			<p class="mt-10 text-sm text-zinc-500">Channels couldn't be searched just now: the provider didn't answer.</p>
		{/if}

		{#if data.partial && total > 0}
			<p class="mt-8 text-xs text-zinc-600">The catalog is still being indexed — more results may appear shortly.</p>
		{/if}
	</div>
</div>
