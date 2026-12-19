import { redirect, json, type Handle, type ServerInit } from '@sveltejs/kit';
import * as auth from '$lib/server/auth';
import { restoreDownloads } from '$lib/server/downloads';
import { warmCatalog } from '$lib/server/catalog';
import { db } from '$lib/server/db';
import { connections } from '$lib/server/db/schema';

const PUBLIC_PATHS = new Set(['/login', '/register']);

// A stray rejection (a scanner's malformed URL, a provider socket dying
// mid-stream) must cost one request, not take the server down with it.
process.on('unhandledRejection', (reason) => {
	console.error('Unhandled rejection:', reason);
});
// The same for an error nobody was listening for: a provider socket or an ffmpeg
// pipe closing at the wrong moment. This is the app's only server, and a window
// with nothing behind it is worse than one request going wrong.
process.on('uncaughtException', (error) => {
	console.error('Uncaught exception:', error);
	// Not being able to listen at all is different: nothing would ever be served
	if ((error as NodeJS.ErrnoException)?.syscall === 'listen') process.exit(1);
});

export const init: ServerInit = () => {
	// Downloads that were under way when the app last quit carry on
	restoreDownloads().catch((e) => console.error("Couldn't restore the download queue:", e));
	// The saved catalog runs to tens of megabytes. Reading it in now, behind the
	// launch, beats doing it in the middle of the first page.
	try {
		for (const conn of db.select().from(connections).all()) warmCatalog(conn).catch(() => {});
	} catch (e) {
		console.error("Couldn't read the saved catalog ahead of time:", e);
	}
};

export const handle: Handle = async ({ event, resolve }) => {
	// SvelteKit can't decode a path like "/%c0", and a redirect thrown for one
	// escapes as an unhandled rejection — answer it here instead.
	try {
		decodeURI(event.url.pathname);
	} catch {
		return new Response('Bad Request', { status: 400 });
	}

	const token = event.cookies.get(auth.SESSION_COOKIE);

	if (token) {
		const { session, user, renewed } = auth.validateSessionToken(token);
		// Not on every answer: a Set-Cookie on each video segment and poll is noise
		if (session && renewed) auth.setSessionTokenCookie(event, token);
		else if (!session) auth.deleteSessionTokenCookie(event);
		event.locals.user = user;
		event.locals.session = session;
	} else {
		event.locals.user = null;
		event.locals.session = null;
	}

	const path = event.url.pathname;
	if (!event.locals.user && !PUBLIC_PATHS.has(path)) {
		if (path.startsWith('/api/')) {
			return json({ error: 'Authentication required' }, { status: 401 });
		}
		redirect(303, `/login${path !== '/' ? `?redirect=${encodeURIComponent(path)}` : ''}`);
	}
	if (event.locals.user && PUBLIC_PATHS.has(path)) {
		redirect(303, '/');
	}

	return resolve(event);
};
