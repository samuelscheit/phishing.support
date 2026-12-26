import { and, asc, eq, inArray, ne } from "drizzle-orm";

import { type DbExecutor, getDb } from "../../db";
import { generateId } from "../../db/ids";
import { SubmissionsEntity, submissionReportedAs } from "../../db/entities/submissions";
import { submissions, type Submission } from "../../db/schema";
import { correctedSitesIn } from "../../submissions/site_corrections";
import { type BrandAffiliationCheck, checkBrandAffiliation } from "../../website/analysis/brand_affiliation";
import { capturedPageScreenshots } from "../../website/analysis/evidence";
import { joinedCollection, reportOutcome, type JoinedWebsiteReport } from "../../website/analysis/filing";
import type { OwnershipEvidence } from "../../website/analysis/ownership_decision";
import { websiteSite, websiteSiteName } from "../../website/info/site";
import { collectSiblingsOf } from "../../website/visit_queue/collect";
import { brandOwnSiteReason, type WebsiteSiteClassification } from "../../website/types";
import { insertQueuedJob } from "../persistence/jobs";
import { unlessRetractedSite } from "../persistence/retraction";
import type { Job } from "../schema";
import { reportConfirmedWebsiteAbuse } from "../submission_reports";
import { parseJobBigInt } from "../worker/shared";
import { OperatorActionError } from "./operator_error";
import { ownershipReviews, type OwnershipReview } from "./ownership_schema";

const OWNERSHIP_PENDING = "We could not verify ownership of the sign-in page. We will check again before deciding whether to report it.";
const RECHECK_DELAYS_MS = [2 * 60_000, 10 * 60_000];
const NEEDS_REVIEW = "We could not establish who owns this sign-in page. An operator will review the captured evidence before any report is filed.";

function queueCheck(tx: DbExecutor, review: Pick<OwnershipReview, "id" | "submissionId" | "attempts">, at: Date): void {
	insertQueuedJob(tx, {
		jobType: "check_brand_ownership",
		dedupeKey: `check-ownership:${review.id}:${review.attempts}`,
		serialKey: `ownership:${review.submissionId}`,
		nextAttemptAt: at,
		payload: { reviewId: review.id.toString(), submissionId: review.submissionId.toString(), attempts: review.attempts },
	});
}

/** Save the disputed claims with the checks that can resolve them. No provider route exists yet. */
export async function holdOwnership(submissionId: bigint, evidence: OwnershipEvidence[], onlyHeld: boolean): Promise<void> {
	const db = await getDb();
	db.transaction((tx) => {
		const heldAt = new Date();
		for (const item of evidence) {
			const review = tx.insert(ownershipReviews).values({
				id: generateId(), submissionId, site: websiteSite(item.urls[0]!), status: "checking",
				evidence: item, attempts: 0, reason: OWNERSHIP_PENDING, heldAt, updatedAt: heldAt,
			}).onConflictDoNothing().returning().get();
			if (review) queueCheck(tx, review, new Date(heldAt.getTime() + RECHECK_DELAYS_MS[0]!));
		}
		if (onlyHeld) tx.update(submissions).set({ status: "review", reportedAs: null, info: OWNERSHIP_PENDING, updatedAt: heldAt }).where(eq(submissions.id, submissionId)).run();
	}, { behavior: "immediate" });
}

export type OwnershipReviewView = {
	id: string;
	caseHref: string;
	url: string;
	brand: string;
	officialUrl: string;
	evidenceQuote: string;
	reason: string;
	heldAt: string;
	attempts: number;
};

/** Automatic checks stay out of the operator's inbox until they are exhausted. */
export async function listOwnershipReviews(): Promise<OwnershipReviewView[]> {
	const db = await getDb();
	const rows = db.select({ review: ownershipReviews }).from(ownershipReviews)
		.innerJoin(submissions, eq(ownershipReviews.submissionId, submissions.id))
		.where(and(eq(ownershipReviews.status, "operator"), ne(submissions.status, "retracted")))
		.orderBy(asc(ownershipReviews.heldAt), asc(ownershipReviews.id)).all();
	return rows.map(({ review }) => {
		const { assessment, urls } = review.evidence;
		return {
			id: review.id.toString(), caseHref: `/submissions/${review.submissionId}`, url: urls[0]!,
			brand: assessment.impersonatedBrand.name, officialUrl: assessment.impersonatedBrand.officialUrl,
			evidenceQuote: assessment.evidenceQuote, reason: review.reason, heldAt: review.heldAt.toISOString(), attempts: review.attempts,
		};
	});
}

