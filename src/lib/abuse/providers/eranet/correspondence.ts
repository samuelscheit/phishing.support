
import type { ProviderCorrespondence, ProviderDecision } from "../submission_contracts";
import { ERANET_PROVIDER } from "./definition";
import { asRecord, parseJsonRecord } from "../../../util/values";
import { snippet } from "../../../util/text";
import { fetchAs, type FetchLike } from "../../../http/fetch";
import { browserUserAgent } from "../../../network/service_identity";

/**
 * Eranet's review stages, in the order its "Query Progress" page numbers them
 * (`status` 1–5; labels from its web bundle, 2026-11-16).
 */
const ERANET_STATES = ["submitted", "material auditing", "supplement required", "processing", "process completed"] as const;

const ERANET_DECLINED = /\b(?:rejected|denied|refused|invalid|not\s+(?:found|registered|managed|hosted)|no\s+(?:abuse|violation|evidence|phishing|malware|threat)|does\s+not\s+violate|insufficient|(?:cannot|can't|can\s+not|unable\s+to)\s+(?:confirm|verify|suspend|hold|place\b[^\n;!?]{0,40}\bhold|put\b[^\n;!?]{0,40}\bhold|lock|disable|block|remove|take\s+action)|(?:(?:has|have|was|were|is|are|will|would|shall)\s+not|hasn't|haven't|isn't|wasn't|weren't|won't)\s+(?:(?:be|been)\s+)?(?:(?:placed|put|set)\s+on\s+(?:client\s*)?hold|suspended|blocked|disabled|removed|on\s+(?:client\s*)?hold|held|locked|deleted|terminated|taken\s+down|deactivated)|not\s+(?:(?:be|been)\s+)?(?:(?:placed|put|set)\s+on\s+(?:client\s*)?hold|suspended|blocked|disabled|removed|on\s+(?:client\s*)?hold|held|locked|deleted|terminated|taken\s+down|deactivated))\b/i;
const ERANET_ACTION_REVERSED = /\b(?:unlocked|unsuspended|re-?enabled|reactivated|restored)\b|\b(?:hold|suspension|lock|block)\b[^\n;!?]{0,60}\b(?:has\s+been\s+|was\s+|is\s+)?(?:lifted|removed|released|cleared|canceled|cancelled|revoked|ended)\b/i;
const ERANET_ACTION_FUTURE = /\b(?:will|would|shall|may|might)\s+be\s+(?:placed\s+on\s+|put\s+on\s+|set\s+to\s+)?(?:suspended|(?:client\s*)?hold|held|disabled|blocked|removed|deactivated|terminated|taken\s+down|locked|deleted)\b/i;
const ERANET_ACTION_TAKEN = /\b(?:has\s+been|have\s+been|was|were|is\s+now)\s+(?:placed\s+on\s+|put\s+on\s+|set\s+to\s+)?(?:suspended|(?:client\s*)?hold|held|disabled|blocked|removed|deactivated|terminated|taken\s+down|locked|deleted)\b|\b(?:domain|site|account|url|content)\s+(?:has\s+been\s+|was\s+|is\s+)?(?:suspended|disabled|blocked|removed|deactivated|terminated|taken\s+down|locked|deleted|held|on\s+(?:client\s*)?hold)\b|\b(?:placed|put|set)\s+(?:on|in|to)\s+(?:client\s*)?hold\b/i;

/**
 * Interpret Eranet's portal review state and `process_result` text:
 * `"process completed"` is often a suspension (`"Hello, this domain has been
 * suspended."`, `"The domain has been hold."`) or a rejection, rather than a
 * bare acknowledgement.
 */
export function eranetDecision(input: { state?: string; detail?: string }): ProviderDecision | undefined {
	if (input.state === "processing") return { outcome: "received", label: "Abuse confirmed, in progress" };
	if (input.state === "submitted" || input.state === "material auditing") return { outcome: "received", label: "Under review" };
	if (input.state !== "process completed") return undefined;
	const detail = input.detail?.trim();
	if (!detail) return undefined;
	if (ERANET_DECLINED.test(detail)) return { outcome: "declined", label: "Declined", sentence: detail };
	if (ERANET_ACTION_REVERSED.test(detail) || ERANET_ACTION_FUTURE.test(detail)) return undefined;
	if (ERANET_ACTION_TAKEN.test(detail)) return { outcome: "action_taken", label: "Domain suspended", sentence: detail };
	return undefined;
}

/**
 * Read a filed complaint's record by its receipt. Eranet answers in its own
 * portal, not by mail: its notices only say the status changed (production
 * receipt 900c40f7-944e-4944-a327-4b039439b8e4, keychainagent.pro: "The domain
 * has been hold."). The portal's lookup takes the receipt and the reporter's
 * mailbox, and needs no session.
 */
export async function fetchEranetCorrespondence(
	context: { confirmationId: string; signal?: AbortSignal },
	dependencies: { fetch?: FetchLike } = {},
): Promise<ProviderCorrespondence> {
	// The portal page's own lookup, so it goes out as that page's browser.
	const response = await fetchAs(browserUserAgent, dependencies.fetch)(`${ERANET_PROVIDER.apiBaseUrl}/DescribeInstanceByOrderNo`, {
		method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/json; charset=utf-8" },
		body: JSON.stringify({ OrderNo: context.confirmationId, Email: ERANET_PROVIDER.reporter.email }),
		redirect: "error",
		...(context.signal ? { signal: context.signal } : {}),
	});
	const text = await response.text();
	const body = parseJsonRecord(text);
	const record = asRecord(body?.Data);
	if (!response.ok || !record) throw new Error(`Eranet complaint lookup for ${context.confirmationId} failed with HTTP ${response.status}: ${snippet(text)}`);
	if (record.order_no !== context.confirmationId) throw new Error(`Eranet answered the lookup for ${context.confirmationId} with another complaint.`);
	const state = typeof record.status === "number" ? ERANET_STATES[record.status - 1] : undefined;
	// The outcome once processed; while Eranet waits on us, what it asks for.
	const detail = [record.process_result, record.review_remark].find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
	return { messages: [], ...(state ? { status: { state, ...(detail ? { detail } : {}) } } : {}) };
}
