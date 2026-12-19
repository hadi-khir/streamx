<script lang="ts">
	import { posterAt, tmdbFallback } from '$lib/images';
	import { displayName, yearIn } from '$lib/titles';
	import TitleCard from '$lib/components/TitleCard.svelte';

	let {
		href,
		image,
		title,
		subtitle = '',
		badge = '',
		rank = 0,
		progress = 0,
		landscape = false,
		contain = false,
		caption = undefined,
		onRemove = undefined,
		removeLabel = 'Remove',
		onNotForMe = undefined
	}: {
		href: string;
		image: string | null;
		title: string;
		subtitle?: string;
		badge?: string;
		/** Position in a ranked row */
		rank?: number;
		progress?: number;
		landscape?: boolean;
		/** Fit logos/stills inside the frame instead of cropping them */
		contain?: boolean;
		/** Name under the artwork; off by default only where a title card already shows it */
		caption?: boolean;
		onRemove?: (() => void) | undefined;
		removeLabel?: string;
		onNotForMe?: (() => void) | undefined;
	} = $props();

	// On error, retry dead provider-mirror artwork on TMDB's CDN before giving up
	let errors = $state(0);
	$effect(() => {
		image;
		errors = 0;
	});
	// Posters are asked for at card size. If that size isn't there, the original is tried
	// before falling back.
	const sized = $derived(landscape || contain ? image : posterAt(image, 'w342'));
	const candidates = $derived([...new Set([sized, image, tmdbFallback(image)].filter((u): u is string => !!u))]);
	const src = $derived(candidates[errors] ?? null);
	const fit = $derived(contain || landscape);
	const name = $derived(displayName(title));
	const showCaption = $derived(caption ?? (!!src || !!subtitle || !!badge || rank > 0));
</script>

<div class="group/card relative">
	<a
		{href}
		class="block rounded-md outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-950"
		aria-label={name}
	>
		<div
			class="relative {landscape ? 'aspect-video' : 'aspect-[2/3]'} overflow-hidden rounded-md bg-surface-800 shadow-sm ring-1 ring-white/10 transition duration-300 ease-out group-hover/card:-translate-y-1 group-hover/card:shadow-xl group-hover/card:shadow-black/50 group-hover/card:ring-accent/70"
		>
			{#if src}
				<img
					{src}
					alt=""
					loading="lazy"
					decoding="async"
					onerror={() => (errors += 1)}
					class="h-full w-full {fit ? 'object-contain p-4' : 'object-cover'}"
				/>
			{:else}
				<TitleCard title={name} year={landscape ? null : yearIn(title)} {landscape} />
			{/if}

			{#if progress > 0}
				<div class="absolute inset-x-0 bottom-0 h-[3px] bg-black/60">
					<div class="h-full bg-accent" style="width: {Math.min(100, progress * 100)}%"></div>
				</div>
			{/if}
		</div>
		{#if showCaption}
			<div class="flex items-baseline gap-2 pt-2">
				{#if rank}
					<span class="font-serif text-xl leading-none text-accent">{rank}</span>
				{/if}
				<div class="min-w-0 flex-1">
					<p class="truncate text-xs font-medium text-zinc-200 transition-colors group-hover/card:text-white sm:text-sm" title={name}>{name}</p>
					{#if subtitle || badge}
						<p class="truncate text-[11px] text-zinc-500 sm:text-xs">
							{#if badge}<span class="text-accent/90">{badge}</span>{/if}{#if badge && subtitle}&ensp;{/if}{subtitle}
						</p>
					{/if}
				</div>
			</div>
		{/if}
	</a>

	{#if onNotForMe}
		<button
			onclick={onNotForMe}
			class="absolute top-1.5 right-1.5 z-20 rounded-full bg-black/70 p-1.5 text-zinc-200 opacity-0 backdrop-blur-sm transition-opacity group-hover/card:opacity-100 hover:text-white focus-visible:opacity-100 max-md:opacity-80"
			title="Not for me"
			aria-label="Not for me: {name}"
		>
			<svg class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24">
				<path stroke-linecap="round" stroke-linejoin="round" d="M7.498 15.25H4.372c-1.026 0-1.945-.694-2.054-1.715a12.137 12.137 0 0 1-.068-1.285c0-2.848.992-5.464 2.649-7.521C5.287 4.247 5.886 4 6.504 4h4.016a4.5 4.5 0 0 1 1.423.23l3.114 1.04a4.5 4.5 0 0 0 1.423.23h1.294M7.498 15.25c.618 0 .991.724.725 1.282A7.471 7.471 0 0 0 7.5 19.75 2.25 2.25 0 0 0 9.75 22a.75.75 0 0 0 .75-.75v-.633c0-.573.11-1.14.322-1.672.304-.76.93-1.33 1.653-1.715a9.04 9.04 0 0 0 2.86-2.4c.498-.634 1.226-1.08 2.032-1.08h.384m-10.253 1.5H9.7m8.075-9.75c.01.05.027.1.05.148.593 1.2.925 2.55.925 3.977 0 1.487-.36 2.89-.999 4.125m.023-8.25c-.076-.365.183-.75.575-.75h.908c.889 0 1.713.518 1.972 1.368.339 1.11.521 2.287.521 3.507 0 1.553-.295 3.036-.831 4.398-.306.774-1.086 1.227-1.918 1.227h-1.053c-.472 0-.745-.556-.5-.96a8.95 8.95 0 0 0 .303-.54" />
			</svg>
		</button>
	{/if}

	{#if onRemove}
		<button
			onclick={onRemove}
			class="absolute top-1.5 right-1.5 z-20 rounded-full bg-black/70 p-1 text-zinc-200 backdrop-blur-sm opacity-0 transition-opacity group-hover/card:opacity-100 hover:text-white focus-visible:opacity-100 max-md:opacity-80"
			title={removeLabel}
			aria-label={removeLabel}
		>
			<svg class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24">
				<path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" />
			</svg>
		</button>
	{/if}
</div>
