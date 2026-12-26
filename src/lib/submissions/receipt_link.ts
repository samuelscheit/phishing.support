import type { WebsiteSubmissionData } from "../db/schema";
import type { WebsiteNavigationHop } from "../website/types";

export const REPORTER_MHTML_NAME = "reporter-submitted.mhtml";
export const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024;

/** Link to an intake receipt without putting a user-supplied URL in the address bar. */
export function receiptLink(submissionId: string | bigint, receiptId?: string): string {
	const path = `/submissions/${submissionId}`;
	return receiptId ? `${path}?receipt=${encodeURIComponent(receiptId)}` : path;
}

/** Match the whole URL. A redirect response counts, a link merely named by a page does not. */
export function observedReceiptHop(website: WebsiteSubmissionData, url: string): WebsiteNavigationHop | undefined {
	let latest: WebsiteNavigationHop | undefined;
	for (const { hops } of website.routes ?? []) {
		for (const hop of hops) {
			if (hop.url !== url || !(hop.contentCaptured || hop.receivedAt)) continue;
			if (!latest || (hop.receivedAt ?? "") > (latest.receivedAt ?? "")) latest = hop;
		}
	}
	return latest;
}

/** Coverage includes the exact link waiting to be visited. Only a recorded hop has an observed time. */
export function coversReceiptUrl(website: WebsiteSubmissionData, url: string): boolean {
	return website.url === url || !!observedReceiptHop(website, url);
}
