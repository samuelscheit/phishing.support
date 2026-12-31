import { REPORTER_MHTML_NAME } from "@/lib/submissions/receipt_link";
import type { checkRedirector } from "@/lib/abuse/origin/redirector_watch";
import { activeJobByDedupeKey } from "@/lib/abuse/persistence/jobs";
import type { Job } from "@/lib/abuse/schema";
import { getDb } from "@/lib/db";
import { ArtifactsEntity } from "@/lib/db/entities/artifacts";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { SubmissionRetriesEntity } from "@/lib/db/entities/submission_retries";
import type { Submission, SubmissionStatus, WebsiteSubmissionData } from "@/lib/db/schema";
import { WAITING_FOR_AI_RATE_LIMIT_INFO } from "@/lib/openai/rate_limit";
import { claimRetry, getRetryableSubmission, SubmissionRetryError } from "@/lib/submissions/retry";
import { analyzeWebsite, type AnalyzeWebsiteOptions } from "../analysis/ai";
import { failWebsiteAnalysis } from "../analysis/failure";
import { analyzedPage, latestArtifactNamed, navigationToPage, websiteCaptureFileNames } from "../visit/capture_files";
import { isNetworkDocument } from "../visit/tab_recording";
import { applySiblingDecision, collectRedirectorIntoReport, decideRedirectorCollection, decideSiblingVisit, isWebsiteCase, type WebsiteCase } from "./collect";
import { enqueueWebsiteVisit, requiresOwnVisit, visitJobKey, type VisitTrigger, type WebsiteVisitPayload } from "./queue";

function readPayload(payload: Job["payload"]): { submissionId: bigint; trigger: VisitTrigger; fromStatus?: SubmissionStatus; revisit: boolean; freshVisit: boolean } {
	const { submissionId, trigger, fromStatus, revisit, freshVisit } = (payload ?? {}) as Partial<WebsiteVisitPayload>;
	if (typeof submissionId !== "string" || !/^\d+$/.test(submissionId)) throw new Error("A website visit job names no case.");
	if (trigger !== "initial" && trigger !== "manual" && trigger !== "automatic") throw new Error(`A website visit job has an unknown trigger: ${String(trigger)}.`);
	return { submissionId: BigInt(submissionId), trigger, ...(fromStatus ? { fromStatus } : {}), revisit: revisit === true, freshVisit: freshVisit === true };
}

const reporterOf = (submission: Submission) => ({
	reporterIp: submission.reporterIp ?? undefined,
	reporterCountry: submission.reporterCountry ?? undefined,
	reporterHeaders: submission.reporterHeaders ?? undefined,
});

const isAiRateLimitDeferred = (submission: Pick<Submission, "status" | "info">) =>
	submission.status === "queued" && submission.info === WAITING_FOR_AI_RATE_LIMIT_INFO;

/**
 * Whether `analyzed`'s route holds a completed walk whose capture can safely
 * skip re-running the interactive browser agent. Never true for partial
 * page-0 captures whose agent failed/timed out/hit 429 or moved to further
 * pages before the full route was persisted, nor for a walk that saw more
 * than its page holds: a file the site handed out (one from an extension
 * store is fetched again from the page's link) or a command it copied.
 */
function hasCompletedWalk(websiteData: WebsiteSubmissionData, analyzed: NonNullable<ReturnType<typeof analyzedPage>>): { completed: boolean; assessed: boolean } {
	const route = websiteData.routes?.[analyzed.page.route];
	const visit = route?.visit;
	if (!visit || visit.outcome !== "completed" || visit.report?.blockedByChallenge) {
		return { completed: false, assessed: false };
	}
	const offeredFile = websiteData.offeredDownload && !websiteData.offeredDownload.storeUrl;
	if (offeredFile || visit.report?.startedDownload || visit.downloadFailures.length || visit.clipboardWrites?.length) {
		return { completed: false, assessed: false };
	}
	const assessed = Boolean(route.siteAssessments?.length);
	if (visit.pages?.length && !assessed) {
		return { completed: false, assessed: false };
	}
	return { completed: true, assessed };
}

/**
 * Selects the screenshot belonging to the exact same capture as `mhtmlArtifact`:
 * matches `archivedAt` when present (since `saveWebsiteArtifacts` writes MHTML
 * and PNG with the identical `archive.archivedAt`), else requires the PNG to
 * have been saved after `mhtmlArtifact` (`id > mhtmlArtifact.id`), never
 * pairing a newer screenshotless capture's MHTML with an older visit's PNG.
 */
