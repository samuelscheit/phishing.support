import { loadPopularDomains, POPULAR_DOMAIN_COUNT, resetPopularDomains, type PopularDomains } from "./popular_domains";

export const TRANCO_LATEST_URL = "https://tranco-list.eu/api/lists/date/latest";

/** Tranco's two endpoints: the latest list's id, then its top domains as `rank,domain` lines. */
export function tranco(options: { listId?: string; available?: boolean; domains?: string[]; failLatest?: number } = {}) {
	const requests: string[] = [];
	let failures = options.failLatest ?? 0;
	const domains = options.domains ?? ["google.com", "x.com", ...Array.from({ length: POPULAR_DOMAIN_COUNT - 2 }, (_, index) => `site-${index}.com`)];
	const fetch = async (url: string) => {
		requests.push(url);
		if (url === TRANCO_LATEST_URL) {
			if (failures-- > 0) return new Response("unavailable", { status: 503 });
			return Response.json({ list_id: options.listId ?? "Y895G", available: options.available ?? true, download: "ignored" });
		}
		return new Response(domains.map((domain, index) => `${index + 1},${domain}`).join("\r\n"), { headers: { "content-type": "text/csv" } });
	};
	return { fetch, requests };
}

/** Load the shared list from the fake, so code under test that reads it never downloads it: the default list plus `popular`. */
export async function primePopularDomains(popular: readonly string[] = []): Promise<PopularDomains> {
	resetPopularDomains();
	const { fetch } = tranco({ domains: [...popular, ...Array.from({ length: POPULAR_DOMAIN_COUNT - popular.length }, (_, index) => `site-${index}.com`)] });
	return loadPopularDomains({ fetch });
}
