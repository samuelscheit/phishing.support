import { ArtifactsEntity } from "@/lib/db/entities/artifacts";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { generateId } from "@/lib/db/ids";
import { isOwnServiceUrl } from "@/lib/network/service_identity";
import type { AnalyzeWebsiteOptions } from "@/lib/website/analysis/ai";
import type { ReporterMetadata } from "@/lib/http/reporter_headers";
import { websiteSite } from "@/lib/website/info/site";
import type { SubmissionStatus } from "@/lib/db/schema";
import { enqueueWebsiteVisit, REPORTER_MHTML_NAME } from "@/lib/website/visit_queue/queue";
import { caseSiteGroup } from "@/lib/website/visit_queue/site_group";
import { applySiblingDecision, decideSiblingVisit, isWebsiteCase, releaseCollection } from "@/lib/website/visit_queue/collect";
import { claimRetry, getRetryableSubmission, SubmissionRetryError } from "./retry";
import type { ReporterInstructions } from "./instructions";
import { fetchXPost, xPostIdOf, XPostUnavailableError, type XPost } from "@/lib/x_ads/post";
import { reportReportedCaseXPosts } from "@/lib/x_ads/reporting";
import { redirectorRotation, type RedirectorWatchDependencies } from "@/lib/abuse/origin/redirector_watch";

export { SubmissionRetryError } from "./retry";

/** A user-visible website submission input failure that routes can return as a 4xx response. */
export class WebsiteSubmissionInputError extends Error {
	constructor(
		message: string,
		public readonly status: 400 = 400,
	) {
		super(message);
		this.name = "WebsiteSubmissionInputError";
	}
}

export type WebsiteSubmissionOptions = ReporterMetadata
	& Pick<AnalyzeWebsiteOptions, "url" | "instructions" | "mhtmlSnapshot">
	& {
		source?: string;
		/** The share its visit counts against: the case's that caused it (a kit, origin or redirector sibling's parent). */
		fairKey?: string;
		/**
		 * Opens a separate case for another visit of a site that already has
		 * one, named by this key (a redirector watch's daily check). Without it
		 * a site has one case.
		 */
		visit?: string;
		/**
		 * Opens a fresh case even when the site already has one, analyzed and
		 * reported on its own (a reporter re-reporting a site by hand).
		 */
		rereport?: boolean;
	};

/**
 * The address of the site a submitted URL points at. Kits that swap their page
 * in from a script leave a `blob:` URL in the address bar, which a reporter may
 * copy; it exists only inside that one browser tab, and its origin is the site
 * that served it.
 */
export function websiteSubmissionUrl(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		throw new WebsiteSubmissionInputError("Enter a valid http(s) website URL.");
	}
	let resolved: string;
	if (parsed.protocol === "blob:") {
		let inner: URL;
		try {
			inner = new URL(parsed.pathname);
		} catch {
			throw new WebsiteSubmissionInputError("Enter a valid http(s) website URL.");
		}
		if (inner.protocol !== "http:" && inner.protocol !== "https:") {
			throw new WebsiteSubmissionInputError("Enter a valid http(s) website URL.");
		}
		resolved = inner.origin + "/";
	} else if (parsed.protocol === "http:" || parsed.protocol === "https:") {
		resolved = parsed.toString();
	} else {
		throw new WebsiteSubmissionInputError("Enter a valid http(s) website URL.");
	}
	if (isOwnServiceUrl(resolved)) {
		throw new WebsiteSubmissionInputError("Phishing Support's own domain cannot be submitted for analysis.");
	}
	return resolved;
}

/**
 * One case per site; tenants of a shared host such as sites.google.com are
 * separate sites. A named visit of the site is a case of its own:
 * `website-<site>#<visit>`.
 */
export function websiteSubmissionDedupeKey(url: string, visit?: string): string {
	return `website-${websiteSite(url)}${visit ? `#${visit}` : ""}`;
}

/** The visit of a redirector's site that found it leading to `site`: one case per site it rotates to. */
export const rotationVisit = (site: string) => `rotation-${site}`;

export type WebsiteSubmissionDependencies = Pick<RedirectorWatchDependencies, "checkRedirector"> & {
	fetchXPost?: (postId: string) => Promise<XPost>;
	reportXPosts?: typeof reportReportedCaseXPosts;
};

/**
 * The X post a submitted URL names, read from X: the case visits where its
 * link sends readers and keeps the post, which is reported to X once the
 * site is. A post X no longer shows, or one without a link, opens no case.
 */
async function submittedXPost(url: string, dependencies: WebsiteSubmissionDependencies): Promise<XPost | undefined> {
	const postId = xPostIdOf(url);
	if (!postId) return undefined;
	try {
		return await (dependencies.fetchXPost ?? fetchXPost)(postId);
	} catch (error) {
		if (error instanceof XPostUnavailableError) throw new WebsiteSubmissionInputError(error.message);
		throw error;
	}
}

/**
 * A post of a site that already has a case joins that case; a case already
 * reported reports the post at once, the others when their report is filed.
 */
