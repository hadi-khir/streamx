<script lang="ts">
	import { onMount } from 'svelte';
	import FallbackImage from '$lib/components/FallbackImage.svelte';
	import TitleCard from '$lib/components/TitleCard.svelte';
	import { episodeLabel, formatBytes, libraryFileUrl, libraryWatchUrl, nextToWatch, savedPosition, watchedFraction } from '$lib/library';

	let { data } = $props();

	const show = $derived(data.show);
	const seasons = $derived.by(() => {
		const groups = new Map<number | null, typeof show.episodes>();
		for (const ep of show.episodes) groups.set(ep.season, [...(groups.get(ep.season) ?? []), ep]);
		return [...groups];
	});

	let progress = $state<Record<string, number>>({});
	let upNext = $state<{ episode: (typeof show.episodes)[number]; resume: boolean } | null>(null);
	onMount(() => {
		progress = Object.fromEntries(show.episodes.map((ep) => [ep.path, watchedFraction(savedPosition(ep.path))]));
		upNext = nextToWatch(show.episodes);
	});
</script>

<svelte:head><title>{show.name} — Downloads — Streamer</title></svelte:head>

<div class="gutter pt-6 pb-20">
	<a href="/downloads" class="text-sm text-zinc-400 transition-colors hover:text-white">← Downloads</a>

	<div class="mt-4 flex items-end gap-5">
		<div class="hidden w-28 shrink-0 overflow-hidden rounded-md ring-1 ring-white/10 sm:block">
			<div class="aspect-[2/3]">
				<FallbackImage sources={[show.poster ? libraryFileUrl(show.poster) : null]} imgClass="h-full w-full object-cover">
					{#snippet fallback()}
						<TitleCard title={show.name} />
					{/snippet}
				</FallbackImage>
			</div>
		</div>
		<div class="min-w-0">
			<h1 class="text-2xl sm:text-4xl">{show.name}</h1>
			<p class="mt-1 text-sm text-zinc-400">{show.episodes.length} episode{show.episodes.length === 1 ? '' : 's'} downloaded</p>
			{#if upNext}
				<a href={libraryWatchUrl(upNext.episode.path)} class="btn-play mt-4">
					<svg class="h-6 w-6" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" /></svg>
					{upNext.resume ? 'Resume' : 'Play'}
					{episodeLabel(upNext.episode)}
				</a>
			{/if}
		</div>
	</div>

	<div class="mt-8 max-w-4xl">
		{#each seasons as [season, episodes] (season)}
			{#if seasons.length > 1 || season != null}
				<h2 class="mt-6 border-b border-white/10 pb-3 text-xl">{season != null ? `Season ${season}` : 'Other episodes'}</h2>
			{/if}
			<ol>
				{#each episodes as ep (ep.path)}
					<li class="border-b border-white/10">
						<a href={libraryWatchUrl(ep.path)} class="group/ep flex items-center gap-4 rounded px-1 py-3 transition-colors hover:bg-surface-800 sm:px-4">
							<span class="w-14 shrink-0 text-sm text-zinc-500 tabular-nums">{episodeLabel(ep)}</span>
							<div class="min-w-0 flex-1">
								<p class="truncate text-sm font-semibold text-zinc-100 sm:text-base">{ep.title || `Episode ${ep.episode ?? ''}`}</p>
								{#if (progress[ep.path] ?? 0) > 0}
									<div class="mt-1.5 h-[3px] max-w-48 rounded-full bg-zinc-700">
										<div class="h-full rounded-full bg-accent" style="width: {progress[ep.path] * 100}%"></div>
									</div>
								{/if}
							</div>
							<span class="shrink-0 text-xs text-zinc-500">{formatBytes(ep.size)}</span>
							<span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent opacity-0 transition-opacity group-hover/ep:opacity-100">
								<svg class="ml-0.5 h-4 w-4" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" /></svg>
							</span>
						</a>
					</li>
				{/each}
			</ol>
		{/each}
	</div>
</div>
