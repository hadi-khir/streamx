<script lang="ts">
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import VideoPlayer from '$lib/components/VideoPlayer.svelte';
	import { episodeWatchUrl } from '$lib/episodes';
	import DownloadState from '$lib/components/DownloadState.svelte';
	import { downloadLabel, requestDownload, statusOf, type DownloadBody } from '$lib/downloads.svelte';
	import { displayName } from '$lib/titles';
	import type { EpgListing } from '$lib/server/xtream';

	let { data } = $props();

	// "Start from the beginning" is a one-off. Left in the address, a reload (or the
	// app coming back to this page) would start over again, and lose the place.
	afterNavigate(() => {
		const url = new URL(location.href);
		if (!url.searchParams.has('restart')) return;
		url.searchParams.delete('restart');
		history.replaceState(history.state, '', url);
	});

	let favorited = $state(false);
	$effect(() => {
		favorited = data.favorited;
	});

	// The guide arrives behind the player. What's on now is worked out here rather
	// than taken from the server, so a channel left on for the evening keeps up.
	let listings = $state<EpgListing[]>([]);
	let clock = $state(Date.now());
	$effect(() => {
		const pending = data.epg;
		let current = true;
		listings = [];
		pending.then((list) => current && (listings = list)).catch(() => {});
		return () => (current = false);
	});
	$effect(() => {
		if (data.type !== 'live') return;
		const tick = setInterval(() => (clock = Date.now()), 30_000);
		return () => clearInterval(tick);
	});
	const guide = $derived.by(() => {
		// Guides repeat themselves often enough to matter: one entry per start time
		const starts = new Set<number>();
		return listings
			.filter((e) => e.end * 1000 > clock && !starts.has(e.start) && starts.add(e.start))
			.map((e) => ({ ...e, now: e.start * 1000 <= clock && clock < e.end * 1000 }));
	});
	const nowPlaying = $derived(guide.find((e) => e.now));

	// Running low: ask for the next few hours
	let refilling = false;
	$effect(() => {
		if (data.type !== 'live' || listings.length === 0 || guide.length > 2 || refilling) return;
		refilling = true;
		const { connectionId, streamId } = data;
		fetch(`/api/epg/${connectionId}/${streamId}?limit=10`)
			.then((res) => (res.ok ? res.json() : null))
			.then((body) => {
				const fresh: EpgListing[] = body?.listings ?? [];
				if (data.streamId === streamId && fresh.some((e) => e.end * 1000 > Date.now())) listings = fresh;
			})
			.catch(() => {})
			// Whatever came back, not again for a while
			.finally(() => setTimeout(() => (refilling = false), 5 * 60_000));
	});

	// Live has nothing to save; films and episodes can go to the library for offline viewing
	const saveRequest = $derived<DownloadBody | null>(
		data.type === 'movie'
			? { kind: 'movie', connectionId: data.connectionId, streamId: data.streamId, name: data.name, ext: data.ext, poster: data.icon }
			: data.type === 'series' && data.seriesId
				? { kind: 'episode', connectionId: data.connectionId, seriesId: data.seriesId, episodeId: data.streamId, poster: data.seriesPoster }
				: null
	);
	const saveStatus = $derived(statusOf(data.connectionId, data.type === 'movie' ? 'movie' : 'series', data.streamId));
	let saving = false;
	let saveFailed = $state(false);
	$effect(() => {
		data.streamId;
		saveFailed = false;
	});

	async function save() {
		if (!saveRequest || saving) return;
		// Under way or done already: Downloads is where to see it
		if (saveStatus && saveStatus.state !== 'failed') return goto('/downloads');
		saving = true;
		saveFailed = !(await requestDownload(saveRequest)).ok;
		saving = false;
	}

	const next = $derived(data.nextEpisode);
	const nextUp = $derived(
		next ? { title: `S${next.season} E${next.num} · ${next.title}`, image: next.image } : null
	);

	function playNext() {
		if (!next || !data.seriesId) return;
		goto(
			episodeWatchUrl(
				{
					seriesId: data.seriesId,
					seriesName: data.seriesName || data.name,
					connId: data.connectionId,
					poster: data.seriesPoster
				},
				next
			)
		);
	}

	async function toggleFavorite() {
		favorited = !favorited;
		const res = await fetch('/api/favorites', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				connectionId: data.connectionId,
				streamType: data.type,
				streamId: data.streamId,
				name: data.name,
				icon: data.icon,
				ext: data.ext
			})
		}).catch(() => null);
		if (res?.ok) {
			favorited = (await res.json()).favorited;
		}
	}

	/**
	 * Reports for one title. The player keeps hold of this from the moment a title
	 * starts, because its last report goes out while it's being swapped for the next
	 * episode, and by then `data` already describes that one.
	 */
	function reporterFor(d: typeof data) {
		const target = {
			connectionId: d.connectionId,
			streamType: d.progressType,
			streamId: d.streamId,
			seriesId: d.seriesId,
			name: d.name,
			icon: d.icon,
			ext: d.ext
		};
		// Sent once: it's the same for every report of this title
		let seriesIcon = d.seriesPoster;
		return (position: number, duration: number) => {
			const body = JSON.stringify({ ...target, seriesIcon, position, duration });
			seriesIcon = null;
			// A beacon still goes out when the page is on its way out
			const queued = navigator.sendBeacon?.('/api/progress', new Blob([body], { type: 'application/json' }));
			if (!queued) {
				fetch('/api/progress', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
			}
		};
	}
	const reportProgress = $derived(reporterFor(data));

	let guideOpen = $state(false);

	// Episodes are saved as "Show — Episode"; the player shows them on two lines
	const [titleLine, ...restLines] = $derived(data.name.split(' — '));
	const subtitleLine = $derived(
		data.type === 'live'
			? (nowPlaying?.title ?? 'Live TV')
			: restLines
					.join(' — ')
					// Episode titles repeat the show: "Superstore (2015) - S01E07"
					.replace(titleLine, '')
					.replace(/^[\s\-–—:|]+/, '')
	);

	function back() {
		// Arriving by a shared link leaves nothing to go back to
		if (history.length > 1) history.back();
		else goto(data.type === 'live' ? '/live' : data.type === 'movie' ? '/movies' : '/series');
	}

	function fmtTime(unix: number): string {
		return new Date(unix * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	}
</script>

<svelte:head><title>{data.name} — Streamer</title></svelte:head>

{#snippet actions()}
	<a
		href="/feedback?from={encodeURIComponent(page.url.pathname + page.url.search)}"
		class="rounded-full p-2 text-white transition-colors hover:text-zinc-300"
		title="Report a bug or idea"
		aria-label="Report a bug or idea"
	>
		<svg class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24">
			<path stroke-linecap="round" stroke-linejoin="round" d="M3 3v1.5M3 21v-6m0 0 2.77-.693a9 9 0 0 1 6.208.682l.108.054a9 9 0 0 0 6.086.71l3.114-.732a48.524 48.524 0 0 1-.005-10.499l-3.11.732a9 9 0 0 1-6.085-.711l-.108-.054a9 9 0 0 0-6.208-.682L3 4.5M3 15V4.5" />
		</svg>
	</a>
	{#if data.type === 'live' && guide.length > 0}
		<button
			onclick={() => (guideOpen = !guideOpen)}
			class="rounded-full p-2 transition-colors {guideOpen ? 'text-accent' : 'text-white hover:text-zinc-300'}"
			title="Program guide"
			aria-label="Program guide"
		>
			<svg class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24">
				<path stroke-linecap="round" stroke-linejoin="round" d="M8.25 6.75h12M8.25 12h12m-12 5.25h12M3.75 6.75h.007v.008H3.75V6.75Zm.375 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0ZM3.75 12h.007v.008H3.75V12Zm.375 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm-.375 5.25h.007v.008H3.75v-.008Zm.375 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Z" />
			</svg>
		</button>
	{/if}
	{#if saveRequest}
		{@const label = saveFailed ? "Couldn't start the download. Try again" : downloadLabel(saveStatus)}
		<button
			onclick={save}
			class="rounded-full p-2 transition-colors {saveFailed ? 'text-red-300' : 'text-white hover:text-zinc-300'}"
			title={label}
			aria-label={label}
		>
			<DownloadState status={saveStatus} class="h-6 w-6" />
		</button>
	{/if}
	{#if data.type === 'live' || data.type === 'movie'}
		<button
			onclick={toggleFavorite}
			class="rounded-full p-2 transition-colors {favorited ? 'text-accent' : 'text-white hover:text-zinc-300'}"
			title={favorited ? 'Remove from Watchlist' : 'Add to Watchlist'}
			aria-label={favorited ? 'Remove from Watchlist' : 'Add to Watchlist'}
		>
			{#if favorited}
				<svg class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="m4.5 12.75 6 6 9-13.5" /></svg>
			{:else}
				<svg class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg>
			{/if}
		</button>
	{/if}
{/snippet}

<div class="relative h-dvh w-full overflow-hidden bg-black">
	<VideoPlayer
		attempts={data.attempts}
		live={data.type === 'live'}
		initialPosition={data.savedPosition}
		onProgress={reportProgress}
		{nextUp}
		onPlayNext={nextUp ? playNext : undefined}
		transcode={data.transcode}
		audioCodec={data.audioCodec}
		durationHint={data.durationSecs}
		artwork={data.seriesPoster || data.icon || null}
		title={displayName(titleLine)}
		subtitle={subtitleLine}
		onBack={back}
		{actions}
	/>

	{#if guideOpen && data.type === 'live'}
		<aside class="absolute inset-y-0 right-0 z-10 flex w-full max-w-sm flex-col bg-zinc-950/95 shadow-2xl backdrop-blur">
			<div class="flex items-center justify-between border-b border-white/10 px-5 py-4">
				<h3 class="text-base text-white">Program guide</h3>
				<button onclick={() => (guideOpen = false)} class="rounded-full p-1 text-zinc-400 hover:text-white" aria-label="Close guide">
					<svg class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
				</button>
			</div>
			<div class="flex-1 space-y-1 overflow-y-auto p-3">
				{#each guide as item (item.start)}
					<div class="rounded-md p-3 {item.now ? 'bg-white/10' : ''}">
						<div class="flex items-center gap-2 text-xs text-zinc-500 tabular-nums">
							{fmtTime(item.start)} – {fmtTime(item.end)}
							{#if item.now}
								<span class="rounded-sm bg-accent px-1.5 py-px text-[10px] font-bold text-on-accent">NOW</span>
							{/if}
						</div>
						<p class="mt-1 text-sm {item.now ? 'font-semibold text-white' : 'text-zinc-300'}">{item.title}</p>
						{#if item.description}
							<p class="mt-0.5 line-clamp-2 text-xs text-zinc-500">{item.description}</p>
						{/if}
					</div>
				{/each}
			</div>
		</aside>
	{/if}
</div>
