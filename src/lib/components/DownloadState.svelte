<script lang="ts">
	import type { TitleStatus } from '$lib/downloads.svelte';

	/**
	 * The download arrow, or how the download is going in its place: a ring that
	 * fills as the file arrives, a tick once it's in the library.
	 */
	let { status, class: size = 'h-5 w-5' }: { status: TitleStatus | null; class?: string } = $props();

	const R = 9;
	const LENGTH = 2 * Math.PI * R;
</script>

{#if !status || status.state === 'failed'}
	<svg class={size} fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24" aria-hidden="true">
		<path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3" />
	</svg>
{:else if status.state === 'done'}
	<svg class="{size} text-accent" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
		<circle cx="12" cy="12" r={R} stroke-width="1.5" />
		<path stroke-linecap="round" stroke-linejoin="round" d="m8 12.5 2.75 2.75L16 9.5" />
	</svg>
{:else}
	<svg class="{size} {status.state === 'downloading' ? 'text-accent' : 'text-zinc-400'}" fill="none" viewBox="0 0 24 24" aria-hidden="true">
		<circle cx="12" cy="12" r={R} stroke="currentColor" stroke-opacity=".25" stroke-width="2" />
		{#if status.state === 'waiting'}
			<!-- Queued: a clock face, nothing has arrived yet -->
			<path stroke="currentColor" stroke-width="1.75" stroke-linecap="round" d="M12 8v4l2.5 1.5" />
		{:else}
			<circle
				cx="12"
				cy="12"
				r={R}
				stroke="currentColor"
				stroke-width="2"
				stroke-linecap="round"
				stroke-dasharray={LENGTH}
				stroke-dashoffset={LENGTH * (1 - Math.max(0.03, status.fraction))}
				transform="rotate(-90 12 12)"
				class="transition-[stroke-dashoffset] duration-700"
			/>
			{#if status.state === 'paused'}
				<path stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M10 9.5v5M14 9.5v5" />
			{:else}
				<rect x="9.75" y="9.75" width="4.5" height="4.5" rx="1" fill="currentColor" />
			{/if}
		{/if}
	</svg>
{/if}
