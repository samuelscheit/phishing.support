import type { ValidatedAbuseReportRequest } from "../abuse/contracts";
import { abuseEmailCaseUrl } from "../abuse/mail/draft";
import { unlessRetractedSite } from "../abuse/persistence/retraction";
import { AbuseRepository, type CreatedAbuseReport } from "../abuse/repository";
import { SubmissionsEntity } from "../db/entities/submissions";
import type { WebsiteSubmissionData } from "../db/schema";
import type { ReporterMetadata } from "../http/reporter_headers";
import { caseReportedAs } from "../submissions/finding";
import { websiteSite } from "../website/info/site";
import { hashStableJson, sha256Hex, stableJson } from "../util/hash";
import { X_POST_EVIDENCE_NAME, xAccountTarget, type XPost } from "./post";

/** What X's DSA form takes as the notice's details. */
export const X_NOTICE_MAX_LENGTH = 1000;

/** What the site an X post links to was confirmed and reported for. */
export type XPostFinding = "phishing" | "malware";

const FINDING_TEXT: Record<XPostFinding, { label: string; site: string; law: string }> = {
	malware: {
		label: "Malware advertising",
		site: "distributes malware to the visitors the ad sends there",
		law: "Distributing malware is computer sabotage and computer fraud (StGB §202c, §303a, §303b, §263a; EU Directive 2013/40/EU).",
	},
	phishing: {
		label: "Phishing advertising",
		site: "is a phishing page that steals the credentials and payment data visitors enter",
		law: "Stealing account credentials is computer fraud and data espionage (StGB §202a, §263a; EU Directive 2013/40/EU).",
	},
};

/** X Ads pixel IDs the case's captured scripts load (`x-pixel:<id>`, campaign/ad_pixels.ts). */
export function caseXPixelIds(website: Pick<WebsiteSubmissionData, "kitResources">): string[] {
	const ids = (website.kitResources ?? []).flatMap((resource) => resource.adPixels ?? [])
		.filter((pixel) => pixel.startsWith("x-pixel:"))
		.map((pixel) => pixel.slice("x-pixel:".length));
	return [...new Set(ids)].sort();
}

function hostOf(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return url;
	}
}

/**
 * The notice's details in the form's 1000 characters: the post and who
 * posted it, where it sends readers, what the site was confirmed to be, the
 * X Ads pixel that ties the site to the ad account paying for it, the law it
 * breaks and the case holding the evidence. Long URLs give way to their
 * hosts before anything else is cut.
 */
export function xPostNotice(params: { post: XPost; finding: XPostFinding; pageUrl: string; confirmedAt: Date; pixelIds: readonly string[]; caseUrl?: string }): string {
	const { post, finding, pixelIds, caseUrl } = params;
	const text = FINDING_TEXT[finding];
	const build = (shorten: boolean) => {
		const url = (value: string) => (shorten ? hostOf(value) : value);
		const leadsOn = hostOf(params.pageUrl) !== hostOf(post.destinationUrl) || (!shorten && params.pageUrl !== post.destinationUrl);
		return [
			`${text.label}: ${post.ad ? "the promoted post" : "the post"} ${post.url} by @${post.handle} (X account ID ${post.userId}), posted ${post.createdAt.slice(0, 10)},`,
			`${post.displayedDomain ? `shows ${post.displayedDomain} and ` : ""}sends readers to ${url(post.destinationUrl)}${leadsOn ? `, which leads to ${url(params.pageUrl)}` : ""}.`,
			`Our analysis on ${params.confirmedAt.toISOString().slice(0, 10)} confirmed that this site ${text.site}.`,
			...(pixelIds.length ? [`The site loads X Ads pixel ${pixelIds.join(", ")}, which identifies the X Ads account paying for these ads.`] : []),
			text.law,
			"Please remove the ad and stop the advertiser; a long-standing verified account running such ads is usually hijacked.",
			...(caseUrl ? [`Evidence: ${caseUrl}`] : []),
		].join(" ");
	};
	const full = build(false);
	return full.length <= X_NOTICE_MAX_LENGTH ? full : build(true).slice(0, X_NOTICE_MAX_LENGTH);
}

export type XPostReportParams = {
	submissionId: bigint;
	/** The site report of the case the post's notice goes with. */
	sourceReportId: bigint;
	post: XPost;
	finding: XPostFinding;
	/** The confirmed page the post's link leads to. */
	pageUrl: string;
	confirmedAt: Date;
	pixelIds: readonly string[];
};

/**
 * The report of one X post: a `service_account` target, the account that
 * posted it, observed at the post's URL. A post is reported once for good,
 * whichever case it reaches.
 */
