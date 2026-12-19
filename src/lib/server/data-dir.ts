import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { env } from '$env/dynamic/private';

/** Where the database lives, and with it everything else the app keeps between launches. */
export function dataDir(): string {
	return dirname(env.DATABASE_URL || './data/streamx.db');
}

export const dataPath = (...parts: string[]) => join(dataDir(), ...parts);

/** A JSON file from the data folder, or null if it isn't there or can't be read. */
export async function readJson<T>(path: string): Promise<T | null> {
	try {
		return JSON.parse(await readFile(path, 'utf8')) as T;
	} catch {
		return null;
	}
}

/** Written beside the target and renamed over it, so a crash mid-write can't leave half a file. */
export async function writeJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const partial = `${path}.tmp`;
	await writeFile(partial, JSON.stringify(value));
	await rename(partial, path);
}