async function addXPostToCase(submissionId: bigint, post: XPost, reporter: ReporterMetadata, dependencies: WebsiteSubmissionDependencies): Promise<void> {
	await SubmissionsEntity.addWebsiteXPost(submissionId, post);
	try {
		await (dependencies.reportXPosts ?? reportReportedCaseXPosts)(submissionId, reporter);
	} catch (error) {
		console.error(`Failed to report X post ${post.url} of case ${submissionId.toString()}:`, error);
	}
}

/** A website case as `createWebsiteSubmission` left it: new and queued, or the site's existing case. */
export type WebsiteSubmission = { id: bigint; status: SubmissionStatus };

/**
 * Open a website case and queue its visit, or return the site's existing
 * case. The visit runs when the visit queue gets to it (website/visit_queue),
 * never at once: a reporter's flood of URLs waits its share instead of
 * starting a browser per URL. A redirector whose finished case went elsewhere
 * and that now leads to a new site opens that site's rotation case instead.
 */
export async function createWebsiteSubmission(options: WebsiteSubmissionOptions, dependencies: WebsiteSubmissionDependencies = {}): Promise<WebsiteSubmission> {
	const id = generateId();
	const xPost = await submittedXPost(options.url, dependencies);
	const url = websiteSubmissionUrl(xPost?.destinationUrl ?? options.url);
	const { source, visit, rereport, fairKey, mhtmlSnapshot, instructions, reporterIp, reporterCountry, reporterHeaders } = options;
	const caseSource = source?.trim() || options.url.trim();
	const siteGroup = caseSiteGroup(url) ?? null;

	const open = (caseVisit: string | undefined) => SubmissionsEntity.create({
		kind: "website",
		data: { kind: "website", website: { url, ...(instructions ? { instructions } : {}), ...(xPost ? { xPosts: [xPost] } : {}) } },
		dedupeKey: websiteSubmissionDedupeKey(url, caseVisit),
		status: "queued",
		source: caseSource,
		reporterIp,
		reporterCountry,
		reporterHeaders,
		siteGroup,
		id,
	});
	let existingId = await open(rereport ? `rereport-${id.toString()}` : visit);
	if (existingId !== id && !rereport && !visit) {
		const existing = await SubmissionsEntity.get(existingId);
		const rotated = existing ? await redirectorRotation(existing, url, dependencies).catch((error: unknown) => {
			console.error(`Failed to check where redirector ${url} leads now:`, error);
			return undefined;
		}) : undefined;
		if (rotated) existingId = await open(rotationVisit(rotated));
	}
	if (existingId !== id) {
		if (xPost) await addXPostToCase(existingId, xPost, { reporterIp, reporterCountry, reporterHeaders }, dependencies);
		const existing = await SubmissionsEntity.get(existingId);
		return { id: existingId, status: existing?.status ?? "queued" };
	}

	if (mhtmlSnapshot?.byteLength) {
		await ArtifactsEntity.saveBuffer({ submissionId: id, kind: "mhtml", name: REPORTER_MHTML_NAME, mimeType: "multipart/related", buffer: mhtmlSnapshot });
	}
	// A host of a domain already reported is collected into that report, never queued.
	const created = await SubmissionsEntity.get(id);
	if (isWebsiteCase(created) && await applySiblingDecision(created, await decideSiblingVisit(created))) {
		return { id, status: (await SubmissionsEntity.get(id))?.status ?? "collected" };
	}
	await enqueueWebsiteVisit({ submission: { id, reporterIp: reporterIp ?? null, source: caseSource, siteGroup }, trigger: "initial", fairKey });
	return { id, status: "queued" };
}

/**
 * Retry a failed or unreported website case by hand, or visit a collected
 * host after all: claimed at once (the cooldown and the race are decided
 * here), visited when the queue gets to it, whatever its site group says.
 */
export async function retryWebsiteAnalysis(
	submissionId: bigint,
	replacement: {
		/**
		 * The reporter's instructions this retry replaces the stored ones with,
		 * `undefined` to clear them; without the key the stored ones are kept.
		 */
		instructions?: ReporterInstructions;
	} = {},
): Promise<void> {
	const { submission } = await getRetryableSubmission(submissionId, "website");
	const websiteData = submission.data.kind === "website" ? submission.data.website : undefined;
	if (!websiteData?.url) throw new SubmissionRetryError("The original website URL is unavailable.");
	if (isOwnServiceUrl(websiteData.url)) throw new SubmissionRetryError("Phishing Support's own domain cannot be analyzed.");

	await claimRetry(submission, "manual", { to: "queued" });
	// A collected host leaves its group's report: what its own visit finds is reported on its own.
	const website = isWebsiteCase(submission) && websiteData.collected ? await releaseCollection(submission) : websiteData;
	const instructionsEdited = "instructions" in replacement;
	if (instructionsEdited || website !== websiteData) {
		const instructions = instructionsEdited ? replacement.instructions : website.instructions;
		await SubmissionsEntity.update(submissionId, { data: { kind: "website", website: { ...website, instructions } } });
	}
	await enqueueWebsiteVisit({ submission, trigger: "manual", fromStatus: submission.status, ...(instructionsEdited ? { freshVisit: true } : {}) });
}