export function buildXPostReportRequest(params: XPostReportParams): ValidatedAbuseReportRequest {
	const { post } = params;
	const normalizedTarget = xAccountTarget(post.handle);
	const description = xPostNotice({ ...params, caseUrl: abuseEmailCaseUrl(params.submissionId) });
	const originalRequest = {
		kind: "x_post",
		submissionId: params.submissionId.toString(),
		sourceReportId: params.sourceReportId.toString(),
		finding: params.finding,
		pageUrl: params.pageUrl,
		confirmedAt: params.confirmedAt.toISOString(),
		...(params.pixelIds.length ? { xPixelIds: [...params.pixelIds] } : {}),
		post,
	};
	const evidence = Buffer.from(stableJson(originalRequest), "utf8");
	const idempotencyKey = `x-post:${post.postId}`;
	return {
		originalRequest,
		targets: [{ ordinal: 0, originalInput: normalizedTarget, originalInputs: [normalizedTarget], normalizedTarget, targetType: "service_account", observedUrls: [post.url] }],
		allegationCategory: params.finding,
		description,
		observedUrls: [{ target: normalizedTarget, urls: [post.url] }],
		evidence: [{ filename: X_POST_EVIDENCE_NAME, mimeType: "application/json", buffer: evidence, sha256: sha256Hex(evidence) }],
		idempotencyKey,
		// A post's report is found again by its post alone: a later case or
		// retried job reaches the same post with a new time.
		requestPayloadHash: hashStableJson({ idempotencyKey, target: normalizedTarget }),
	};
}

export type XPostReportOutcome = { post: XPost; report: CreatedAbuseReport } | { post: XPost; skipped: string };

/** What the case says about one of its X posts. */
export function xPostOutcomeText(outcome: XPostReportOutcome): string {
	const { post } = outcome;
	if ("skipped" in outcome) return `X post ${post.url} by @${post.handle} not reported: ${outcome.skipped}.`;
	return outcome.report.created
		? `X post ${post.url} by @${post.handle} is being reported to X with a Digital Services Act notice.`
		: `X post ${post.url} by @${post.handle} was already reported to X.`;
}

export type XPostReportDependencies = {
	createReport?: typeof AbuseRepository.createReport;
	loadSubmission?: typeof SubmissionsEntity.get;
	now?: () => Date;
};

/**
 * Report each X post the case was submitted with, now that the site its link
 * leads to is confirmed and reported (`sourceReportId`). A post whose link
 * leads to another site than the reported one was the reporter's mistake
 * or a rotation, and reports nothing: the notice says where the post sends
 * readers, and that must be the confirmed site's chain.
 */
export async function reportCaseXPosts(
	params: { submissionId: bigint; sourceReportId: bigint; finding: XPostFinding; pageUrl: string; reporter: ReporterMetadata },
	dependencies: XPostReportDependencies = {},
): Promise<XPostReportOutcome[]> {
	const submission = await (dependencies.loadSubmission ?? SubmissionsEntity.get)(params.submissionId);
	if (submission?.data.kind !== "website") return [];
	const { website } = submission.data;
	const posts = website.xPosts ?? [];
	if (!posts.length) return [];
	const pixelIds = caseXPixelIds(website);
	const confirmedAt = (dependencies.now ?? (() => new Date()))();
	const createReport = dependencies.createReport ?? AbuseRepository.createReport;
	const outcomes: XPostReportOutcome[] = [];
	for (const post of posts) {
		if (websiteSite(post.destinationUrl) !== websiteSite(website.url)) {
			outcomes.push({ post, skipped: `the post links to ${post.destinationUrl}, not to the case's site ${website.url}` });
			continue;
		}
		const report = await unlessRetractedSite(createReport({
			request: buildXPostReportRequest({ ...params, post, confirmedAt, pixelIds }),
			reporter: params.reporter,
			submissionId: params.submissionId,
		}));
		outcomes.push(report ? { post, report } : { post, skipped: "the site was retracted as a false positive" });
	}
	return outcomes;
}

/** The finding an X post's notice states, from what the case was reported for; none for what X's form has no ground for. */
export function xPostFindingOf(reportedAs: ReturnType<typeof caseReportedAs>): XPostFinding | undefined {
	if (reportedAs === "malware" || reportedAs === "phishing_and_malware") return "malware";
	return reportedAs === "phishing" ? "phishing" : undefined;
}

/**
 * The case's own site report, else the open report of another case it
 * joined: what an X post added to an already reported case goes with.
 */
async function caseSiteReportId(submissionId: bigint): Promise<bigint | undefined> {
	const own = (await AbuseRepository.listReportsForSubmission(submissionId)).find((report) => !report.idempotencyKey);
	if (own) return own.id;
	return (await AbuseRepository.listJoinedReportLinksForSubmission(submissionId)).find(({ role }) => role === "primary")?.report.id;
}

/**
 * Report the X posts of a case that was reported before they reached it (a
 * reporter submits the ad of a site already reported): with what the case
 * already found and the page its verdict rests on.
 */
export async function reportReportedCaseXPosts(submissionId: bigint, reporter: ReporterMetadata, dependencies: XPostReportDependencies = {}): Promise<XPostReportOutcome[]> {
	const submission = await (dependencies.loadSubmission ?? SubmissionsEntity.get)(submissionId);
	if (submission?.data.kind !== "website" || submission.status !== "reported") return [];
	const finding = xPostFindingOf(submission.reportedAs ?? caseReportedAs(submission.data));
	const sourceReportId = finding ? await caseSiteReportId(submissionId) : undefined;
	if (!finding || sourceReportId === undefined) return [];
	return reportCaseXPosts({ submissionId, sourceReportId, finding, pageUrl: submission.data.website.archiveUrl ?? submission.data.website.url, reporter }, dependencies);
}
