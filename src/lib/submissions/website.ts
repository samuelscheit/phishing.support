import { and, desc, eq } from "drizzle-orm";
import { coversReceiptUrl, REPORTER_MHTML_NAME } from "@/lib/submissions/receipt_link";
import { getDb, type DbExecutor } from "@/lib/db";
import { writeBlob } from "@/lib/db/blobs";
import { insertQueuedJob, replaceQueuedJobIn } from "@/lib/abuse/persistence/jobs";
import { ArtifactsEntity } from "@/lib/db/entities/artifacts";
import { SubmissionsEntity, type CreateSubmission } from "@/lib/db/entities/submissions";
import { generateId, parseId } from "@/lib/db/ids";
import { isOwnServiceUrl } from "@/lib/network/service_identity";
import { hashStableJson, sha256Hex } from "@/lib/util/hash";
import type { AnalyzeWebsiteOptions } from "@/lib/website/analysis/ai";
import type { ReporterMetadata } from "@/lib/http/reporter_headers";
import { isSameWebsite, websiteSite } from "@/lib/website/info/site";
import { artifacts, submissions, websiteReceipts, type SubmissionStatus, type WebsiteSubmissionData } from "@/lib/db/schema";
import { fairKeyOfCase, isVisitPending, reserveQueuedVisit, websiteVisitJob } from "@/lib/website/visit_queue/queue";
import { caseSiteGroup } from "@/lib/website/visit_queue/site_group";
import { applySiblingDecisionIn, decideSiblingVisit, isWebsiteCase, releaseCollectionIn } from "@/lib/website/visit_queue/collect";
import { claimRetry, getRetryableSubmission, MANUAL_RETRY_COOLDOWN_MS, SubmissionRetryError } from "./retry";
import type { ReporterInstructions } from "./instructions";
import { fetchXPost, xPostIdOf, XPostUnavailableError, type XPost } from "@/lib/x_ads/post";
import { reportReportedCaseXPosts } from "@/lib/x_ads/reporting";
import { redirectorRotation, type RedirectorWatchDependencies } from "@/lib/abuse/origin/redirector_watch";

export { SubmissionRetryError } from "./retry";

/** A user-visible website submission input failure that routes can return as a 4xx response. */
export class WebsiteSubmissionInputError extends Error {
	constructor(
		message: string,
		public readonly status: 400 | 404 | 409 | 413 = 400,
	) {
		super(message);
		this.name = "WebsiteSubmissionInputError";
	}
}