/** Settle only this site's held hops. Other sites in the case can have verdicts of their own. */
function recordDecision(tx: DbExecutor, review: OwnershipReview, classification: WebsiteSiteClassification, info: string, joined?: JoinedWebsiteReport): void {
	const submission = tx.select().from(submissions).where(eq(submissions.id, review.submissionId)).get();
	if (!submission || submission.data.kind !== "website" || submission.status === "retracted") return;
	const { data } = submission;
	for (const route of data.website.routes ?? []) {
		if (!route.siteAssessments) continue;
		route.siteAssessments = route.siteAssessments.map((assessment) => {
			const { hopIndex, judgedHopIndex } = assessment;
			if (!assessment.ownershipCheck || assessment.finding !== "insufficient_evidence") return assessment;
			const url = route.hops.find((hop) => hop.index === hopIndex)?.url;
			return websiteSiteName(url) === review.site ? { ...classification, hopIndex, judgedHopIndex } : assessment;
		});
	}
	const pending = tx.select({ id: ownershipReviews.id }).from(ownershipReviews).where(and(
		eq(ownershipReviews.submissionId, review.submissionId), inArray(ownershipReviews.status, ["checking", "operator", "approved"]),
	)).get();
	let status: Submission["status"] = submission.status;
	if (classification.finding === "phishing") {
		if (joined && status !== "reported") {
			data.website.collected = joinedCollection(joined);
			status = "collected";
		} else {
			delete data.website.collected;
			status = "reported";
		}
	} else if (status === "review" && !pending) status = "invalid";
	const reportedAs = correctedSitesIn(tx, {
		...submission, status, data, reportedAs: submissionReportedAs(data, status),
	}).reportedAs;
	tx.update(submissions).set({
		status, data, reportedAs, updatedAt: new Date(),
		...(status !== "review" ? { info: submission.status === "review" ? info : [submission.info, info].filter(Boolean).join("\n") } : {}),
	}).where(eq(submissions.id, review.submissionId)).run();
}

/** The decision and its work commit together. A stale tab cannot replace it. */
export async function decideOwnership(id: bigint, decision: "report" | "dismiss", reason: string): Promise<void> {
	const db = await getDb();
	db.transaction((tx) => {
		const updatedAt = new Date();
		const review = tx.update(ownershipReviews).set({ status: decision === "report" ? "approved" : "dismissed", reason, updatedAt })
			.where(and(eq(ownershipReviews.id, id), eq(ownershipReviews.status, "operator"))).returning().get();
		if (!review) throw new OperatorActionError("This sign-in is no longer waiting for a decision.");
		const submission = tx.select({ status: submissions.status }).from(submissions).where(eq(submissions.id, review.submissionId)).get();
		if (!submission || !["review", "reported", "collected"].includes(submission.status)) throw new OperatorActionError("This case is no longer available for review.");
		if (decision === "dismiss") {
			recordDecision(tx, review, { finding: "insufficient_evidence" }, "An operator found insufficient evidence to report this sign-in page.");
		} else {
			queueCheck(tx, review, updatedAt);
			tx.update(submissions).set({ info: "An operator approved this report. It is waiting to be prepared.", updatedAt })
				.where(and(eq(submissions.id, review.submissionId), eq(submissions.status, "review"))).run();
		}
	}, { behavior: "immediate" });
}