function pairedScreenshotArtifact<T extends { id: bigint | string; name: string | null; archivedAt?: Date | null }>(
	artifacts: readonly T[],
	mhtmlArtifact: T,
	screenshotName: string,
): T | undefined {
	const screenshots = artifacts.filter((artifact) => artifact.name === screenshotName);
	if (!screenshots.length) return undefined;
	const mhtmlArchivedAt = mhtmlArtifact.archivedAt?.getTime();
	if (mhtmlArchivedAt !== undefined) {
		const sameCapture = screenshots.filter((candidate) => candidate.archivedAt?.getTime() === mhtmlArchivedAt);
		return sameCapture.reduce<T | undefined>((latest, artifact) => (!latest || BigInt(artifact.id) > BigInt(latest.id) ? artifact : latest), undefined);
	}
	const mhtmlId = BigInt(mhtmlArtifact.id);
	const afterMhtml = screenshots.filter((candidate) => BigInt(candidate.id) > mhtmlId);
	return afterMhtml.reduce<T | undefined>((latest, artifact) => (!latest || BigInt(artifact.id) > BigInt(latest.id) ? artifact : latest), undefined);
}

/**
 * Loads the case's already-saved route-0 capture (MHTML, same-capture optional
 * screenshot, hops, and sidecar metadata) when it is safe to reuse. Cloaked
 * decoys, unfinished flows, and non-network error pages (`chrome-error://`) are
 * never reused. When `requireCompletedWalk` is true (AI 429 deferral resume),
 * only a verified completed walk qualifies so an unfinished walk never turns
 * into a false negative on wakeup.
 */
async function loadSavedCapture(submission: WebsiteCase, options: { requireCompletedWalk: boolean }) {
	const websiteData = submission.data.website;
	const analyzed = analyzedPage(websiteData);
	if (
		!analyzed
		|| analyzed.page.route !== 0
		|| !isNetworkDocument(analyzed.hop.url)
		|| websiteData.cloaking?.outcome === "unresolved"
		|| websiteData.unfinishedFlow
	) return undefined;
	const walkState = hasCompletedWalk(websiteData, analyzed);
	if (options.requireCompletedWalk && !walkState.completed) return undefined;
	const artifactList = await ArtifactsEntity.listForSubmission(submission.id);
	const names = websiteCaptureFileNames(analyzed.page);
	const mhtmlArtifact = latestArtifactNamed(artifactList, names.mhtml);
	if (!mhtmlArtifact) return undefined;
	const mhtmlSnapshot = (await ArtifactsEntity.get(mhtmlArtifact.id))?.blob;
	if (!mhtmlSnapshot?.byteLength) return undefined;
	const screenshotArtifact = pairedScreenshotArtifact(artifactList, mhtmlArtifact, names.screenshot);
	const screenshotBlob = screenshotArtifact ? (await ArtifactsEntity.get(screenshotArtifact.id))?.blob : undefined;
	const screenshotSnapshot = screenshotBlob?.byteLength ? screenshotBlob : undefined;
	const routeVisit = websiteData.routes?.[analyzed.page.route]?.visit;
	return {
		mhtmlSnapshot,
		archivedUrl: analyzed.hop.url,
		navigationHops: navigationToPage(analyzed.hops, analyzed.hop),
		trustMhtmlDocumentLocation: true as const,
		verificationGate: websiteData.verificationGate,
		kitResources: websiteData.kitResources,
		hiddenFrames: websiteData.hiddenFrames,
		device: websiteData.device,
		screenshotSnapshot,
		reuseEvidenceArtifacts: true as const,
		...(walkState.completed ? { reuseStoredCapture: true as const } : {}),
		...(walkState.completed && routeVisit ? { storedVisit: routeVisit } : {}),
		...(walkState.completed && walkState.assessed ? { skipDeviceCloakingFallback: true as const } : {}),
	};
}

/**
 * A case's first visit: what its reporter submitted (with any uploaded MHTML).
 * Only when explicitly resuming from an AI rate-limit deferral (and never on a
 * released-host revisit) whose walk already completed does it reuse the saved
 * capture instead of re-opening a browser and duplicating artifacts.
 */
async function initialAnalysisOptions(submission: WebsiteCase, options: { revisit?: boolean } = {}): Promise<AnalyzeWebsiteOptions> {
	const { url, instructions } = submission.data.website;
	const saved = !options.revisit && isAiRateLimitDeferred(submission)
		? await loadSavedCapture(submission, { requireCompletedWalk: true })
		: undefined;
	if (saved) {
		return {
			submissionId: submission.id,
			url,
			...(instructions ? { instructions } : {}),
			...saved,
			...reporterOf(submission),
		};
	}
	const uploaded = latestArtifactNamed(await ArtifactsEntity.listForSubmission(submission.id), REPORTER_MHTML_NAME);
	const mhtmlSnapshot = uploaded ? (await ArtifactsEntity.get(uploaded.id))?.blob : undefined;
	return {
		submissionId: submission.id,
		url,
		...(instructions ? { instructions } : {}),
		...(mhtmlSnapshot?.byteLength ? { mhtmlSnapshot } : {}),
		...reporterOf(submission),
	};
}

