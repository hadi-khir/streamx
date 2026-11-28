<script lang="ts">
	import { onMount } from 'svelte';
	import DownloadList from '$lib/components/DownloadList.svelte';
	import MediaCard from '$lib/components/MediaCard.svelte';
	import { formatBytes, libraryFileUrl, libraryShowUrl, libraryWatchUrl, savedPosition, watchedFraction } from '$lib/library';

	let { data } = $props();

	const library = $derived(data.library);
	const empty = $derived(!library.shows.length && !library.movies.length);

	// Where you got to is kept in this browser, so it's filled in once the page is here
	let progress = $state<Record<string, number>>({});
	onMount(() => {
		progress = Object.fromEntries(library.movies.map((m) => [m.path, watchedFraction(savedPosition(m.path))]));
	});

	function reveal() {
		fetch('/api/library/reveal', { method: 'POST' }).catch(() => null);
	}
</script>

<svelte:head><title>Downloads — Streamer</title></svelte:head>

<div class="gutter pt-6 pb-20">
	<div class="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
		<div class="min-w-0">
			<h1 class="text-2xl sm:text-3xl">Downloads</h1>
			<p class="mt-1 truncate text-sm text-zinc-500" title={library.folder}>
				Watch these without a connection. They're saved in <span class="text-zinc-300">{library.folder}</span>
			</p>
		</div>
		<div class="flex shrink-0 gap-2">
			<button onclick={reveal} class="rounded-full border border-white/15 px-4 py-2 text-sm text-zinc-200 transition-colors hover:border-accent hover:text-accent">
				Open folder
			</button>
			<a href="/settings#downloads" class="rounded-full border border-white/15 px-4 py-2 text-sm text-zinc-200 transition-colors hover:border-accent hover:text-accent">
				Change folder
			</a>
		</div>
	</div>

	{#if data.downloads.length}
		<section class="mt-8 max-w-3xl">
			<h2 class="mb-3 text-xl text-zinc-100">Downloading</h2>
			<DownloadList downloads={data.downloads} />
		</section>
	{/if}

	{#if empty && !data.downloads.length}
		<div class="mx-auto max-w-md py-20 text-center">
			<p class="text-lg text-zinc-300">Nothing downloaded yet.</p>
			<p class="mt-2 text-sm leading-relaxed text-zinc-500">
				Use the download button on a movie, an episode or a season, and it's saved here. You can also put your own videos in the
				folder, arranged however you like.
			</p>
		</div>
	{/if}

	{#if library.shows.length}
		<section class="mt-10">
			<h2 class="mb-3 text-xl text-zinc-100">TV Shows</h2>
			<div class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8">
				{#each library.shows as show (show.key)}
					<MediaCard
						href={libraryShowUrl(show.key)}
						image={show.poster ? libraryFileUrl(show.poster) : null}
						title={show.name}
						subtitle="{show.episodes.length} episode{show.episodes.length === 1 ? '' : 's'}"
						caption
					/>
				{/each}
			</div>
		</section>
	{/if}

	{#if library.movies.length}
		<section class="mt-10">
			<h2 class="mb-3 text-xl text-zinc-100">Movies</h2>
			<div class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8">
				{#each library.movies as movie (movie.path)}
					<MediaCard
						href={libraryWatchUrl(movie.path)}
						image={movie.poster ? libraryFileUrl(movie.poster) : null}
						title={movie.title}
						subtitle={formatBytes(movie.size)}
						progress={progress[movie.path] ?? 0}
						caption
					/>
				{/each}
			</div>
		</section>
	{/if}

	{#if library.archives.length}
		<section class="mt-10 max-w-3xl">
			<h2 class="text-xl text-zinc-100">To unzip</h2>
			<p class="mt-1 mb-3 text-sm text-zinc-500">Unzip these where they are, and what's inside will show up above.</p>
			<ul class="divide-y divide-white/10 rounded-lg border border-white/10 bg-surface-900">
				{#each library.archives as archive (archive.path)}
					<li class="flex items-baseline justify-between gap-4 px-4 py-3 text-sm">
						<span class="truncate text-zinc-200">{archive.path}</span>
						<span class="shrink-0 text-zinc-500">{formatBytes(archive.size)}</span>
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	{#if library.truncated}
		<p class="mt-10 text-sm text-zinc-500">
			This folder holds a lot more than videos, so not all of it is listed. Pick a folder just for Streamer in Settings.
		</p>
	{/if}
</div>
