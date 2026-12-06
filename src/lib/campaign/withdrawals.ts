/**
 * Sites taken out of the public record (a retraction) must vanish from
 * every cached public rendering at once, not when its cache would expire.
 * Renderers that cache register here; the repository tells them.
 */
const listeners = new Set<() => void>();

export function onPublicWithdrawal(listener: () => void): void {
	listeners.add(listener);
}

export function publicWithdrawal(): void {
	for (const listener of listeners) listener();
}