/**
 * A retry's visit. A failed case (or a visit deferred on an AI rate limit after
 * completing its walk) whose capture shows the site's first walk keeps it unless
 * `freshVisit` is requested. A cloaked capture holds only the decoy, and an
 * unfinished flow only the page before the step it could not take, often a
 * one-time gate URL that no longer loads; a retry must visit the site again
 * from the submitted URL. A page of a rotating link's later route is not where
 * the link leads a first walk, which a retry starts again as.
 */
export async function retryAnalysisOptions(submission: WebsiteCase, fromStatus: SubmissionStatus | undefined, freshVisit = false): Promise<AnalyzeWebsiteOptions> {
	const { url, instructions } = submission.data.website;
	const aiDeferred = isAiRateLimitDeferred(submission);
	const saved = freshVisit ? undefined
		: aiDeferred ? await loadSavedCapture(submission, { requireCompletedWalk: true })
		: fromStatus === "failed" ? await loadSavedCapture(submission, { requireCompletedWalk: false })
		: undefined;
	return {
		submissionId: submission.id,
		url,
		...(instructions ? { instructions } : {}),
		mhtmlSnapshot: saved?.mhtmlSnapshot,
		archivedUrl: saved?.archivedUrl,
		navigationHops: saved?.navigationHops,
		trustMhtmlDocumentLocation: Boolean(saved),
		verificationGate: saved?.verificationGate,
		kitResources: saved?.kitResources,
		hiddenFrames: saved?.hiddenFrames,
		device: saved?.device,
		screenshotSnapshot: saved?.screenshotSnapshot,
		...reporterOf(submission),
		reuseEvidenceArtifacts: Boolean(saved),
		...(saved?.reuseStoredCapture ? { reuseStoredCapture: true } : {}),
		...(saved?.storedVisit ? { storedVisit: saved.storedVisit } : {}),
		...(saved?.skipDeviceCloakingFallback ? { skipDeviceCloakingFallback: true } : {}),
	};
}

/**
 * A visit its process died in (a restart, a crash): queued for the automatic
 * retry like a browser-service failure, so a visit that keeps killing the
 * process ends after the retry budget. The retry boundary still refuses a
 * case that reached reporting, so nothing is reported twice.
 */
async function failInterruptedVisit(submission: WebsiteCase): Promise<void> {
	const reason = "The server restarted during the visit.";
	await SubmissionsEntity.failRunningAnalysisRuns(submission.id, reason);
	await failWebsiteAnalysis(submission.id, {
		info: reason,
		retry: { attempts: submission.data.website.autoRetry?.attempts ?? 0, reason, exhausted: (visits) => `It was cut off ${visits} times; retry to visit the site again.` },
	});
}

/** A scheduled automatic retry the retry boundary refuses is dropped: the case shows no retry that will not come. */
async function dropAutomaticRetry(submission: WebsiteCase, error: SubmissionRetryError): Promise<void> {
	console.warn(`Automatic retry of website analysis ${submission.id.toString()} skipped: ${error.message}`);
	if (!submission.data.website.autoRetry) return;
	await SubmissionsEntity.update(submission.id, { data: { kind: "website", website: { ...submission.data.website, autoRetry: undefined } } });
}

export const REDIRECTOR_WATCH_VISIT_TIMEOUT_MS = 15 * 60_000;

export type WebsiteVisitDependencies = {
	/** The job's signal: aborted, the visit ends at its next step and the case waits for the job's recovery. */
	signal?: AbortSignal;
	/** Override the redirector-watch probe timeout (primarily for tests). */
	watchProbeTimeoutMs?: number;
	analyzeWebsite?: (options: AnalyzeWebsiteOptions, dependencies: { signal?: AbortSignal }) => Promise<unknown>;
	checkRedirector?: typeof checkRedirector;
};

/**
 * Run one queued visit. A job that finds its case where its trigger no
 * longer applies (reported, retried by hand, deleted) does nothing; one that
 * finds its case still running was cut off by the process dying in it. A
 * host whose site group was reported meanwhile, or whose group's other hosts
 * showed nothing often enough, is not visited (`decideSiblingVisit`); a
 * retry asked for by hand always visits.
 */
