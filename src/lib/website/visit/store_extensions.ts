import { lookupMalExt, toMalExtMatch, type MalExtMatch } from "../../exfiltration/downloads/malext";
import { extractExtensionStoreLinks, fetchStoreExtensionCrx, parseExtensionStoreUrl, type ExtensionStoreRef } from "../../malware/extension_id";
import { serviceUserAgent } from "../../network/service_identity";
import { extractWebsiteOutboundLinks } from "../analysis/fields";
import type { WebsiteAnalysisDependencies } from "../analysis/analysis_types";
import type { WebsiteLinkedExtension, WebsiteOfferedDownload } from "../types";
import { offeredDownloadOf } from "./offered_download";

/** Maximum Chrome Web Store / Edge Add-ons references checked against MalExt per page. */
const MAX_LINKED_STORE_EXTENSIONS = 5;
/** Non-store pages linking to more than this many distinct store extensions are treated as directories, not single-extension CTAs. */
const MAX_AUTO_FETCH_STORE_LINKS = 2;

function matchSeverity(match: MalExtMatch | undefined): number {
	if (!match) return 0;
	if (match.verdict === "malicious") return 3;
	if (match.verdict === "suspicious") return 2;
	return 1;
}

/**
 * Check any Chrome Web Store or Microsoft Edge Add-ons extension referenced by
 * `pageUrl` or its outbound links against MalExt Sentry, and (when the page did
 * not already deliver a direct download) fetch and statically inspect the live
 * `.crx` package from Google/Microsoft's official update server.
 */
export async function inspectLinkedStoreExtensions(params: {
	pageUrl: string;
	html: string;
	hasDirectDownload: boolean;
	dependencies: Pick<WebsiteAnalysisDependencies, "downloadLookups" | "lookupMalExt" | "fetchStoreExtension" | "signal">;
}): Promise<{ offeredDownload?: WebsiteOfferedDownload; linkedExtensions?: WebsiteLinkedExtension[] }> {
	const { pageUrl, html, hasDirectDownload, dependencies } = params;
	const directRef = parseExtensionStoreUrl(pageUrl);
	const outboundUrls = extractWebsiteOutboundLinks(html, pageUrl).map((link) => link.url);
	const refs = extractExtensionStoreLinks([pageUrl, ...outboundUrls]).slice(0, MAX_LINKED_STORE_EXTENSIONS);
	if (refs.length === 0) return {};

	const checkMalExt = dependencies.lookupMalExt ?? lookupMalExt;
	const checked: Array<{ ref: ExtensionStoreRef; malExt?: MalExtMatch }> = await Promise.all(
		refs.map(async (ref) => {
			const lookup = await checkMalExt({
				extensionId: ref.extensionId,
				...(dependencies.signal ? { signal: dependencies.signal } : {}),
			}).catch(() => undefined);
			const malExt = lookup?.state === "known"
				? toMalExtMatch(lookup.indicator)
				: lookup?.state === "not_found" && lookup.informationalIndicator
					? toMalExtMatch(lookup.informationalIndicator)
					: undefined;
			return { ref, ...(malExt ? { malExt } : {}) };
		}),
	);

	let fetchTarget: ExtensionStoreRef | undefined;
	if (!hasDirectDownload) {
		if (directRef) {
			fetchTarget = directRef;
		} else {
			const rankedHit = [...checked]
				.filter((item) => item.malExt !== undefined)
				.sort((a, b) => matchSeverity(b.malExt) - matchSeverity(a.malExt))[0];
			if (rankedHit) fetchTarget = rankedHit.ref;
			else if (refs.length <= MAX_AUTO_FETCH_STORE_LINKS) fetchTarget = refs[0];
		}
	}

	let offeredDownload: WebsiteOfferedDownload | undefined;
	let fetchedExtensionId: string | undefined;
	if (fetchTarget) {
		const fetchCrx = dependencies.fetchStoreExtension ?? fetchStoreExtensionCrx;
		const fetched = await fetchCrx(fetchTarget, dependencies.signal ? { signal: dependencies.signal } : {}).catch(() => undefined);
		if (fetched) {
			fetchedExtensionId = fetchTarget.extensionId;
			offeredDownload = await offeredDownloadOf(
				{
					url: fetched.url,
					fileName: fetched.fileName,
					...(fetched.contentType ? { contentType: fetched.contentType } : {}),
					bytes: fetched.bytes,
					userAgent: serviceUserAgent,
					observedAt: new Date(),
				},
				pageUrl,
				dependencies.downloadLookups,
				{ extensionId: fetchTarget.extensionId, storeUrl: fetchTarget.storeUrl },
			);
		}
	}

	const linkedExtensions: WebsiteLinkedExtension[] = checked.map(({ ref, malExt }) => {
		const crxFetched = ref.extensionId === fetchedExtensionId;
		const resolvedMalExt = malExt ?? (crxFetched ? offeredDownload?.inspection.malExt : undefined);
		return {
			store: ref.store,
			extensionId: ref.extensionId,
			storeUrl: ref.storeUrl,
			crxFetched,
			...(resolvedMalExt ? { malExt: resolvedMalExt } : {}),
		};
	});

	return {
		...(offeredDownload ? { offeredDownload } : {}),
		linkedExtensions,
	};
}
