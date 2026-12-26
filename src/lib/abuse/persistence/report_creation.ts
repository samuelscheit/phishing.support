import { eq } from "drizzle-orm";

import { getDb, type DbExecutor, type Transaction } from "../../db";
import { generateId } from "../../db/ids";
import { submissions } from "../../db/schema";
import type { ReporterMetadata } from "../../http/reporter_headers";
import { isOwnServiceHost, isOwnServiceUrl } from "../../network/service_identity";
import { stableJson } from "../../util/hash";
import type { ValidatedAbuseReportRequest } from "../contracts";
import { abuseReports, abuseTargets } from "../schema";
import { AbuseInputError } from "../security/security";
import { insertQueuedJob } from "./jobs";
import { mergeMalwareProofHoldPayloads, queueProofCheck, type ProofCheck } from "./proof_holds";
import { addReportEvidence, decideReportIn, queueResolution } from "./report_decisions";
import { existingCaseReport, joinCase, reportSubjectForRequest, type ReportSubject } from "./reports";
import { RetractedSiteError, retractedSiteGroupIn, targetSiteGroup } from "./retraction";
import { insertArtifact, now, recordEvent } from "./shared";

function selectExistingIdempotentReport(tx: Transaction, idempotencyKey: string) {
	return tx
		.select({ id: abuseReports.id, requestPayloadHash: abuseReports.requestPayloadHash })
		.from(abuseReports)
		.where(eq(abuseReports.idempotencyKey, idempotencyKey))
		.get();
}

export type CreatedAbuseReport = {
	reportId: bigint;
	created: boolean;
	/** Set when the site already had an open report of another case, which now names this case too. */
	joined?: { submissionId: bigint };
};