export type WebsiteSubmissionOptions = ReporterMetadata
	& Pick<AnalyzeWebsiteOptions, "url" | "instructions" | "mhtmlSnapshot">
	& {
		source?: string;
		/** The sending worker must still own its lease when the site and receipt commit. */
		assertCurrent?: (tx: DbExecutor) => void;
		/** The share its visit counts against: the case's that caused it (a kit, origin or redirector sibling's parent). */
		fairKey?: string;
		/**
		 * Opens a separate case for another visit of a site that already has
		 * one, named by this key (a redirector watch's daily check). Without it
		 * a site has one case.
		 */
		visit?: string;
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

export type WebsiteReceipt = typeof websiteReceipts.$inferSelect;

/** The receipt belongs to one case, even if a separate visit supplies its evidence. */
export async function getWebsiteReceipt(caseId: string, receiptId: string): Promise<WebsiteReceipt | undefined> {
	const id = parseId(caseId);
	if (id === undefined) return;
	return (await getDb()).select().from(websiteReceipts)
		.where(and(eq(websiteReceipts.id, receiptId), eq(websiteReceipts.submissionId, id))).get();
}

/** Return an earlier handoff before doing another lookup, including after a worker restart. */
function receiptCase(db: DbExecutor, receiptId: string): WebsiteSubmission | undefined {
	const existing = db.select().from(websiteReceipts).where(eq(websiteReceipts.id, receiptId)).get();
	if (!existing) return;
	const target = existing.visitSubmissionId ?? existing.submissionId;
	const visit = db.select({ status: submissions.status }).from(submissions).where(eq(submissions.id, target)).get();
	if (visit) return { id: existing.submissionId, status: visit.status };
}

/** Website form and email handoff get a separate receipt for each requested link. */
export async function createWebsiteReceipt(options: WebsiteSubmissionOptions & { recheck?: boolean }, dependencies: WebsiteSubmissionDependencies = {}) {
	const receiptId = options.source?.startsWith("email:") ? hashStableJson([options.source, options.url.trim()]) : crypto.randomUUID();
	const submission = await openWebsiteCase(options, dependencies, receiptId);
	return { ...submission, receiptId };
}

/** Internal discoveries share the site and visit queue without issuing a public receipt. */
export async function createWebsiteSubmission(options: WebsiteSubmissionOptions, dependencies: WebsiteSubmissionDependencies = {}): Promise<WebsiteSubmission> {
	return openWebsiteCase(options, dependencies);
}

/** A known redirector leading to a new site gets a case per destination. */
async function visitName(url: string, dependencies: WebsiteSubmissionDependencies): Promise<string | undefined> {
	const id = await SubmissionsEntity.findIdByDedupeKey(websiteSubmissionDedupeKey(url));
	if (!id) return;
	const existing = await SubmissionsEntity.get(id);
	if (!existing) return;
	const rotated = await redirectorRotation(existing, url, dependencies).catch((error: unknown) => {
		console.error(`Failed to check where redirector ${url} leads now:`, error);
		return undefined;
	});
	return rotated ? rotationVisit(rotated) : undefined;
}

type WebsiteCandidate = CreateSubmission & { id: bigint; data: { kind: "website"; website: WebsiteSubmissionData } };

/**
 * A path check has its own capture and verdict, never overwriting the first
 * visit. It enters the ordinary site-group report resolver after confirmation.
 * The immediate transaction serializes simultaneous requests for this link.
 */
function requestedVisit(
	tx: DbExecutor, caseId: bigint, candidate: WebsiteCandidate, recheck: boolean, snapshot?: ReturnType<typeof writeBlob>,
): bigint {
	const { url } = candidate.data.website;
	const site = tx.select({ data: submissions.data, status: submissions.status }).from(submissions).where(eq(submissions.id, caseId)).get()!;
	if (site.data.kind !== "website" || site.status === "retracted" || site.status === "review") {
		if (snapshot || recheck) throw new WebsiteSubmissionInputError("A separate visit is unavailable while this case is withdrawn or under review.", 409);
		return caseId;
	}
	const sameLink = site.data.website.url === url;
	const uploaded = sameLink && (snapshot || recheck) && tx.select({ hash: artifacts.sha256 }).from(artifacts)
		.where(and(eq(artifacts.submissionId, caseId), eq(artifacts.name, REPORTER_MHTML_NAME))).get();
	if (snapshot) {
		if (uploaded && uploaded.hash === snapshot.sha256) return caseId;
		const key = `snapshot-${caseId}-${sha256Hex(url)}-${snapshot.sha256}`;
		return SubmissionsEntity.createIn(tx, { ...candidate, dedupeKey: websiteSubmissionDedupeKey(url, key) });
	}
	if (sameLink && isVisitPending(site.status) && !uploaded) {
		if (recheck && site.status === "queued") reserveQueuedVisit(tx, caseId);
		return caseId;
	}
	const source = `url-check:${caseId}:${sha256Hex(url)}`;
	const last = tx.select({ id: submissions.id, status: submissions.status, createdAt: submissions.createdAt })
		.from(submissions).where(eq(submissions.source, source)).orderBy(desc(submissions.id)).get();
	if (!recheck) return last?.id ?? caseId;
	if (last && (isVisitPending(last.status) || last.status === "retracted" || last.status === "review"
		|| Date.now() - last.createdAt.getTime() < MANUAL_RETRY_COOLDOWN_MS)) return last.id;
	return SubmissionsEntity.createIn(tx, { ...candidate, source, dedupeKey: websiteSubmissionDedupeKey(url, `check-${candidate.id}`) });
}

function queueInitialVisit(tx: DbExecutor, candidate: WebsiteCandidate, revisit: boolean, fairKey?: string) {
	const { id, source = null, siteGroup = null, reporterIp = null } = candidate;
	insertQueuedJob(tx, websiteVisitJob({
		submission: { id, reporterIp, source, siteGroup }, trigger: "initial", fairKey, revisit,
	}));
}

/** Check only a link still missing from the site case. Repeating this action returns the original visit. */
export async function checkReceiptLink(caseId: string, receiptId: string, reporter: ReporterMetadata) {
	const db = await getDb();
	const parentId = parseId(caseId);
	const missing = () => new WebsiteSubmissionInputError("This case has no such receipt.", 404);
	if (parentId === undefined) throw missing();
	return db.transaction((tx) => {
		const receipt = tx.select().from(websiteReceipts)
			.where(and(eq(websiteReceipts.id, receiptId), eq(websiteReceipts.submissionId, parentId))).get();
		if (!receipt) throw missing();
		const parent = tx.select().from(submissions).where(eq(submissions.id, parentId)).get();
		if (!isWebsiteCase(parent)) throw missing();
		if (parent.status === "retracted" || parent.status === "review") {
			throw new WebsiteSubmissionInputError("A separate visit is unavailable while this case is withdrawn or under review.", 409);
		}
		if (!receipt.visitSubmissionId) {
			const url = websiteSubmissionUrl(receipt.resolvedUrl ?? receipt.requestedUrl);
			if (!isSameWebsite(parent.data.website.url, url)) throw missing();
			if (coversReceiptUrl(parent.data.website, url)) return { id: parent.id, status: parent.status, receiptId };
			const candidate: WebsiteCandidate = {
				id: generateId(), kind: "website", status: "queued", source: receipt.requestedUrl,
				data: { kind: "website", website: { url, ...(receipt.instructions ? { instructions: receipt.instructions } : {}) } },
				siteGroup: caseSiteGroup(url), dedupeKey: parent.dedupeKey, ...reporter,
			};
			const target = requestedVisit(tx, parent.id, candidate, true);
			if (target === candidate.id) queueInitialVisit(tx, candidate, true);
			if (target !== parent.id) tx.update(websiteReceipts).set({ visitSubmissionId: target }).where(eq(websiteReceipts.id, receiptId)).run();
		}
		return { ...receiptCase(tx, receiptId)!, receiptId };
	}, { behavior: "immediate" });
}

/**
 * Resolve the site and write any uploaded bytes before the short transaction.
 * A new visit and its durable input become visible together. A site group that
 * already has a report can be collected immediately without queuing a browser.
 */
async function openWebsiteCase(options: WebsiteSubmissionOptions & { recheck?: boolean }, dependencies: WebsiteSubmissionDependencies, receiptId?: string): Promise<WebsiteSubmission> {
	const db = await getDb();
	const previous = receiptId && receiptCase(db, receiptId);
	if (previous) return previous;
	const id = generateId();
	const xPost = await submittedXPost(options.url, dependencies);
	const url = websiteSubmissionUrl(xPost?.destinationUrl ?? options.url);
	const { source, visit, recheck, fairKey, mhtmlSnapshot, instructions, reporterIp, reporterCountry, reporterHeaders } = options;
	const caseSource = source?.trim() || options.url.trim();
	const siteGroup = caseSiteGroup(url) ?? null;
	const snapshot = mhtmlSnapshot?.byteLength ? writeBlob(mhtmlSnapshot) : undefined;
	const name = visit ?? (snapshot || recheck ? undefined : await visitName(url, dependencies));
	const dedupeKey = websiteSubmissionDedupeKey(url, name);
	const data = { kind: "website" as const, website: { url, ...(instructions ? { instructions } : {}), ...(xPost ? { xPosts: [xPost] } : {}) } };
	const decision = snapshot || recheck ? { kind: "visit" as const } : await decideSiblingVisit({ id, data, dedupeKey, siteGroup });

	const result = db.transaction((tx) => {
		options.assertCurrent?.(tx);
		const repeated = receiptId && receiptCase(tx, receiptId);
		if (repeated) return repeated;
		const candidate = {
			kind: "website", data, dedupeKey, status: "queued", source: caseSource,
			reporterIp, reporterCountry, reporterHeaders, siteGroup, id,
		} satisfies CreateSubmission;
		const caseId = SubmissionsEntity.createIn(tx, candidate);
		const visitId = receiptId && caseId !== id
			? requestedVisit(tx, caseId, candidate, recheck ?? false, snapshot)
			: caseId;
		if (visitId === id) {
			if (snapshot) ArtifactsEntity.registerBlob(tx, {
				submissionId: id, kind: "mhtml", name: REPORTER_MHTML_NAME, mimeType: "multipart/related", ...snapshot,
			});
			if (caseId !== id || !applySiblingDecisionIn(tx, candidate, decision)) {
				queueInitialVisit(tx, candidate, !!snapshot || !!recheck, fairKey);
			}
		}
		if (receiptId) tx.insert(websiteReceipts).values({
			id: receiptId, submissionId: caseId, visitSubmissionId: visitId === caseId ? null : visitId,
			requestedUrl: options.url.trim(), resolvedUrl: options.url.trim() === url ? null : url, instructions, createdAt: new Date(),
		}).run();
		const { status } = tx.select({ status: submissions.status }).from(submissions).where(eq(submissions.id, visitId)).get()!;
		return { id: caseId, status };
	}, { behavior: "immediate" });

	if (result.id !== id && xPost) await addXPostToCase(result.id, xPost, { reporterIp, reporterCountry, reporterHeaders }, dependencies);
	return result;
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

	const fairKey = await fairKeyOfCase(submission);
	await claimRetry(submission, "manual", {
		to: "queued",
		onClaim: (tx) => {
			const website = isWebsiteCase(submission) && websiteData.collected ? releaseCollectionIn(tx, submission) : websiteData;
			const instructionsEdited = "instructions" in replacement;
			if (instructionsEdited || website !== websiteData) {
				const instructions = instructionsEdited ? replacement.instructions : website.instructions;
				SubmissionsEntity.updateIn(tx, submissionId, { data: { kind: "website", website: { ...website, instructions } } });
			}
			replaceQueuedJobIn(tx, websiteVisitJob({
				submission, trigger: "manual", fromStatus: submission.status, freshVisit: instructionsEdited, fairKey,
			}));
		},
	});
}
