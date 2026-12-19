<script lang="ts">
	import BrowseGrid from '$lib/components/BrowseGrid.svelte';
	import CategorySidebar from '$lib/components/CategorySidebar.svelte';
	import CategorySelect from '$lib/components/CategorySelect.svelte';

	let { data } = $props();
</script>

<svelte:head><title>Movies — Streamer</title></svelte:head>

<div class="flex h-full">
	<CategorySidebar
		basePath="/movies"
		allLabel="All movies"
		categories={data.categories}
		selected={data.selected}
		connId={data.connId}
		contentType="vod"
	/>

	<div class="min-w-0 flex-1 overflow-y-auto p-4 md:p-6">
		<div class="mb-4 flex items-center justify-between gap-3">
			<h1 class="text-2xl sm:text-3xl">Movies</h1>
			<CategorySelect basePath="/movies" allLabel="All movies" categories={data.categories} selected={data.selected} />
		</div>

		{#if data.loadError}
			<p class="rounded-xl bg-red-500/10 px-4 py-3 text-sm text-red-400">{data.loadError}</p>
		{:else if data.items.length === 0}
			<p class="py-16 text-center text-sm text-zinc-500">No movies in this category.</p>
		{:else}
			<BrowseGrid
				items={data.items}
				total={data.total}
				selected={data.selected}
				noun="movies"
				href={(item) => `/movies/${item.id}`}
			/>
		{/if}
	</div>
</div>
