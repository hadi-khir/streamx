/**
 * What the desktop apps add to the page. The Mac app answers on WebKit's message
 * handlers, the Windows and Linux app through `window.streamer` (its preload).
 * In a plain browser there's neither, and the page offers a path field instead.
 */
type FolderPicker = (current: string) => Promise<string | null>;

export function folderPicker(): FolderPicker | null {
	const page = window as unknown as {
		streamer?: { chooseFolder?: FolderPicker };
		webkit?: { messageHandlers?: { chooseFolder?: { postMessage(current: string): Promise<string | null> } } };
	};
	const electron = page.streamer?.chooseFolder;
	if (electron) return (current) => electron(current);
	const mac = page.webkit?.messageHandlers?.chooseFolder;
	if (mac) return async (current) => (await mac.postMessage(current)) || null;
	return null;
}