/** Restore the approved finding from its recorded page, without asking the model for another decision. */
async function fileApproved(review: OwnershipReview, signal?: AbortSignal): Promise<void> {
	const { submissionId, evidence } = review;
	const submission = await SubmissionsEntity.get(submissionId);
	if (!submission || !["review", "reported", "collected"].includes(submission.status)) return;
	const screenshots = await capturedPageScreenshots(submissionId, evidence);
	signal?.throwIfAborted();
	const created = await unlessRetractedSite(reportConfirmedWebsiteAbuse({
		submissionId, screenshots, urls: evidence.urls, userAgent: evidence.userAgent, analysisText: evidence.analysisText,
		finding: { finding: "phishing", phishingBasis: evidence.assessment.phishingBasis },
		legalBrandUrl: evidence.assessment.impersonatedBrand.officialUrl,
		reporter: {
			reporterCountry: submission.reporterCountry ?? undefined, reporterIp: submission.reporterIp ?? undefined,
			reporterHeaders: submission.reporterHeaders ?? undefined,
		},
	}));
	const db = await getDb();
	db.transaction((tx) => {
		const changed = tx.update(ownershipReviews).set({ status: created ? "reported" : "dismissed", updatedAt: new Date() })
			.where(and(eq(ownershipReviews.id, review.id), eq(ownershipReviews.status, "approved"))).returning().get();
		if (!changed) return;
		if (created) {
			const pageUrl = evidence.urls[0]!;
			const joined = created.joined && { ...created.joined, reportId: created.reportId, pageUrl };
			const { ownershipCheck: _, ...assessment } = evidence.assessment;
			recordDecision(tx, changed, assessment, reportOutcome(assessment, pageUrl, evidence.urls, created), joined);
		} else recordDecision(tx, changed, { finding: "insufficient_evidence" }, "This report was blocked by an earlier correction.");
	}, { behavior: "immediate" });
	if (created && !created.joined) await collectSiblingsOf(submissionId);
}

/** A delayed job checks only the brand's ownership. No second visit or model run is needed. */
export async function checkBrandOwnership(job: Pick<Job, "payload">, dependencies: { check?: BrandAffiliationCheck; signal?: AbortSignal } = {}): Promise<void> {
	const { signal, check = checkBrandAffiliation } = dependencies;
	signal?.throwIfAborted();
	const id = parseJobBigInt(job.payload?.reviewId, "payload.reviewId");
	const db = await getDb();
	const review = db.select().from(ownershipReviews).where(eq(ownershipReviews.id, id)).get();
	if (!review || job.payload?.attempts !== review.attempts || job.payload?.submissionId !== review.submissionId.toString()) return;
	if (review.status === "approved") return fileApproved(review, signal);
	if (review.status !== "checking") return;
	const { assessment, urls } = review.evidence;
	const host = new URL(urls[0]!).hostname;
	const brand = assessment.impersonatedBrand;
	const result = await check(host, brand, { signal }).catch(() => "unavailable" as const);
	signal?.throwIfAborted();
	db.transaction((tx) => {
		const attempts = review.attempts + 1;
		const updatedAt = new Date();
		const delay = result === "unavailable" ? RECHECK_DELAYS_MS[attempts] : undefined;
		const confirmed = result && result !== "unavailable" ? { ...result, brand: brand.name, officialUrl: brand.officialUrl } : undefined;
		const status = confirmed ? "cleared" : delay !== undefined ? "checking" : "operator";
		const reason = confirmed ? `${brandOwnSiteReason(confirmed, host)}. No report was filed for this site.`
			: delay !== undefined ? OWNERSHIP_PENDING : NEEDS_REVIEW;
		const changed = tx.update(ownershipReviews).set({ status, attempts, updatedAt, reason })
			.where(and(eq(ownershipReviews.id, id), eq(ownershipReviews.status, "checking"), eq(ownershipReviews.attempts, review.attempts)))
			.returning().get();
		if (!changed) return;
		if (delay !== undefined) queueCheck(tx, changed, new Date(updatedAt.getTime() + delay));
		else if (confirmed) recordDecision(tx, changed, { finding: "benign", brandOwnSite: confirmed }, reason);
		else tx.update(submissions).set({ info: reason, updatedAt }).where(and(eq(submissions.id, review.submissionId), eq(submissions.status, "review"))).run();
	}, { behavior: "immediate" });
}