export async function createReport(params: {
	request: ValidatedAbuseReportRequest;
	reporter: ReporterMetadata;
	/** Verify the current job claim synchronously under the same write lock as report creation and joining. */
	assertCurrent?: (tx: DbExecutor) => void;
	/** The submission that owns this report, when it came from website/email analysis. */
	submissionId?: bigint;
	/**
	 * What a case's report is about. A case reports each subject once, and a
	 * subject another case's open report covers is not reported again: that
	 * report is linked to this case instead.
	 */
	subject?: ReportSubject;
	/**
	 * Collect evidence before any provider is contacted: the report is held in
	 * `investigating` with this job queued instead of `resolve_report`, and
	 * `releaseInvestigatedReport` starts resolution once the evidence is in.
	 */
	investigation?: { payload: Record<string, unknown> };
	/**
	 * Hold a download-based malware report in `awaiting_malware_proof` until a
	 * third-party scanner marks the payload malicious or an operator bypasses it.
	 */
	malwareProofHold?: ProofCheck;
	/**
	 * A criminal referral of a campaign: its routes are drafted for the
	 * operator's approval instead of resolved, so no first job is queued.
	 */
	campaignId?: bigint;
}): Promise<CreatedAbuseReport> {
	// Every kind of report (a case's site, its payload host, data drop or redirector, an email's sender, the public API)
	// passes here: a site group an operator found legitimate is reported by none of them (RetractedSiteError).
	const db = await getDb();
	const { request, reporter } = params;
	const idempotencyKey = request.idempotencyKey;

	return db.transaction(
		(tx) => {
			params.assertCurrent?.(tx);
			// A review can finish after the case was withdrawn without blocking the entire site.
			if (params.submissionId !== undefined) {
				const owner = tx.select({ status: submissions.status }).from(submissions).where(eq(submissions.id, params.submissionId)).get();
				if (owner?.status === "retracted") throw new RetractedSiteError({ submissionId: params.submissionId });
			}
			// Defense in depth: never persist a report targeting Phishing Support's own domain, email domain, or URLs.
			for (const target of request.targets) {
				if ((target.targetType === "domain" || target.targetType === "ip") && isOwnServiceHost(target.normalizedTarget)) {
					throw new AbuseInputError(`Target ${target.normalizedTarget} belongs to Phishing Support and cannot be reported.`);
				}
				if (target.targetType === "email" && target.normalizedTarget.includes("@")) {
					const mailboxDomain = target.normalizedTarget.slice(target.normalizedTarget.lastIndexOf("@") + 1);
					if (isOwnServiceHost(mailboxDomain)) {
						throw new AbuseInputError(`Target ${target.normalizedTarget} belongs to Phishing Support and cannot be reported.`);
					}
				}
				if (target.observedUrls.some((url) => isOwnServiceUrl(url))) {
					throw new AbuseInputError(`Target ${target.normalizedTarget} includes a Phishing Support URL and cannot be reported.`);
				}
			}
			// Any site or address it names: an email report names the message first and its sender's address after it.
			for (const target of request.targets) {
				const siteGroup = targetSiteGroup(target);
				const blocked = siteGroup ? retractedSiteGroupIn(tx, siteGroup) : undefined;
				if (blocked) throw new RetractedSiteError(blocked);
			}
			// A case's own reports stay idempotent by case and subject, also when a replayed analysis saw its chain
			// anew (other times, other evidence). Derived reports with an idempotency key default to the canonical
			// target/site-group subject (`reportSubjectForRequest`) unless explicitly scoped (e.g. `x-post:*`, `funnel:*`).
			const effectiveSubject = params.subject ?? (idempotencyKey ? reportSubjectForRequest(request) : undefined);
			if (params.submissionId !== undefined && (effectiveSubject || !idempotencyKey)) {
				const timestamp = now();
				const existing = existingCaseReport(tx, params.submissionId, request, effectiveSubject, timestamp, {
					allowMalwareProofHold: Boolean(params.malwareProofHold),
					isInvestigation: Boolean(params.investigation),
				});
				if (existing?.upgradeMalwareHold) {
					const result = decideReportIn(tx, { reportId: existing.reportId, mode: "retry_upgrade", request });
					if (result.outcome === "superseded") {
						return {
							reportId: result.reportId, created: false,
							...(result.submissionId !== null && result.submissionId !== params.submissionId ? { joined: { submissionId: result.submissionId } } : {}),
						};
					}
					return { reportId: existing.reportId, created: false };
				}
				if (existing) {
					const joined = existing.ownerId !== params.submissionId;
					if (joined) {
						const urls = request.targets.flatMap((target) => target.observedUrls);
						joinCase(tx, existing.reportId, params.submissionId, urls, {}, idempotencyKey ? "derived" : "primary");
					}
					if (params.malwareProofHold && existing.status === "awaiting_malware_proof") {
						mergeMalwareProofHoldPayloads(tx, existing.reportId, params.malwareProofHold.payload, params.malwareProofHold.nextAttemptAt);
					}
					return {
						reportId: existing.reportId, created: false,
						...(joined ? { joined: { submissionId: existing.ownerId } } : {}),
					};
				}
			}
			if (idempotencyKey) {
				const existing = selectExistingIdempotentReport(tx, idempotencyKey);
				if (existing) {
					if (existing.requestPayloadHash !== request.requestPayloadHash) {
						throw new AbuseInputError("This idempotency key was already used for a different report.");
					}
					return { reportId: existing.id, created: false };
				}
			}

			const reportId = generateId();
			const timestamp = now();
			tx.insert(abuseReports)
				.values({
					id: reportId,
					submissionId: params.submissionId,
					campaignId: params.campaignId,
					idempotencyKey,
					requestPayloadHash: request.requestPayloadHash,
					allegationCategory: request.allegationCategory,
					description: request.description,
					legalBrandUrl: request.legalBrandUrl,
					reportedUserAgent: request.reportedUserAgent,
					reporterName: request.reporter?.name,
					reporterContactEmail: request.reporter?.email,
					status: params.investigation ? "investigating" : params.malwareProofHold ? "awaiting_malware_proof" : "accepted",
					requesterIp: reporter.reporterIp,
					requesterCountry: reporter.reporterCountry,
					requesterHeaders: reporter.reporterHeaders,
					createdAt: timestamp,
					updatedAt: timestamp,
				})
				.run();

			for (const target of request.targets) {
				const targetId = generateId();
				tx.insert(abuseTargets)
					.values({
						id: targetId,
						reportId,
						ordinal: target.ordinal,
						originalInput: target.originalInput,
						originalInputs: target.originalInputs,
						normalizedTarget: target.normalizedTarget,
						targetType: target.targetType,
						observedUrls: target.observedUrls,
						resolutionStatus: "pending",
						createdAt: timestamp,
						updatedAt: timestamp,
					})
					.run();
			}

			const requestArtifact = Buffer.from(stableJson(request.originalRequest), "utf8");
			insertArtifact(tx, {
				reportId,
				name: "original-request.json",
				kind: "original_request",
				mimeType: "application/json",
				buffer: requestArtifact,
			});
			addReportEvidence(tx, reportId, request.evidence, params.campaignId !== undefined ? "campaign" : "submission");

			recordEvent(tx, {
				reportId,
				eventType: "report.accepted",
				data: { targetCount: request.targets.length, evidenceCount: request.evidence.length },
			});
			if (params.campaignId !== undefined) return { reportId, created: true };

			if (params.malwareProofHold) {
				const jobId = queueProofCheck(tx, reportId, params.malwareProofHold);
				recordEvent(tx, { reportId, jobId, eventType: "report.malware_proof_held", data: params.malwareProofHold.payload });
			} else if (params.investigation) {
				insertQueuedJob(tx, { jobType: "investigate_report", reportId, payload: params.investigation.payload, dedupeKey: `investigate:${reportId}` });
			} else {
				queueResolution(tx, reportId);
			}
			return { reportId, created: true };
		},
		{ behavior: "immediate" },
	);
}