export async function runWebsiteVisit(job: Pick<Job, "payload">, dependencies: WebsiteVisitDependencies = {}): Promise<void> {
	const { submissionId, trigger, fromStatus, revisit, freshVisit } = readPayload(job.payload);
	const submission = await SubmissionsEntity.get(submissionId);
	if (!isWebsiteCase(submission)) return;
	if (submission.status === "running") {
		await failInterruptedVisit(submission);
		return;
	}
	// An automatic retry finds its case queued when no browser was free (its claim stands, the case waits for it) or when a
	// retry by hand claimed the case meanwhile (that retry's own job runs it): the case's newest claim tells which.
	const deferredRetry = trigger === "automatic" && submission.status === "queued"
		&& (await SubmissionRetriesEntity.listForSubmission(submission.id))[0]?.trigger === "automatic";
	if (!requiresOwnVisit(job.payload) && !deferredRetry && (submission.status === "queued" || submission.status === "failed")) {
		if (trigger === "automatic" && submission.status !== "failed") return;
		if (await applySiblingDecision(submission, await decideSiblingVisit(submission))) return;
		if (trigger === "initial" && !submission.data.website.routes?.length && !isAiRateLimitDeferred(submission)) {
			const uploaded = latestArtifactNamed(await ArtifactsEntity.listForSubmission(submission.id), REPORTER_MHTML_NAME);
			if (!uploaded) {
				const redirectorMatch = await decideRedirectorCollection(submission, {
					...(dependencies.checkRedirector ? { checkRedirector: dependencies.checkRedirector } : {}),
					signal: dependencies.signal,
				});
				if (redirectorMatch) {
					await collectRedirectorIntoReport(submission, redirectorMatch);
					return;
				}
			}
		}
	}
	let options: AnalyzeWebsiteOptions;
	if (trigger === "automatic") {
		if (submission.status !== "failed" && !deferredRetry) return;
		if (!deferredRetry) {
			try {
				await getRetryableSubmission(submission.id, "website");
				await claimRetry(submission, "automatic");
			} catch (error) {
				if (!(error instanceof SubmissionRetryError)) throw error;
				await dropAutomaticRetry(submission, error);
				return;
			}
		}
		options = await retryAnalysisOptions(submission, "failed");
	} else {
		if (submission.status !== "queued") return;
		options = trigger === "manual"
			? await retryAnalysisOptions(submission, fromStatus, freshVisit)
			: await initialAnalysisOptions(submission, { revisit });
	}
	const analyze = dependencies.analyzeWebsite ?? analyzeWebsite;
	const isWatchProbe = trigger === "initial" && Boolean(submission.source?.startsWith("redirector-watch:"));
	if (!isWatchProbe) {
		await analyze(options, dependencies.signal ? { signal: dependencies.signal } : {});
		return;
	}
	const timeoutMs = dependencies.watchProbeTimeoutMs ?? REDIRECTOR_WATCH_VISIT_TIMEOUT_MS;
	const probeController = new AbortController();
	const probeTimeoutError = new Error(`Redirector watch probe timed out after ${Math.round(timeoutMs / 60_000)} minutes.`);
	const timer = setTimeout(() => probeController.abort(probeTimeoutError), timeoutMs);
	const combinedSignal = dependencies.signal
		? AbortSignal.any([dependencies.signal, probeController.signal])
		: probeController.signal;
	try {
		await analyze(options, { signal: combinedSignal });
	} catch (error) {
		if (probeController.signal.aborted && !dependencies.signal?.aborted) {
			await SubmissionsEntity.failRunningAnalysisRuns(submission.id, probeTimeoutError.message);
			await failWebsiteAnalysis(submission.id, { info: probeTimeoutError.message });
			return;
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Give every website case that waits for a visit its job, on start: a case
 * queued or running without one (it was opened before the queue existed, or
 * its process died between the insert and the enqueue), and a failed case
 * whose automatic retry is scheduled. Running cases are visited again as cut
 * off. Idempotent; returns how many jobs it queued.
 */
export async function ensureWebsiteVisitJobs(): Promise<number> {
	const db = await getDb();
	let queued = 0;
	for (const submission of await SubmissionsEntity.listAwaitingWebsiteVisits()) {
		if (!isWebsiteCase(submission) || activeJobByDedupeKey(db, visitJobKey(submission.id))) continue;
		const autoRetryAt = submission.data.website.autoRetry?.nextAttemptAt;
		if (submission.status === "failed") {
			if (!autoRetryAt) continue;
			await enqueueWebsiteVisit({ submission, trigger: "automatic", notBefore: new Date(autoRetryAt) });
		} else {
			await enqueueWebsiteVisit({ submission, trigger: "initial" });
		}
		queued++;
	}
	return queued;
}
