<script lang="ts">
	import { goto } from '$app/navigation';
	import { downloadLabel, requestDownload, statusOf, type TitleStatus } from '$lib/downloads.svelte';
	import Billboard from '$lib/components/Billboard.svelte';
	import DownloadState from '$lib/components/DownloadState.svelte';
	import MediaCard from '$lib/components/MediaCard.svelte';
	import VersionPicker from '$lib/components/VersionPicker.svelte';
	import { displayName } from '$lib/titles';

	let { data } = $props();

	let favorited = $state(false);
	$effect(() => {
		favorited = data.favorited;
	});

	const watchUrl = $derived.by(() => {
		const q = new URLSearchParams({
			name: data.name,
			icon: data.poster ?? '',
			conn: String(data.connId),
			ext: data.ext
		});
		return `/watch/movie/${data.streamId}?${q}`;
	});

	let downloading = $state(false);
	let notice = $state<{ message: string; failed: boolean } | null>(null);

	// How its download is going, or that it's already in the library from before
	const status = $derived<TitleStatus | null>(
		statusOf(data.connId, 'movie', data.streamId) ?? (data.downloaded ? { state: 'done', fraction: 1 } : null)
	);

	/** Saves the film into the library folder; the Downloads page follows it. */
	async function download() {
		// Under way or done: Downloads is where to watch it, or stop it
		if (status && status.state !== 'failed') return goto('/downloads');
		downloading = true;
		const result = await requestDownload({
			kind: 'movie',
			connectionId: data.connId,
			streamId: data.streamId,
			name: data.name,
			ext: data.ext,
			year: data.year,
			poster: data.poster
		});
		downloading = false;
		notice = result.ok
			? { message: 'Downloading. It pauses while you watch on the same login, then carries on.', failed: false }
			: { message: result.message, failed: true };
	}

	const resumePct = $derived(
		data.progress && data.progress.duration > 0
			? Math.min(100, (data.progress.position / data.progress.duration) * 100)
			: 0
	);

	async function toggleFavorite() {
		favorited = !favorited;
		const res = await fetch('/api/favorites', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				connectionId: data.connId,
				streamType: 'movie',
				streamId: data.streamId,
				name: data.name,
				icon: data.poster,
				ext: data.ext
			})
		}).catch(() => null);
		if (res?.ok) favorited = (await res.json()).favorited;
	}

	const resuming = $derived(resumePct > 0 && resumePct < 95);
	const watched = $derived(resumePct >= 95);
	// What's left to watch, in the film's own terms rather than a percentage
	const timeLeft = $derived(
		resuming && data.progress ? fmtDuration(Math.max(60, data.progress.duration - data.progress.position)) : ''
	);
	const meta = $derived(
		[data.year, data.durationSecs ? fmtDuration(data.durationSecs) : null, ...data.genres.slice(0, 3)].filter(
			(x): x is string => !!x
		)
	);

	function fmtDuration(secs: number): string {
		const h = Math.floor(secs / 3600);
		const m = Math.round((secs % 3600) / 60);
		return h > 0 ? `${h}h ${m}m` : `${m}m`;
	}
</script>

<svelte:head><title>{displayName(data.name)} — Streamer</title></svelte:head>

<Billboard
	short
	title={displayName(data.name)}
	backdrop={data.backdrop}
	poster={data.poster}
	overview={data.overview}
	rating={data.rating}
	{meta}
>
	<a href={watchUrl} class="btn-play">
		<svg class="h-6 w-6 sm:h-7 sm:w-7" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" /></svg>
		{resuming ? 'Resume' : watched ? 'Play again' : 'Play'}
	</a>
	{#if resuming}
		<a href="{watchUrl}&restart=1" class="btn-round" title="Start from the beginning" aria-label="Start from the beginning">
			<svg class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24">
				<path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" />
			</svg>
		</a>
	{/if}
	<button
		onclick={toggleFavorite}
		class="btn-round"
		title={favorited ? 'Remove from Watchlist' : 'Add to Watchlist'}
		aria-label={favorited ? 'Remove from Watchlist' : 'Add to Watchlist'}
	>
		{#if favorited}
			<svg class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="m4.5 12.75 6 6 9-13.5" /></svg>
		{:else}
			<svg class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg>
		{/if}
	</button>
	<button
		onclick={download}
		disabled={downloading}
		class="btn-round disabled:opacity-50"
		title={downloadLabel(status)}
		aria-label={downloadLabel(status)}
	>
		<DownloadState {status} />
	</button>
	<VersionPicker versions={data.versions} current={data.streamId} href={(id) => `/movies/${id}?conn=${data.connId}`} />
</Billboard>

<div class="gutter relative z-10 mt-4 pb-20">
	{#if notice}
		<p class="mb-6 text-sm {notice.failed ? 'text-red-300' : 'text-zinc-400'}" role="status">
			{notice.message}
			{#if !notice.failed}<a href="/downloads" class="text-accent hover:underline">See Downloads</a>{/if}
		</p>
	{/if}
	{#if resuming}
		<div class="mb-6 flex max-w-md items-center gap-3">
			<div class="h-[3px] flex-1 rounded-full bg-zinc-700">
				<div class="h-full rounded-full bg-accent" style="width: {resumePct}%"></div>
			</div>
			<span class="text-xs text-zinc-400 tabular-nums">{timeLeft} left</span>
		</div>
	{/if}

	{#if data.cast || data.director || data.genres.length}
		<div class="max-w-3xl space-y-1.5 text-sm">
			{#if data.cast}
				<p class="line-clamp-2 text-zinc-500">Cast: <span class="text-zinc-300">{data.cast}</span></p>
			{/if}
			{#if data.director}
				<p class="text-zinc-500">Director: <span class="text-zinc-300">{data.director}</span></p>
			{/if}
			{#if data.genres.length}
				<p class="text-zinc-500">Genres: <span class="text-zinc-300">{data.genres.join(', ')}</span></p>
			{/if}
		</div>
	{/if}

	{#await data.similar then similar}
		{#if similar.length}
			<h2 class="mt-10 mb-3 text-xl sm:text-2xl">More like this</h2>
			<div class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8">
				{#each similar as item (item.kind + item.id)}
					<MediaCard
						href={item.kind === 'movie' ? `/movies/${item.id}?conn=${data.connId}` : `/series/${item.id}?conn=${data.connId}`}
						image={item.image}
						title={item.name}
						badge={item.rating ? `★ ${item.rating.toFixed(1)}` : ''}
					/>
				{/each}
			</div>
		{/if}
	{/await}
</div>
