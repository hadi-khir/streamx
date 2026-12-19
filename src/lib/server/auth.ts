import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { hash, verify } from '@node-rs/argon2';
import type { RequestEvent } from '@sveltejs/kit';
import { db } from '$lib/server/db';
import { users, sessions } from '$lib/server/db/schema';
import { DEFAULT_LANGUAGE } from '$lib/languages';

const DAY_MS = 1000 * 60 * 60 * 24;
const SESSION_LIFETIME = 30 * DAY_MS;
const RENEW_THRESHOLD = 15 * DAY_MS;

export const SESSION_COOKIE = 'session';

export type SessionUser = { id: string; username: string; activeConnectionId: number | null; language: string };
export type SessionInfo = { id: string; userId: string; expiresAt: number };

const ARGON2_OPTS = { memoryCost: 19456, timeCost: 2, outputLen: 32, parallelism: 1 };

function hashToken(token: string): string {
	return createHash('sha256').update(token).digest('hex');
}

export function generateSessionToken(): string {
	return randomBytes(24).toString('base64url');
}

export function createSession(token: string, userId: string): SessionInfo {
	const session: SessionInfo = {
		id: hashToken(token),
		userId,
		expiresAt: Date.now() + SESSION_LIFETIME
	};
	db.insert(sessions).values(session).run();
	return session;
}

export function validateSessionToken(token: string): {
	session: SessionInfo | null;
	user: SessionUser | null;
	/** The session was just extended: a good moment to push the cookie's own expiry out too */
	renewed: boolean;
} {
	const sessionId = hashToken(token);
	const row = db
		.select({
			session: sessions,
			user: { id: users.id, username: users.username, activeConnectionId: users.activeConnectionId, language: users.language }
		})
		.from(sessions)
		.innerJoin(users, eq(sessions.userId, users.id))
		.where(eq(sessions.id, sessionId))
		.get();

	if (!row) return { session: null, user: null, renewed: false };

	if (Date.now() >= row.session.expiresAt) {
		db.delete(sessions).where(eq(sessions.id, sessionId)).run();
		return { session: null, user: null, renewed: false };
	}

	let renewed = false;
	if (Date.now() >= row.session.expiresAt - RENEW_THRESHOLD) {
		row.session.expiresAt = Date.now() + SESSION_LIFETIME;
		db.update(sessions)
			.set({ expiresAt: row.session.expiresAt })
			.where(eq(sessions.id, sessionId))
			.run();
		renewed = true;
	}

	return { session: row.session, user: row.user, renewed };
}

export function invalidateSession(sessionId: string): void {
	db.delete(sessions).where(eq(sessions.id, sessionId)).run();
}

/**
 * SvelteKit marks cookies Secure everywhere but http://localhost. The desktop apps serve
 * on http://127.0.0.1 and a home server is often plain http on a LAN address, where a
 * Secure cookie is refused or never sent back, which reads as being signed out on the
 * next click. So it's Secure exactly when the page is.
 */
const isSecure = (event: RequestEvent) => event.url.protocol === 'https:';

// The cookie only carries the token: whether it's still good is the database's to
// say. So the cookie is kept as long as browsers allow, rather than expiring with
// the session. Tied to the session's expiry, it had to be re-sent each time that
// moved, and one answer that never arrived signed you out two weeks later.
const COOKIE_LIFETIME = 400 * DAY_MS;

export function setSessionTokenCookie(event: RequestEvent, token: string): void {
	event.cookies.set(SESSION_COOKIE, token, {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		secure: isSecure(event),
		expires: new Date(Date.now() + COOKIE_LIFETIME)
	});
}

export function deleteSessionTokenCookie(event: RequestEvent): void {
	event.cookies.delete(SESSION_COOKIE, { path: '/', secure: isSecure(event) });
}

export async function createUser(username: string, password: string): Promise<SessionUser> {
	const passwordHash = await hash(password, ARGON2_OPTS);
	const user = { id: randomUUID(), username, passwordHash };
	db.insert(users).values(user).run();
	return { id: user.id, username, activeConnectionId: null, language: DEFAULT_LANGUAGE };
}

export async function verifyLogin(
	username: string,
	password: string
): Promise<SessionUser | null> {
	const user = db.select().from(users).where(eq(users.username, username)).get();
	if (!user) return null;
	const valid = await verify(user.passwordHash, password);
	if (!valid) return null;
	return { id: user.id, username: user.username, activeConnectionId: user.activeConnectionId, language: user.language };
}
