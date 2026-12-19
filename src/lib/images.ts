const TMDB_FILE = /\/([A-Za-z0-9]{20,})\.(jpg|jpeg|png)$/i;

/**
 * Many Xtream panels serve TMDB artwork through their own mirror hosts, which
 * frequently go dead. If a URL's filename looks like a TMDB file hash, return
 * the equivalent URL on TMDB's public image CDN (no API key required).
 */
export function tmdbFallback(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		const u = new URL(url);
		if (u.hostname === 'image.tmdb.org') return null;
		const m = u.pathname.match(TMDB_FILE);
		return m ? `https://image.tmdb.org/t/p/w300/${m[1]}.${m[2].toLowerCase()}` : null;
	} catch {
		return null;
	}
}

const TMDB_SIZED = /^(https:\/\/image\.tmdb\.org\/t\/p\/)[^/]+(\/[^/?#]+)$/;

/**
 * Catalog artwork is nearly all TMDB posters at 600x900, shown in cards a
 * quarter of that size. Asking TMDB for the size that fits makes a grid of
 * them a fraction of the download. Anything that isn't a TMDB image is left alone.
 */
export function posterAt(url: string | null | undefined, size: 'w185' | 'w342' | 'w500'): string | null {
	if (!url) return null;
	const m = url.match(TMDB_SIZED);
	return m ? `${m[1]}${size}${m[2]}` : url;
}
