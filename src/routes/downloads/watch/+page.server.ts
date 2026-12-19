import { error } from '@sveltejs/kit';
import { extname } from 'node:path';
import { inLibrary, libraryFolder, readLibrary, VIDEO } from '$lib/server/library';
import { probe } from '$lib/server/transcode';
import { episodeLabel, libraryFileUrl } from '$lib/library';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const folder = libraryFolder(locals.user!.id);
	const path = url.searchParams.get('path') ?? '';
	const full = inLibrary(folder, path);
	const ext = extname(path).slice(1).toLowerCase();
	if (!full || !VIDEO.has(ext)) error(404, 'Not in your downloads');

	const library = await readLibrary(folder);
	const show = library.shows.find((s) => s.episodes.some((ep) => ep.path === path));
	const index = show?.episodes.findIndex((ep) => ep.path === path) ?? -1;
	const episode = show?.episodes[index];
	const next = show?.episodes[index + 1] ?? null;
	const movie = library.movies.find((m) => m.path === path);
	if (!episode && !movie) error(404, 'Not in your downloads');

	// Reading the file itself is quick: the player learns up front whether this
	// browser can play its sound, and how long a re-encode of it runs
	const info = await Promise.race([
		probe(full, `library:${full}`).catch(() => null),
		new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000))
	]);

	return {
		path,
		title: show?.name ?? movie!.title,
		subtitle: episode ? [episodeLabel(episode), episode.title].filter(Boolean).join(' · ') : '',
		attempts: [{ label: ext.toUpperCase(), method: 'direct' as const, url: libraryFileUrl(path) }],
		transcode: { url: `/api/library/transcode?${new URLSearchParams({ path, ext })}`, known: false },
		audioCodec: info?.audio[0]?.codec ?? null,
		durationSecs: info?.duration ?? null,
		showKey: show?.key ?? null,
		next: next ? { path: next.path, title: [episodeLabel(next), next.title].filter(Boolean).join(' · ') } : null
	};
};
