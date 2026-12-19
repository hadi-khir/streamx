import { error } from '@sveltejs/kit';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { IMAGE, inLibrary, libraryFolder, VIDEO } from '$lib/server/library';
import type { RequestHandler } from './$types';

const TYPES: Record<string, string> = {
	mp4: 'video/mp4',
	m4v: 'video/mp4',
	mov: 'video/quicktime',
	mkv: 'video/x-matroska',
	webm: 'video/webm',
	avi: 'video/x-msvideo',
	ts: 'video/mp2t',
	m2ts: 'video/mp2t',
	wmv: 'video/x-ms-wmv',
	mpg: 'video/mpeg',
	mpeg: 'video/mpeg',
	flv: 'video/x-flv',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp'
};

/** A video or picture from the library folder, by its path there, with byte ranges for seeking. */
export const GET: RequestHandler = async ({ url, request, locals }) => {
	const full = inLibrary(libraryFolder(locals.user!.id), url.searchParams.get('path') ?? '');
	const ext = full ? extname(full).slice(1).toLowerCase() : '';
	if (!full || !(VIDEO.has(ext) || IMAGE.has(ext))) error(404, 'Not in the library');

	let size: number;
	try {
		// Not synchronously: the library is often on a disk that has to wake up first
		const info = await stat(full);
		if (!info.isFile()) throw new Error();
		size = info.size;
	} catch {
		error(404, 'Not in the library');
	}

	const headers = new Headers({ 'Content-Type': TYPES[ext] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes' });
	const range = request.headers.get('range')?.match(/^bytes=(\d*)-(\d*)$/);
	if (!range || (!range[1] && !range[2])) {
		headers.set('Content-Length', String(size));
		return new Response(Readable.toWeb(createReadStream(full)) as ReadableStream, { headers });
	}

	// "bytes=-500" is the last 500 bytes
	let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
	const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
	if (start >= size || start > end) {
		return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
	}
	start = Math.max(0, start);
	headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
	headers.set('Content-Length', String(end - start + 1));
	return new Response(Readable.toWeb(createReadStream(full, { start, end })) as ReadableStream, { status: 206, headers });
};
