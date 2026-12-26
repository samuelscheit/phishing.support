import type { DbExecutor } from "../db";
import { guardedWrite } from "../db/guard";
import { SubmissionsEntity } from "../db/entities/submissions";
import type { EmailLink, EmailSubmissionData } from "../db/schema";
import type { ReporterMetadata } from "../http/reporter_headers";
import { isOwnServiceUrl } from "../network/service_identity";
import { createWebsiteReceipt, type WebsiteSubmissionOptions } from "../submissions/website";
import { fairKeyOfCaseId } from "../website/visit_queue/queue";
import type { MailData } from "./ai";
import type { MailAttempt } from "./attempt";
import { getMailWebsiteUrls } from "./parse";

export type CreateMailWebsite = (options: WebsiteSubmissionOptions) => Promise<{ id: bigint; receiptId?: string }>;

/** Re-open just the missing links. Never submit the email, classify again or replace existing receipts. */
export async function retryMailLinks(submissionId: bigint, attempt: MailAttempt, createWebsite?: CreateMailWebsite) {
	const submission = await SubmissionsEntity.get(submissionId);
	if (submission?.data.kind !== "email" || submission.status === "retracted") return;
	const mail = submission.data.email;
	if (!mail?.retryingLinks || !mail.linkedWebsites) return;
	const urls = mail.linkedWebsites.filter((entry) => "error" in entry).map(({ url }) => url);
	const retried = await handOffMailLinks({
		submissionId, mail, urls, createWebsite, attempt,
		reporter: { reporterIp: submission.reporterIp ?? undefined, reporterCountry: submission.reporterCountry ?? undefined },
	});
	await saveMailLinks(submissionId, mail, retried, submission.status === "reported", attempt);
}

function linkSummary(opened: number, total: number, reported: boolean): string | null {
	const missing = total - opened;
	if (missing) {
		if (total === 1) return "We could not open a case for the link in this email. You can try it again.";
		const retry = missing === 1 ? "Retry the remaining link." : `Retry the remaining ${missing} links.`;
		return `${opened} of ${total} links ${opened === 1 ? "has" : "have"} a case. ${retry}`;
	}
	if (reported) return null;
	return total === 1 ? "This email requests a takedown. Follow the checks on the linked case."
		: `This email requests a takedown. Each of its ${total} links has a case where you can follow the checks.`;
}

/** Preserve every previous receipt. A link retry carries only the cases that did not open. */
export function saveMailLinksIn(tx: DbExecutor, submissionId: bigint, mail: EmailSubmissionData, results: EmailLink[], reported: boolean) {
	const byUrl = new Map(results.map((entry) => [entry.url, entry]));
	const linkedWebsites = mail.retryingLinks && mail.linkedWebsites
		? mail.linkedWebsites.map((entry) => "error" in entry ? byUrl.get(entry.url) ?? entry : entry)
		: results;
	const opened = linkedWebsites.filter((item) => "submissionId" in item).length;
	const status = reported ? "reported" : opened ? "collected" : "failed";
	const info = linkSummary(opened, linkedWebsites.length, reported);
	const { retryingLinks: _pending, ...saved } = mail;
	SubmissionsEntity.updateIn(tx, submissionId, { status, info, data: { kind: "email", email: { ...saved, linkedWebsites } } });
}

export async function saveMailLinks(submissionId: bigint, mail: EmailSubmissionData, linkedWebsites: EmailLink[], reported: boolean, attempt: MailAttempt) {
	await guardedWrite(attempt.assertCurrent, (tx) => saveMailLinksIn(tx, submissionId, mail, linkedWebsites, reported));
}

/** Every eligible link keeps an outcome, even when two links refer to the same case. */
export async function handOffMailLinks(params: {
	mail: MailData;
	submissionId: bigint;
	reporter: ReporterMetadata;
	urls?: readonly string[];
	createWebsite?: CreateMailWebsite;
	attempt?: MailAttempt;
}): Promise<EmailLink[]> {
	const createWebsite: CreateMailWebsite = params.createWebsite ?? createWebsiteReceipt;
	const { attempt } = params;
	const urls = [...new Set(params.urls ?? getMailWebsiteUrls(params.mail))].filter((url) => !isOwnServiceUrl(url));
	const progress = attempt?.beginLinks(urls) ?? { urls, results: [] };
	const linked: EmailLink[] = [...progress.results];
	const fairKey = await fairKeyOfCaseId(params.submissionId);
	// The uploader's browser headers are not the environment in which a recipient opens a link.
	const { reporterHeaders: _omittedHeaders, ...reporter } = params.reporter;
	for (const url of progress.urls.slice(linked.length)) {
		attempt?.assertCurrent();
		let result: EmailLink;
		try {
			const { id, receiptId } = await createWebsite({ url, source: `email:${params.submissionId}`, ...reporter, fairKey, assertCurrent: attempt?.assertCurrent });
			result = { url, submissionId: id.toString(), ...(receiptId ? { receiptId } : {}) };
		} catch (error) {
			attempt?.assertCurrent();
			console.error(`Failed to open a website case for ${url} linked from email ${params.submissionId}:`, error);
			result = { url, error: "Could not open a case for this link. Try again." };
		}
		attempt?.recordLink(result);
		linked.push(result);
	}
	return linked;
}
