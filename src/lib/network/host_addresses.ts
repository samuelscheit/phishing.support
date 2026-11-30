import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

/** How long one DNS question may take, over all its tries. */
const DNS_TIMEOUT_MS = 2_500;
const DNS_TRIES = 2;

/**
 * The addresses a host resolves to, A records then AAAA records (or only the
 * families asked for); an IP is its own address. A failed or cancelled
 * lookup answers none: callers treat a missing address as nothing known.
 * `signal` cancels every question still open.
 */
export async function resolveHostAddresses(host: string, options: { families?: ReadonlyArray<4 | 6>; signal?: AbortSignal } = {}): Promise<string[]> {
	if (isIP(host)) return [host];
	const { signal } = options;
	if (signal?.aborted) return [];
	const answers = await Promise.all((options.families ?? [4, 6]).map(async (family) => {
		const resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: DNS_TRIES });
		const cancel = () => resolver.cancel();
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			return await (family === 4 ? resolver.resolve4(host) : resolver.resolve6(host));
		} catch {
			return [];
		} finally {
			signal?.removeEventListener("abort", cancel);
		}
	}));
	return answers.flat();
}
