<script lang="ts">
	import { browser } from '$app/environment';
	import { goto } from '$app/navigation';
	import VideoPlayer from '$lib/components/VideoPlayer.svelte';
	import { libraryShowUrl, libraryWatchUrl, savedPosition, savePosition, watchedFraction } from '$lib/library';

	let { data } = $props();

	const resumeAt = $derived.by(() => {
		if (!browser) return 0;
		const saved = savedPosition(data.path);
		return watchedFraction(saved) > 0 ? saved!.position : 0;
	});

	const nextUp = $derived(data.next ? { title: data.next.title, image: null } : null);

	/**
	 * Saves where one file has got to. The player keeps hold of this from the moment
	 * a file starts: its last report goes out while it's being swapped for the next
	 * episode, and by then `data` already describes that one.
	 */
	function saverFor(path: string) {
		return (position: number, duration: number) => {
			// The player first reports that it has started, with nothing to save yet
			if (position > 0 && duration > 0) savePosition(path, position, duration);
		};
	}
	const saveProgress = $derived(saverFor(data.path));

	function back() {
		if (history.length > 1) history.back();
		else goto(data.showKey ? libraryShowUrl(data.showKey) : '/downloads');
	}
</script>

<svelte:head><title>{data.title} — Streamer</title></svelte:head>

<div class="relative h-dvh w-full overflow-hidden bg-black">
	<VideoPlayer
		attempts={data.attempts}
		initialPosition={resumeAt}
		onProgress={saveProgress}
		{nextUp}
		onPlayNext={data.next ? () => goto(libraryWatchUrl(data.next!.path), { replaceState: true }) : undefined}
		transcode={data.transcode}
		audioCodec={data.audioCodec}
		durationHint={data.durationSecs}
		title={data.title}
		subtitle={data.subtitle}
		onBack={back}
	/>
</div>
