<script lang="ts">
	import { untrack } from 'svelte';
	import { invalidate } from '$app/navigation';
	import { formatBytes } from '$lib/library';
	import { downloads as shared, isBusy as busy, refreshDownloads, seedDownloads } from '$lib/downloads.svelte';
	import type { DownloadView } from '$lib/server/downloads';

	let { downloads: initial }: { downloads: DownloadView[] } = $props();

	// The list is followed in one place for the whole app; this starts from what the page was served
	$effect(() => {
		const served = initial;
		untrack(() => seedDownloads(served));
	});
	const downloads = $derived(shared.loaded ? shared.list : initial);

	// Each file that finishes appears in the library below
	const arrivals = $derived(downloads.reduce((sum, d) => sum + d.filesDone, 0) + downloads.length * 1000);
	let seen: number | null = null;
	$effect(() => {
		const now = arrivals;
		if (seen != null && seen !== now) invalidate('app:library');
		seen = now;
	});

	async function cancel(d: DownloadView) {
		shared.list = shared.list.filter((x) => x.id !== d.id);
		await fetch(`/api/downloads/${d.id}`, { method: 'DELETE' }).catch(() => null);
		await refreshDownloads();
		invalidate('app:library');
	}

	function status(d: DownloadView): string {
		const many = d.files > 1;
		const count = many ? `${d.filesDone} of ${d.files} episodes` : '';
		const size = d.bytes ? `${formatBytes(d.bytesDone)} of ${formatBytes(d.bytes)}` : '';
		const missing = d.missing ? `${d.missing} not on the provider` : '';
		switch (d.status) {
			case 'queued':
				return 'Waiting for the download before it';
			case 'paused':
				return 'Paused while you watch on the same login';
			case 'downloading':
				return [count, many ? '' : size, missing].filter(Boolean).join(' · ') || 'Starting…';
			case 'done':
				return ['Downloaded', many ? count : '', missing].filter(Boolean).join(' · ');
			case 'failed':
				return d.error ?? "Couldn't download";
			case 'cancelled':
				return 'Cancelled';
		}
	}

	function fraction(d: DownloadView): number {
		if (d.status === 'done') return 1;
		if (d.files > 1) return d.filesDone / d.files;
		return d.bytes ? d.bytesDone / d.bytes : 0;
	}
</script>

{#if downloads.length}
	<ul class="divide-y divide-white/10 rounded-lg border border-white/10 bg-surface-900">
		{#each downloads as d (d.id)}
			<li class="flex items-center gap-4 px-4 py-3">
				<div class="min-w-0 flex-1">
					<div class="flex items-baseline justify-between gap-3">
						<p class="truncate text-sm font-semibold text-zinc-100">{d.title}</p>
						<p class="shrink-0 text-xs {d.status === 'failed' ? 'text-red-300' : 'text-zinc-400'}">{status(d)}</p>
					</div>
					{#if busy(d) || d.status === 'done'}
						<div class="mt-2 h-1 overflow-hidden rounded-full bg-surface-700">
							<div
								class="h-full rounded-full transition-[width] duration-500 {d.status === 'paused' ? 'bg-zinc-500' : 'bg-accent'}"
								style="width: {Math.max(busy(d) ? 2 : 0, fraction(d) * 100)}%"
							></div>
						</div>
					{/if}
					{#if d.current && d.files > 1 && d.status === 'downloading'}
						<p class="mt-1.5 truncate text-xs text-zinc-500">{d.current}{d.bytes ? ` · ${formatBytes(d.bytesDone)} so far` : ''}</p>
					{/if}
				</div>
				<button
					onclick={() => cancel(d)}
					class="shrink-0 rounded-full p-1.5 text-zinc-500 transition-colors hover:bg-surface-800 hover:text-white"
					title={busy(d) ? 'Cancel download' : 'Clear from list'}
					aria-label={busy(d) ? `Cancel downloading ${d.title}` : `Clear ${d.title} from the list`}
				>
					<svg class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
				</button>
			</li>
		{/each}
	</ul>
{/if}
