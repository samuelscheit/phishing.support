import { fetchAs, type FetchLike } from "../../../http/fetch";
import { serviceUserAgent } from "../../../network/service_identity";
import { ProviderNoticeChannelUsedError, ProviderSubmissionRejectedError, type DecisionAnswer, type ProviderSubmittedAttachment } from "../submission_contracts";
import { defangMarkup } from "../../../malware/defang";
import { NETCRAFT_SUBMISSION_URL_PREFIX, netcraftRefusalDetail } from "./api";

/** Netcraft answers an issue report within seconds; a lost answer is an unknown outcome, never repeated. */
const ISSUE_TIMEOUT_MS = 30_000;
const MAX_REASON = 1_000;
/** Netcraft's answer to a second issue report on one submission. */
const ONE_ISSUE_PER_SUBMISSION = /only one issue report per submission/i;

/** The message's lead paragraph, past its greeting: what each misclassified URL is said to be. */
function leadParagraph(body: string): string {
	const paragraphs = body.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
	const lead = paragraphs.find((paragraph) => !/^(?:hello|hi|dear)\b/i.test(paragraph)) ?? paragraphs[0] ?? body.trim();
	return lead.length > MAX_REASON ? `${lead.slice(0, MAX_REASON - 1)}…` : lead;
}

/**
 * Netcraft's "Report an issue" on a submission
 * (`POST /api/v3/submission/<uuid>/report_issue`): every URL the report named
 * as misclassified, each with the message's lead paragraph as its reason, and
 * the whole message as additional information, markup spelled so that its
 * firewall lets it through (`defangMarkup`). It takes no files, and one
 * report per submission, ever (`ProviderNoticeChannelUsedError` for a
 * second). A 4xx is Netcraft's named refusal: nothing was filed.
 */
export async function submitNetcraftIssue(answer: DecisionAnswer, markSending: (attachments?: ReadonlyArray<ProviderSubmittedAttachment>) => Promise<void>, fetchImpl?: FetchLike): Promise<void> {
	if (!answer.reportedUrls.length) throw new Error(`Netcraft submission ${answer.confirmationId} names no URL to report an issue about.`);
	const reason = defangMarkup(leadParagraph(answer.body));
	// The API refuses an empty `hash_misclassifications` ("Properties not allowed").
	const body = { url_misclassifications: answer.reportedUrls.map((url) => ({ url, reason })), additional_info: defangMarkup(answer.body) };
	const signal = answer.signal ? AbortSignal.any([answer.signal, AbortSignal.timeout(ISSUE_TIMEOUT_MS)]) : AbortSignal.timeout(ISSUE_TIMEOUT_MS);
	await markSending([]);
	const response = await fetchAs(serviceUserAgent, fetchImpl)(`${NETCRAFT_SUBMISSION_URL_PREFIX}${encodeURIComponent(answer.confirmationId)}/report_issue`, {
		method: "POST",
		headers: { accept: "application/json", "content-type": "application/json" },
		body: JSON.stringify(body),
		signal,
	});
	if (response.status >= 400 && response.status < 500) {
		const text = (await response.text()).slice(0, 500);
		const message = `Netcraft refused the issue report: HTTP ${response.status} ${netcraftRefusalDetail(response.status, text)}`;
		throw response.status === 400 && ONE_ISSUE_PER_SUBMISSION.test(text) ? new ProviderNoticeChannelUsedError(message) : new ProviderSubmissionRejectedError(message);
	}
	if (!response.ok) throw new Error(`Netcraft answered the issue report with HTTP ${response.status}.`);
}
