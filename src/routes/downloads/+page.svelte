<script lang="ts">
	import DownloadList from '$lib/components/DownloadList.svelte';
	import MediaCard from '$lib/components/MediaCard.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import { formatBytes, libraryFileUrl, libraryShowUrl, libraryWatchUrl, savedPosition, watchedFraction } from '$lib/library';
	import type { Library } from '$lib/server/library';

	let { data } = $props();

	// The folder is read behind the page. What was listed stays up while it's read
	// again (a download finishing asks for that), so the page doesn't blink.
	let library = $state<Library | null>(null);
	let failed = $state(false);
	// Where you got to is kept in this browser, so it's filled in once the list is here
	let progress = $state<Record<string, number>>({});
	$effect(() => {
		const pending = data.library;
		let current = true;
		pending.then(
			(read) => {
				if (!current) return;
				library = read;
				failed = false;
				progress = Object.fromEntries(read.movies.map((m) => [m.path, watchedFraction(savedPosition(m.path))]));
			},
			() => current && (failed = true)
		);
		return () => (current = false);
	});

	const empty = $derived(library != null && !library.shows.length && !library.movies.length);

	function reveal() {
		fetch('/api/library/reveal', { method: 'POST' }).catch(() => null);
	}
</script>

<svelte:head><title>Downloads — Streamer</title></svelte:head>

<div class="gutter pt-6 pb-20">
	<div class="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
		<div class="min-w-0">
			<h1 class="text-2xl sm:text-3xl">Downloads</h1>
			<p class="mt-1 truncate text-sm text-zinc-500" title={data.folder}>
				Watch these without a connection. They're saved in <span class="text-zinc-300">{data.folder}</span>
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

	{#if !library}
		<div class="mx-auto max-w-md py-20 text-center" role="status">
			{#if failed}
				<p class="text-lg text-zinc-300">Couldn't read the downloads folder.</p>
				<p class="mt-2 text-sm leading-relaxed text-zinc-500">Check that its disk is connected, or pick another folder.</p>
			{:else}
				<div class="flex justify-center"><Spinner /></div>
				<p class="mt-5 text-sm text-zinc-500">Reading your downloads folder…</p>
			{/if}
		</div>
	{:else if library.unavailable}
		<div class="mx-auto max-w-md py-20 text-center" role="status">
			<p class="text-lg text-zinc-300">The downloads folder can't be opened right now.</p>
			<p class="mt-2 text-sm leading-relaxed text-zinc-500">
				If it's on an external or network disk, connect it and come back. Or choose another folder with Change folder.
			</p>
		</div>
	{:else if empty && !data.downloads.length}
		<div class="mx-auto max-w-md py-20 text-center">
			<p class="text-lg text-zinc-300">Nothing downloaded yet.</p>
			<p class="mt-2 text-sm leading-relaxed text-zinc-500">
				Use the download button on a movie, an episode or a season, and it's saved here. You can also put your own videos in the
				folder, arranged however you like.
			</p>
		</div>
	{/if}

	{#if library?.shows.length}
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

	{#if library?.movies.length}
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

	{#if library?.archives.length}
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

	{#if library?.truncated}
		<p class="mt-10 text-sm text-zinc-500">
			This folder holds a lot more than videos, so not all of it is listed. Pick a folder just for Streamer in Settings.
		</p>
	{/if}
</div>
