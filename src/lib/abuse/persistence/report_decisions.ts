import { eq } from "drizzle-orm";

import { getDb, type Transaction } from "../../db";
import type { DecodedEvidence, ValidatedAbuseReportRequest } from "../contracts";
import { abuseArtifacts, abuseReports } from "../schema";
import { activeJobByDedupeKey, discardQueuedJobIn, insertQueuedJob } from "./jobs";
import { assertProofBypassAvailable, isProofHoldAvailable, proofJobKey, queueProofCheck, type ProofCheck } from "./proof_holds";
import { supersedeCoveredReport } from "./reports";
import { insertArtifact, now, recordEvent } from "./shared";

type ReportEvidence = { filename: string; mimeType: string; buffer: Buffer; metadata?: Record<string, unknown> };
type Investigation = { reportId: bigint; findings: string[]; evidence: ReportEvidence[] };
type ProofRelease = {
	reportId: bigint;
	mode: "verified" | "bypassed";
	findings?: string[];
	evidence?: ReportEvidence[];
	eventData?: Record<string, unknown>;
};

type Decision =
	| (Investigation & { mode: "investigation_released"; check?: ProofCheck })
	| ProofRelease
	| { reportId: bigint; mode: "retry_upgrade"; request: ValidatedAbuseReportRequest };

export type ReportDecision =
	| { outcome: "stale" }
	| { outcome: "held" | "released"; reportId: bigint }
	| { outcome: "superseded"; reportId: bigint; submissionId: bigint | null };

export function addReportEvidence(
	tx: Transaction,
	reportId: bigint,
	evidence: readonly ReportEvidence[],
	source: "submission" | "campaign" | "investigation" | "malware_proof",
): void {
	for (const item of evidence) {
		insertArtifact(tx, {
			reportId,
			name: item.filename,
			kind: "user_evidence_original",
			mimeType: item.mimeType,
			buffer: item.buffer,
			metadata: { source, decodedMimeType: item.mimeType, ...item.metadata },
		});
	}
}

/** An upgrade can replay evidence that was already attached to the original hold. */
function newEvidence(tx: Transaction, reportId: bigint, evidence: readonly DecodedEvidence[]): DecodedEvidence[] {
	const stored = tx.select({ sha256: abuseArtifacts.sha256 }).from(abuseArtifacts).where(eq(abuseArtifacts.reportId, reportId)).all();
	const hashes = new Set(stored.map((item) => item.sha256));
	return evidence.filter(({ sha256 }) => {
		if (hashes.has(sha256)) return false;
		hashes.add(sha256);
		return true;
	});
}

export function queueResolution(tx: Transaction, reportId: bigint): bigint {
	const dedupeKey = `resolve:${reportId}`;
	return (activeJobByDedupeKey(tx, dedupeKey) ?? insertQueuedJob(tx, { jobType: "resolve_report", reportId, dedupeKey })).id;
}

/**
 * The investigation, scanner, operator and a retry with new proof all compete for the same report.
 * Read its current status and any newer ready report under the same immediate write transaction
 * that keeps the evidence and queues the next step. A competing decision can only see the result.
 */
export function decideReportIn(tx: Transaction, decision: Decision): ReportDecision {
	const { reportId, mode } = decision;
	const fromStatus = mode === "investigation_released" ? "investigating" : "awaiting_malware_proof";
	const report = tx.select().from(abuseReports).where(eq(abuseReports.id, reportId)).get();
	if (!report || report.status !== fromStatus) return { outcome: "stale" };
	if (fromStatus === "awaiting_malware_proof") {
		if (mode === "bypassed") {
			assertProofBypassAvailable(tx, reportId);
		} else if (!isProofHoldAvailable(tx, reportId)) {
			discardQueuedJobIn(tx, proofJobKey(reportId));
			return { outcome: "stale" };
		}
	}

	const timestamp = now();
	// A running job settles itself. A queued job from the old phase is no longer needed.
	discardQueuedJobIn(tx, fromStatus === "investigating" ? `investigate:${reportId}` : proofJobKey(reportId));
	const survivor = supersedeCoveredReport(tx, report, timestamp, decision);
	if (survivor) return { outcome: "superseded", ...survivor };

	const retry = decision.mode === "retry_upgrade" ? decision.request : undefined;
	const check = decision.mode === "investigation_released" ? decision.check : undefined;
	const findings = decision.mode === "retry_upgrade" ? [] : decision.findings ?? [];
	const description = retry?.description ?? (findings.length ? [report.description, ...findings].join("\n").slice(0, 30_000) : report.description);
	tx.update(abuseReports).set({
		status: check ? "awaiting_malware_proof" : "accepted",
		description,
		...(retry ? { requestPayloadHash: retry.requestPayloadHash } : {}),
		updatedAt: timestamp,
	}).where(eq(abuseReports.id, reportId)).run();
	if (decision.mode === "retry_upgrade") {
		addReportEvidence(tx, reportId, newEvidence(tx, reportId, decision.request.evidence), "submission");
	} else {
		addReportEvidence(tx, reportId, decision.evidence ?? [], decision.mode === "investigation_released" ? "investigation" : "malware_proof");
	}
	const jobId = check ? queueProofCheck(tx, reportId, check) : queueResolution(tx, reportId);
	if (decision.mode === "investigation_released") {
		recordEvent(tx, {
			reportId,
			jobId,
			eventType: "report.investigated",
			data: { findingCount: findings.length, evidenceCount: decision.evidence.length, ...(check ? { heldForMalwareProof: true } : {}) },
		});
		if (check) recordEvent(tx, { reportId, jobId, eventType: "report.malware_proof_held", data: check.payload });
	} else {
		recordEvent(tx, {
			reportId,
			jobId,
			eventType: mode === "bypassed" ? "report.malware_proof_bypassed" : "report.malware_proof_released",
			data: { ...(decision.mode === "retry_upgrade" ? { upgradedOnRetry: true } : decision.eventData), from: fromStatus, to: "accepted" },
		});
	}
	return { outcome: check ? "held" : "released", reportId };
}

async function decideReport(decision: Decision): Promise<ReportDecision> {
	const db = await getDb();
	return db.transaction((tx) => decideReportIn(tx, decision), { behavior: "immediate" });
}

export function releaseInvestigatedReport(params: Investigation) {
	return decideReport({ ...params, mode: "investigation_released" });
}

export function holdInvestigatedReportForMalwareProof(params: Investigation & { hold: Record<string, unknown>; nextAttemptAt: Date }) {
	const { hold, nextAttemptAt, ...investigation } = params;
	return decideReport({ ...investigation, mode: "investigation_released", check: { payload: hold, nextAttemptAt } });
}

export function releaseMalwareProofReport(params: ProofRelease) {
	return decideReport(params);
}
